import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { PaymentsService } from '../payments/payments.service';
import { CreateLoanDto, InterestDto, LoanPaymentDto, SimulationDto } from './creditor.dto';
import { dateOnly, loanBalance, loanInclude, money, schedule, splitMoney, validateAllocations } from './creditor-calculation';
import { randomUUID } from 'node:crypto';
import { isUUID } from 'class-validator';

@Injectable()
export class CreditorsService {
  constructor(private db: PrismaService, private payments: PaymentsService) {}
  private get prisma() { return this.db.getClientForCurrentContext(); }

  async parties(search = '') {
    return this.prisma.business_parties.findMany({ where: { active: true, deleted_at: null,
      ...(search ? { name: { contains: search.slice(0, 100), mode: 'insensitive' as const } } : {}),
    }, select: { id: true, name: true, type: true, roles: { where: { active: true }, select: { role: true } } }, take: 30, orderBy: { name: 'asc' } });
  }

  async attachParty(partyId: string, userId: string) {
    const party = await this.prisma.business_parties.findFirst({ where: { id: partyId, deleted_at: null, active: true } });
    if (!party) throw new NotFoundException('Parte interesada no encontrada');
    return this.prisma.business_party_roles.upsert({ where: { party_id_role: { party_id: partyId, role: 'CREDITOR' } },
      create: { party_id: partyId, role: 'CREDITOR', active: true, created_by: userId }, update: { active: true, updated_by: userId } });
  }

  simulate(dto: SimulationDto) {
    if (dto.interest_mode === 'NONE' && dto.interest_value !== 0) throw new BadRequestException('Sin intereses requiere valor cero');
    if (dto.capital_amount * 100 < dto.installments) throw new BadRequestException('El capital debe cubrir al menos un centavo por cuota');
    const rows = schedule(dto);
    const interest = money(rows.reduce((sum, row) => sum + row.interest_amount, 0));
    if (interest + dto.capital_amount > 999999999999) throw new BadRequestException('El total supera el importe máximo permitido');
    return { installments: rows, capital: dto.capital_amount, interest, total: money(dto.capital_amount + interest) };
  }

  async list(page = 1, search = '', partyId?: string) {
    if (partyId && !isUUID(partyId)) throw new BadRequestException('Identificador de acreedor inválido');
    const where = { ...(partyId ? { party_id: partyId } : {}), ...(search ? { name: { contains: search.slice(0, 100), mode: 'insensitive' as const } } : {}) };
    const [rows, total] = await Promise.all([
      this.prisma.creditor_loans.findMany({ where, include: { party: { select: { id: true, name: true } } }, take: 25, skip: (page - 1) * 25, orderBy: { created_at: 'desc' } }),
      this.prisma.creditor_loans.count({ where }),
    ]);
    return { rows, total, page, pageSize: 25 };
  }

  async summary(partyId?: string) {
    if (partyId && !isUUID(partyId)) throw new BadRequestException('Identificador de acreedor inválido');
    return this.prisma.$queryRawUnsafe(`
      WITH debt AS (
        SELECT l.id, l.currency_code, SUM(i.capital_amount) capital, SUM(i.interest_amount) interest
        FROM tenant.creditor_loans l JOIN tenant.creditor_installments i ON i.loan_id=l.id
        WHERE l.status='ACTIVE' AND ($1::uuid IS NULL OR l.party_id=$1::uuid)
          AND (l.origin='EXISTING_DEBT' OR EXISTS (SELECT 1 FROM tenant.creditor_loan_payments lp JOIN tenant.payments p ON p.id=lp.payment_id WHERE lp.loan_id=l.id AND lp.purpose='DISBURSEMENT' AND p.deleted_at IS NULL AND p.status IN ('CONFIRMED','PAID')))
        GROUP BY l.id,l.currency_code
      ), paid AS (
        SELECT lp.loan_id, SUM((a->>'capital')::numeric) capital, SUM((a->>'interest')::numeric) interest
        FROM tenant.creditor_loan_payments lp JOIN debt d ON d.id=lp.loan_id JOIN tenant.payments p ON p.id=lp.payment_id,
        LATERAL jsonb_array_elements(lp.allocations) a
        WHERE lp.purpose='REPAYMENT' AND p.deleted_at IS NULL AND p.status IN ('CONFIRMED','PAID') GROUP BY lp.loan_id
      )
      SELECT d.currency_code, SUM(d.capital-COALESCE(p.capital,0)) capital_pending,
        SUM(d.interest-COALESCE(p.interest,0)) interest_pending,
        SUM(d.capital+d.interest-COALESCE(p.capital,0)-COALESCE(p.interest,0)) total_pending
      FROM debt d LEFT JOIN paid p ON p.loan_id=d.id GROUP BY d.currency_code ORDER BY d.currency_code`, partyId ?? null);
  }

  async get(id: string, client: any = this.prisma) {
    const loan = await client.creditor_loans.findUnique({ where: { id }, include: loanInclude });
    if (!loan) throw new NotFoundException('Préstamo no encontrado');
    if (loan.payment_links.length > 1000) throw new BadRequestException('El préstamo superó el límite de 1000 movimientos; revisá el historial antes de continuar');
    const events = await client.creditor_interest_events.findMany({ where: { loan_id: id }, orderBy: { created_at: 'desc' }, take: 100 });
    return { ...loanBalance(loan), interest_events: events };
  }

  async create(dto: CreateLoanDto, userId: string) {
    if (!dto.name.trim()) throw new BadRequestException('Ingresá una descripción');
    if (dateOnly(dto.first_due_date) < dateOnly(dto.start_date)) throw new BadRequestException('El primer vencimiento no puede ser anterior al inicio');
    const currency = await this.prisma.currencies.findFirst({ where: { code: dto.currency_code } });
    if (!currency) throw new BadRequestException('Moneda no configurada');
    const preview = this.simulate(dto);
    const loan = await this.prisma.$transaction(async tx => {
      const party = await tx.business_parties.findFirst({ where: { id: dto.party_id, active: true, deleted_at: null } });
      if (!party) throw new NotFoundException('Elegí una parte interesada activa');
      await tx.business_party_roles.upsert({ where: { party_id_role: { party_id: dto.party_id, role: 'CREDITOR' } }, create: { party_id: dto.party_id, role: 'CREDITOR', active: true, created_by: userId }, update: { active: true, updated_by: userId } });
      return tx.creditor_loans.create({ data: {
        party_id: dto.party_id, name: dto.name.trim(), currency_code: dto.currency_code, capital_amount: dto.capital_amount,
        start_date: dateOnly(dto.start_date), first_due_date: dateOnly(dto.first_due_date), interval_months: dto.interval_months,
        origin: dto.origin, status: 'SIMULATION', notes: dto.notes,
        simulation_settings: { interest_mode: dto.interest_mode, interest_value: dto.interest_value, installments: dto.installments },
        created_by: userId, installments: { create: preview.installments.map(({ number, due_date, capital_amount, interest_amount }) => ({ number, due_date, capital_amount, interest_amount })) },
      } });
    });
    return this.get(loan.id);
  }

  async activate(id: string, userId: string) {
    await this.prisma.creditor_loans.updateMany({ where: { id, status: 'SIMULATION' }, data: { status: 'ACTIVE', updated_by: userId } });
    return this.get(id);
  }

  async cancel(id: string, userId: string) {
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM tenant.creditor_loans WHERE id = ${id}::uuid FOR UPDATE`;
      const loan = await this.get(id, tx);
      if (loan.payment_links.some((link: any) => !link.payment.deleted_at && ['DRAFT', 'CONFIRMED', 'PAID'].includes(link.payment.status))) throw new BadRequestException('Primero anulá o eliminá los movimientos de Tesorería asociados');
      await tx.creditor_loans.update({ where: { id }, data: { status: 'CANCELLED', updated_by: userId } });
      return this.get(id, tx);
    });
  }

  async interest(id: string, dto: InterestDto, userId: string, preview = false) {
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM tenant.creditor_loans WHERE id = ${id}::uuid FOR UPDATE`;
      const previous = await tx.creditor_interest_events.findUnique({ where: { request_key: dto.request_key } });
      if (previous && !preview) {
        if (previous.loan_id !== id) throw new BadRequestException('La solicitud pertenece a otro préstamo');
        return this.get(id, tx);
      }
      const loan = await this.get(id, tx);
      if (loan.status !== 'ACTIVE') throw new BadRequestException('Activá el préstamo antes de registrar intereses');
      if (!dto.description.trim()) throw new BadRequestException('Indicá el motivo del ajuste');
      if (dateOnly(dto.effective_date) < dateOnly(loan.start_date)) throw new BadRequestException('La fecha del interés no puede ser anterior al préstamo');
      let selected = loan.installments.filter((row: any) => dto.installment_ids.includes(row.id));
      if (selected.length !== dto.installment_ids.length || new Set(dto.installment_ids).size !== dto.installment_ids.length) throw new BadRequestException('Elegí cuotas del préstamo sin repetir');
      const base = dto.mode === 'ORIGINAL_CAPITAL' ? Number(loan.capital_amount) : loan.capital_pending;
      const amount = dto.mode === 'FIXED' ? dto.value : money(base * dto.value / 100 * dto.months);
      if (!amount || !Number.isFinite(amount) || Math.abs(amount) > 999999999999) throw new BadRequestException('Ingresá un interés válido distinto de cero');
      if (loan.total_pending + amount > 999999999999) throw new BadRequestException('La deuda recalculada supera el importe máximo permitido');
      if (dto.new_due_date) {
        if (selected.length || amount < 0 || loan.installments.length >= 360 || dateOnly(dto.new_due_date) < dateOnly(dto.effective_date)) throw new BadRequestException('La nueva cuota requiere un aumento de intereses, sin otras cuotas seleccionadas, y vencimiento desde la fecha de aplicación');
        selected = [{ id: randomUUID(), number: loan.installments.length + 1, interest_amount: 0, interest_pending: 0, pending: amount }];
      }
      if (!selected.length) throw new BadRequestException('Elegí las cuotas o un nuevo vencimiento de intereses');
      // Para reducciones: descontar solo interés sin pagar. Para aumentos: cuotas abiertas.
      if (selected.some((row: any) => row.pending <= 0 && amount > 0)) throw new BadRequestException('Elegí cuotas con saldo pendiente');
      if (amount < 0 && -amount > money(selected.reduce((sum: number, row: any) => sum + row.interest_pending, 0))) throw new BadRequestException('La reducción supera los intereses pendientes; no modifica intereses ya pagados');
      let remaining = Math.abs(amount);
      const parts = amount > 0 ? splitMoney(amount, selected.length) : [];
      const distribution = selected.map((row: any, index: number) => {
        const delta = amount > 0 ? parts[index] : -Math.min(remaining, row.interest_pending);
        remaining = money(remaining - Math.abs(delta));
        return { installment_id: row.id, number: row.number, before: row.interest_amount, delta, after: money(row.interest_amount + delta) };
      });
      if (preview) return { amount, before: loan.total_pending, after: money(loan.total_pending + amount), distribution };
      if (dto.expected_before !== loan.total_pending || dto.expected_amount !== amount) throw new BadRequestException('La deuda cambió desde la vista previa. Volvé a calcular antes de confirmar');
      if (dto.new_due_date) await tx.creditor_installments.create({ data: { id: distribution[0].installment_id, loan_id: id, number: distribution[0].number, capital_amount: 0, interest_amount: distribution[0].after, due_date: dateOnly(dto.new_due_date) } });
      else for (const row of distribution) await tx.creditor_installments.update({ where: { id: row.installment_id }, data: { interest_amount: row.after } });
      await tx.creditor_interest_events.create({ data: { loan_id: id, effective_date: dateOnly(dto.effective_date), amount,
        description: dto.description.trim(), request_key: dto.request_key, calculation: { mode: dto.mode, value: dto.value, months: dto.months, capital_base: base, capitalized: false }, distribution, created_by: userId } });
      return this.get(id, tx);
    });
  }

  async createPayment(id: string, dto: LoanPaymentDto, userId: string, loanLockHeld = false): Promise<any> {
    if (!loanLockHeld) return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM tenant.creditor_loans WHERE id = ${id}::uuid FOR UPDATE`;
      return this.createPayment(id, dto, userId, true);
    }, { timeout: 30_000 });
    const existing = await this.prisma.creditor_loan_payments.findUnique({ where: { request_key: dto.request_key } });
    if (existing) {
      if (existing.loan_id !== id) throw new BadRequestException('La solicitud pertenece a otro préstamo');
      return this.payments.findOne(existing.payment_id);
    }
    const loan = await this.get(id);
    if (loan.status !== 'ACTIVE') throw new BadRequestException('El préstamo no está activo');
    if (loan.payment_links.length >= 1000) throw new BadRequestException('Cada préstamo admite hasta 1000 movimientos de Tesorería');
    if (dateOnly(dto.date) < dateOnly(loan.start_date)) throw new BadRequestException('El movimiento no puede ser anterior al préstamo');
    const amount = dto.purpose === 'DISBURSEMENT' ? Number(loan.capital_amount) : money(dto.allocations.reduce((sum, row) => sum + row.capital + row.interest, 0));
    if (dto.purpose === 'REPAYMENT') {
      if (!loan.funded) throw new BadRequestException('Primero registrá el ingreso del préstamo');
      validateAllocations(loan, dto.allocations, amount);
    } else if (loan.origin !== 'NEW_FUNDS' || loan.funded || dto.allocations.length) throw new BadRequestException('El préstamo no admite este ingreso');
    const account = dto.payment_method === 'BANK_TRANSFER'
      ? await this.prisma.bank_accounts.findFirst({ where: { id: dto.bank_account_id ?? '', active: true, deleted_at: null } })
      : await this.prisma.cash_boxes.findFirst({ where: { id: dto.cash_box_id ?? '', active: true, deleted_at: null } });
    if (!account || account.currency_code !== loan.currency_code) throw new BadRequestException('Seleccioná un fondo activo compatible con la moneda del préstamo');
    try { return await this.payments.create({ type: dto.purpose === 'DISBURSEMENT' ? 'COLLECTION' : 'PAYMENT', payment_mode: 'NORMAL', date: dto.date,
      payment_method: dto.payment_method, amount, currency_code: loan.currency_code, exchange_rate: dto.exchange_rate,
      bank_account_id: dto.bank_account_id, cash_box_id: dto.cash_box_id,
      description: `${dto.purpose === 'DISBURSEMENT' ? 'Ingreso de préstamo' : 'Pago a acreedor'} · ${loan.name} · ${loan.party.name}`.slice(0, 255),
    }, userId, { loan_id: id, purpose: dto.purpose, allocations: dto.allocations, request_key: dto.request_key });
    } catch (error) {
      const retry = await this.prisma.creditor_loan_payments.findUnique({ where: { request_key: dto.request_key } });
      if (retry?.loan_id === id) return this.payments.findOne(retry.payment_id);
      throw error;
    }
  }
}
