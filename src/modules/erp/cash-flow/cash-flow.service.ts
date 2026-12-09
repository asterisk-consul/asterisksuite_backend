import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { getCurrentCompanyId } from '@/common/context/request-context.helpers';
import { PlatformModulesService } from '@/modules/core/platform-modules/platform-modules.service';
import { CashFlowCommitmentsService, cashFlowDocumentPath, cashFlowToday } from './cash-flow-commitments.service';

type CashFlowQuery = { from?: string; to?: string; userId: string; companyRole?: string };
type CashFlowEvent = {
  id: string; source_type: string; source_id: string | null; title: string; detail: string | null;
  party_name: string | null; date: string | null; direction: 'IN' | 'OUT'; amount: number;
  currency_code: string; certainty: 'COMMITTED' | 'ESTIMATED' | 'UNDATED'; href: string | null;
};

const cents = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

@Injectable()
export class CashFlowService {
  constructor(
    private readonly db: PrismaService,
    private readonly modules: PlatformModulesService,
    private readonly commitments: CashFlowCommitmentsService,
  ) {}
  private get prisma() { return this.db.getClientForCurrentContext(); }

  private dateOnly(value: string | undefined, fallback: Date, name: string): Date {
    if (!value) return fallback;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new BadRequestException(`${name} debe tener formato AAAA-MM-DD`);
    const date = new Date(`${value}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new BadRequestException(`${name} no es una fecha válida`);
    return date;
  }

  async get(query: CashFlowQuery) {
    const today = cashFlowToday();
    const todayDate = this.dateOnly(today, new Date(), 'Hoy');
    const fromDate = this.dateOnly(query.from, todayDate, 'Desde');
    const defaultTo = new Date(fromDate); defaultTo.setUTCDate(defaultTo.getUTCDate() + 89);
    const toDate = this.dateOnly(query.to, defaultTo, 'Hasta');
    const span = Math.round((toDate.getTime() - fromDate.getTime()) / 86_400_000);
    if (span < 0 || span > 365) throw new BadRequestException('El período debe ser de hasta 366 días');
    const from = fromDate.toISOString().slice(0, 10);
    const to = toDate.toISOString().slice(0, 10);
    const isAdmin = ['OWNER', 'ADMIN'].includes((query.companyRole ?? '').toUpperCase());
    const companyId = getCurrentCompanyId();
    const creditorsEnabled = companyId ? await this.modules.hasModule(companyId, 'CREDITORS') : false;

    const [bankRoles, cashRoles] = !isAdmin && query.userId ? await Promise.all([
      this.prisma.bank_account_user_roles.findMany({ where: { user_id: query.userId, deleted_at: null }, select: { bank_account_id: true } }),
      this.prisma.cash_box_user_roles.findMany({ where: { user_id: query.userId, deleted_at: null }, select: { cash_box_id: true } }),
    ]) : [null, null];
    const bankWhere: any = { active: true, deleted_at: null };
    const cashWhere: any = { active: true, deleted_at: null };
    if (bankRoles) bankWhere.id = { in: bankRoles.map((row: any) => row.bank_account_id) };
    if (cashRoles) cashWhere.id = { in: cashRoles.map((row: any) => row.cash_box_id) };
    const dateFilter = { gte: fromDate, lte: toDate };

    const [banks, boxes, obligations, checks, creditorInstallments, agendaDocuments] = await Promise.all([
      this.prisma.bank_accounts.findMany({ where: bankWhere, select: { id: true, name: true, bank_name: true, currency_code: true, balance: true }, take: 500 }),
      this.prisma.cash_boxes.findMany({ where: cashWhere, select: { id: true, name: true, balances: { where: { deleted_at: null }, select: { currency_code: true, balance: true }, take: 20 } }, take: 500 }),
      this.prisma.treasury_obligations.findMany({
        where: { deleted_at: null, status: { notIn: ['PAID', 'CANCELLED'] }, due_date: dateFilter },
        select: { id: true, party_id: true, description: true, due_date: true, amount: true, estimated_amount: true, currency_code: true, status: true, document_id: true },
        orderBy: { due_date: 'asc' }, take: 1000,
      }),
      this.prisma.checks.findMany({
        where: { deleted_at: null, status: { in: ['PENDING', 'CONFIRMED'] }, OR: [
          { is_own: true, clearing_date: dateFilter },
          { is_own: true, clearing_date: null, due_date: dateFilter },
          { is_own: false, deposit_date: dateFilter },
          { is_own: false, deposit_date: null, due_date: dateFilter },
        ] },
        select: { id: true, check_number: true, bank_name: true, amount: true, currency_code: true, due_date: true, deposit_date: true, clearing_date: true, is_own: true },
        orderBy: { due_date: 'asc' }, take: 1000,
      }),
      creditorsEnabled
        ? this.prisma.$queryRaw<any[]>`
          SELECT l.id AS loan_id, l.name AS loan_name, l.currency_code, l.origin,
            i.id AS installment_id, i.number, i.due_date, bp.name AS party_name,
            GREATEST(0, i.capital_amount + i.interest_amount - COALESCE(SUM(CASE WHEN payment.id IS NOT NULL THEN applied.amount ELSE 0 END), 0)) AS pending
          FROM tenant.creditor_loans l
          JOIN tenant.creditor_installments i ON i.loan_id = l.id
          JOIN tenant.business_parties bp ON bp.id = l.party_id
          LEFT JOIN tenant.creditor_loan_payments lp ON lp.loan_id = l.id AND lp.purpose = 'REPAYMENT'
          LEFT JOIN tenant.payments payment ON payment.id = lp.payment_id
            AND payment.deleted_at IS NULL AND payment.status IN ('CONFIRMED', 'PAID')
          LEFT JOIN LATERAL (
            SELECT SUM(COALESCE((allocation->>'capital')::numeric, 0) + COALESCE((allocation->>'interest')::numeric, 0)) AS amount
            FROM jsonb_array_elements(lp.allocations) allocation
            WHERE allocation->>'installment_id' = i.id::text
          ) applied ON TRUE
          WHERE l.status = 'ACTIVE' AND i.due_date BETWEEN ${fromDate} AND ${toDate}
            AND (l.origin = 'EXISTING_DEBT' OR EXISTS (
              SELECT 1 FROM tenant.creditor_loan_payments disbursement
              JOIN tenant.payments funded ON funded.id = disbursement.payment_id
              WHERE disbursement.loan_id = l.id AND disbursement.purpose = 'DISBURSEMENT'
                AND funded.deleted_at IS NULL AND funded.status IN ('CONFIRMED', 'PAID')
            ))
          GROUP BY l.id, l.name, l.currency_code, l.origin, i.id, i.number, i.due_date, i.capital_amount, i.interest_amount, bp.name
          HAVING i.capital_amount + i.interest_amount - COALESCE(SUM(CASE WHEN payment.id IS NOT NULL THEN applied.amount ELSE 0 END), 0) > 0
          ORDER BY i.due_date, l.id, i.number
          LIMIT 1000
        `
        : Promise.resolve([]),
      this.commitments.getAgendaDocuments({ userId: query.userId, companyRole: query.companyRole }, from, to),
    ]);

    const obligationPartyIds = [...new Set(obligations.map((row: any) => row.party_id))];
    const obligationParties = obligationPartyIds.length ? await this.prisma.business_parties.findMany({
      where: { id: { in: obligationPartyIds }, deleted_at: null }, select: { id: true, name: true },
    }) : [];
    const obligationPartyNames = new Map<string, string>(obligationParties.map((party: any) => [party.id, party.name] as [string, string]));
    const events: CashFlowEvent[] = [];
    for (const row of obligations) {
      const amount = Number(row.amount ?? row.estimated_amount);
      if (!(amount > 0)) continue;
      events.push({ id: `obligation:${row.id}`, source_type: 'OBLIGATION', source_id: row.id, title: row.description,
        detail: row.status === 'REVIEW' || row.status === 'PLANNED' || row.amount == null ? 'Importe estimado' : 'Obligación programada', party_name: obligationPartyNames.get(row.party_id) ?? null,
        date: row.due_date.toISOString().slice(0, 10), direction: 'OUT', amount: cents(amount), currency_code: row.currency_code,
        certainty: row.status === 'REVIEW' || row.status === 'PLANNED' || row.amount == null ? 'ESTIMATED' : 'COMMITTED', href: '/erp/treasury/taxes-services' });
    }
    for (const row of checks) {
      events.push({ id: `check:${row.id}`, source_type: 'CHECK', source_id: row.id,
        title: `${row.is_own ? 'Cheque propio' : 'Cheque de terceros'} #${row.check_number}`,
        detail: `${row.bank_name} · ${row.is_own ? 'débito previsto' : 'acreditación prevista'}`,
        party_name: null, date: (row.is_own ? row.clearing_date ?? row.due_date : row.deposit_date ?? row.due_date).toISOString().slice(0, 10),
        direction: row.is_own ? 'OUT' : 'IN', amount: cents(Number(row.amount)), currency_code: row.currency_code,
        certainty: 'COMMITTED', href: '/erp/treasury/checks' });
    }
    for (const installment of creditorInstallments) {
      const pending = Number(installment.pending);
      if (!(pending > 0)) continue;
      events.push({ id: `creditor:${installment.loan_id}:${installment.installment_id}`, source_type: 'CREDITOR_INSTALLMENT', source_id: installment.loan_id,
          title: `Cuota ${installment.number} · ${installment.loan_name}`, detail: 'Capital e intereses pendientes', party_name: installment.party_name ?? null,
          date: new Date(installment.due_date).toISOString().slice(0, 10), direction: 'OUT', amount: cents(pending), currency_code: installment.currency_code,
          certainty: 'COMMITTED', href: `/erp/treasury/creditors/${installment.loan_id}` });
    }

    for (const doc of agendaDocuments.documents) {
      events.push({
        id: `document:${doc.id}`, source_type: 'OPEN_DOCUMENT', source_id: doc.id,
        title: `${doc.description} #${doc.number}`,
        detail: doc.date ? 'Fecha de compromiso de la agenda' : 'Saldo pendiente',
        party_name: doc.party_name, date: doc.date, direction: doc.direction === 1 ? 'IN' : 'OUT',
        amount: Number(doc.pending), currency_code: doc.currency_code || 'ARS',
        certainty: doc.date ? 'ESTIMATED' : 'UNDATED',
        href: cashFlowDocumentPath(doc.id, doc.direction, doc.category),
      });
    }

    const openingByCurrency: Record<string, number> = {};
    const accounts = [
      ...banks.map((row: any) => ({ id: row.id, name: `${row.bank_name} · ${row.name}`, type: 'BANK', currency_code: row.currency_code, balance: Number(row.balance) })),
      ...boxes.flatMap((box: any) => box.balances.map((balance: any) => ({ id: box.id, name: box.name, type: 'CASH', currency_code: balance.currency_code, balance: Number(balance.balance) }))),
    ];
    for (const account of accounts) openingByCurrency[account.currency_code] = cents((openingByCurrency[account.currency_code] ?? 0) + account.balance);

    const futureEvents = events.filter(event => event.date && event.date >= from && event.date <= to);
    const currencies = [...new Set([...Object.keys(openingByCurrency), ...events.map(event => event.currency_code)])].sort();
    const totals = currencies.map(currency_code => {
      const currencyEvents = futureEvents.filter(event => event.currency_code === currency_code);
      const incoming = cents(currencyEvents.filter(event => event.direction === 'IN').reduce((sum, event) => sum + event.amount, 0));
      const outgoing = cents(currencyEvents.filter(event => event.direction === 'OUT').reduce((sum, event) => sum + event.amount, 0));
      return { currency_code, opening_balance: openingByCurrency[currency_code] ?? 0, expected_incoming: incoming, expected_outgoing: outgoing, projected_balance: cents((openingByCurrency[currency_code] ?? 0) + incoming - outgoing) };
    });
    const eventsByDayCurrency = new Map<string, CashFlowEvent[]>();
    for (const event of futureEvents) {
      const key = `${event.date}|${event.currency_code}`;
      const dayEvents = eventsByDayCurrency.get(key) ?? [];
      dayEvents.push(event);
      eventsByDayCurrency.set(key, dayEvents);
    }
    const daily: Record<string, Record<string, { incoming: number; outgoing: number; projected_balance: number }>> = {};
    for (const summary of totals) {
      let running = summary.opening_balance;
      for (let cursor = new Date(fromDate); cursor <= toDate; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
        const day = cursor.toISOString().slice(0, 10);
        const dayEvents = eventsByDayCurrency.get(`${day}|${summary.currency_code}`) ?? [];
        const incoming = cents(dayEvents.filter(event => event.direction === 'IN').reduce((sum, event) => sum + event.amount, 0));
        const outgoing = cents(dayEvents.filter(event => event.direction === 'OUT').reduce((sum, event) => sum + event.amount, 0));
        running = cents(running + incoming - outgoing);
        (daily[day] ??= {})[summary.currency_code] = { incoming, outgoing, projected_balance: running };
      }
    }

    return { period: { from, to }, accounts, totals, daily, events: events.sort((a, b) => (a.date ?? '9999-12-31').localeCompare(b.date ?? '9999-12-31')),
      limits: { undated_open_documents: agendaDocuments.undatedCount, max_period_days: 366, limited_sources: banks.length >= 500 || boxes.length >= 500 || obligations.length >= 1000 || checks.length >= 1000 || creditorInstallments.length >= 1000 || agendaDocuments.limited } };
  }
}
