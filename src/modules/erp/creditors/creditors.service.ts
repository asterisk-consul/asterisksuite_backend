import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { PaymentsService } from '../payments/payments.service';
import { ActivateLoanDto, CreateLoanDto, InterestDto, LoanPaymentDto, SimulationDto } from './creditor.dto';
import { convertCreditorAmount, dateOnly, loanBalance, loanInclude, money, schedule, splitMoney, validateAllocations } from './creditor-calculation';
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

  async list(page = 1, search = '', partyId?: string, hideSettled = true, operationType?: string) {
    if (partyId && !isUUID(partyId)) throw new BadRequestException('Identificador de acreedor inválido');
    if (operationType !== undefined && operationType !== 'PAYMENT' && operationType !== 'COLLECTION') {
      throw new BadRequestException('Tipo de operación de acreedores inválido');
    }
    const safeSearch = search.slice(0, 100);
    const metrics = await this.prisma.$queryRaw<Array<{ id: string | null; total: bigint; debt_total: any; paid_amount: any; pending_amount: any; last_payment_date: string | null; display_status: string | null }>>`
      WITH scoped_loans AS (
        SELECT l.id, l.party_id, l.name, l.status, l.origin, l.created_at, l.start_date, l.capital_amount
        FROM tenant.creditor_loans l
        WHERE (${partyId ?? null}::uuid IS NULL OR l.party_id=${partyId ?? null}::uuid)
          AND (${operationType === undefined}::boolean OR l.status='ACTIVE')
          AND (${safeSearch}::text='' OR l.name ILIKE '%' || ${safeSearch} || '%'
            OR (${operationType !== undefined}::boolean AND EXISTS (
              SELECT 1 FROM tenant.business_parties bp
              WHERE bp.id=l.party_id AND bp.name ILIKE '%' || ${safeSearch} || '%'
            )))
      ), installment_totals AS (
        SELECT i.loan_id, SUM(i.capital_amount)::numeric AS capital_total,
               SUM(i.interest_amount)::numeric AS interest_total
        FROM tenant.creditor_installments i JOIN scoped_loans l ON l.id=i.loan_id
        GROUP BY i.loan_id
      ), paid_rows AS (
        SELECT lp.loan_id, SUM((allocation->>'capital')::numeric + (allocation->>'interest')::numeric)::numeric AS amount,
               MAX(p.date)::date::text AS last_payment_date
        FROM tenant.creditor_loan_payments lp
        JOIN scoped_loans l ON l.id=lp.loan_id
        JOIN tenant.payments p ON p.id=lp.payment_id
        CROSS JOIN LATERAL jsonb_array_elements(lp.allocations) allocation
        WHERE lp.purpose='REPAYMENT' AND p.deleted_at IS NULL AND p.status IN ('CONFIRMED','PAID')
        GROUP BY lp.loan_id
        UNION ALL
        SELECT l.id, SUM((allocation->>'capital')::numeric + (allocation->>'interest')::numeric)::numeric,
               MAX(COALESCE(NULLIF(settlement->>'effective_date','')::date, source.start_date::date))::text
        FROM scoped_loans l
        JOIN tenant.creditor_loans source ON source.id=l.id
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(source.simulation_settings->'opening_settlements','[]'::jsonb)) settlement
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(settlement->'allocations','[]'::jsonb)) allocation
        GROUP BY l.id,source.start_date
      ), paid AS (
        SELECT loan_id, SUM(amount)::numeric AS amount, MAX(last_payment_date) AS last_payment_date
        FROM paid_rows GROUP BY loan_id
      ), funding AS (
        SELECT DISTINCT lp.loan_id
        FROM tenant.creditor_loan_payments lp
        JOIN scoped_loans l ON l.id=lp.loan_id
        JOIN tenant.payments p ON p.id=lp.payment_id
        WHERE lp.purpose='DISBURSEMENT' AND p.deleted_at IS NULL AND p.status IN ('CONFIRMED','PAID')
      ), classified AS (
        SELECT l.id, l.name, l.party_id, l.status, l.origin, l.created_at,
               l.capital_amount::numeric AS capital_amount,
               l.capital_amount::numeric + COALESCE(i.interest_total,0) AS debt_total,
               COALESCE(p.amount,0)::numeric AS paid_amount,
               CASE WHEN l.status='ACTIVE' AND (l.origin='EXISTING_DEBT' OR f.loan_id IS NOT NULL)
                    THEN GREATEST(0,l.capital_amount::numeric + COALESCE(i.interest_total,0)-COALESCE(p.amount,0))
                    ELSE 0::numeric END AS pending_amount,
               p.last_payment_date,
               CASE
                 WHEN l.status='ACTIVE' AND (l.origin='EXISTING_DEBT' OR f.loan_id IS NOT NULL)
                   AND l.capital_amount::numeric + COALESCE(i.interest_total,0) - COALESCE(p.amount,0) <= 0 THEN 'SETTLED'
                 WHEN l.status='ACTIVE' AND l.origin<>'EXISTING_DEBT' AND f.loan_id IS NULL THEN 'FUNDING_PENDING'
                 ELSE l.status
               END AS display_status
        FROM scoped_loans l
        LEFT JOIN installment_totals i ON i.loan_id=l.id
        LEFT JOIN paid p ON p.loan_id=l.id
        LEFT JOIN funding f ON f.loan_id=l.id
      ), filtered AS (
        SELECT * FROM classified
        WHERE (NOT ${hideSettled}::boolean OR display_status<>'SETTLED')
          AND (${operationType === undefined}::boolean
            OR (${operationType === 'PAYMENT'}::boolean AND display_status='ACTIVE' AND pending_amount>0)
            OR (${operationType === 'COLLECTION'}::boolean AND display_status='FUNDING_PENDING' AND origin='NEW_FUNDS'))
      ), page_rows AS (
        SELECT id, debt_total, paid_amount, pending_amount, last_payment_date, display_status
        FROM filtered
        ORDER BY created_at DESC, id DESC
        LIMIT 25 OFFSET ${Math.max(0, page - 1) * 25}
      )
      SELECT counts.total, page_data.id, page_data.debt_total, page_data.paid_amount,
             page_data.pending_amount, page_data.last_payment_date, page_data.display_status
      FROM (SELECT COUNT(*)::bigint AS total FROM filtered) counts
      LEFT JOIN page_rows page_data ON true`;
    const ids = metrics.flatMap(row => row.id ? [row.id] : []);
    const loans = ids.length ? await this.prisma.creditor_loans.findMany({
      where: { id: { in: ids } }, include: { party: { select: { id: true, name: true } } }
    }) : [];
    const loansById = new Map<string, (typeof loans)[number]>(loans.map(loan => [loan.id, loan] as const));
    const metricsById = new Map<string, (typeof metrics)[number]>(metrics.filter(row => row.id).map(row => [row.id!, row] as const));
    const rows = ids.flatMap(id => {
      const loan = loansById.get(id);
      const metric = metricsById.get(id);
      return loan && metric ? [{
        ...loan,
        debt_total: Number(metric.debt_total),
        paid_amount: Number(metric.paid_amount),
        pending_amount: Number(metric.pending_amount),
        last_payment_date: metric.last_payment_date,
        display_status: metric.display_status,
      }] : [];
    });
    const total = Number(metrics[0]?.total ?? 0);
    return { rows, total, page, pageSize: 25 };
  }

  async summary(partyId?: string, currencyView = 'native', hideSettled = true) {
    if (partyId && !isUUID(partyId)) throw new BadRequestException('Identificador de acreedor inválido');
    if (currencyView === 'USD') return this.usdSummary(partyId, hideSettled);
    return this.prisma.$queryRaw`
      WITH debt AS (
        SELECT l.id, l.party_id, l.currency_code, l.capital_amount::numeric capital,
               COALESCE(SUM(i.interest_amount),0)::numeric interest
        FROM tenant.creditor_loans l LEFT JOIN tenant.creditor_installments i ON i.loan_id=l.id
        WHERE l.status='ACTIVE' AND (${partyId ?? null}::uuid IS NULL OR l.party_id=${partyId ?? null}::uuid)
          AND (l.origin='EXISTING_DEBT' OR EXISTS (SELECT 1 FROM tenant.creditor_loan_payments lp JOIN tenant.payments p ON p.id=lp.payment_id WHERE lp.loan_id=l.id AND lp.purpose='DISBURSEMENT' AND p.deleted_at IS NULL AND p.status IN ('CONFIRMED','PAID')))
        GROUP BY l.id,l.party_id,l.currency_code,l.capital_amount
      ), paid_rows AS (
        SELECT lp.loan_id, SUM((allocation->>'capital')::numeric + (allocation->>'interest')::numeric)::numeric AS amount
        FROM tenant.creditor_loan_payments lp JOIN debt d ON d.id=lp.loan_id JOIN tenant.payments p ON p.id=lp.payment_id
        CROSS JOIN LATERAL jsonb_array_elements(lp.allocations) allocation
        WHERE lp.purpose='REPAYMENT' AND p.deleted_at IS NULL AND p.status IN ('CONFIRMED','PAID')
        GROUP BY lp.loan_id
        UNION ALL
        SELECT l.id, SUM((allocation->>'capital')::numeric + (allocation->>'interest')::numeric)::numeric
        FROM debt d JOIN tenant.creditor_loans l ON l.id=d.id
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(l.simulation_settings->'opening_settlements','[]'::jsonb)) settlement
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(settlement->'allocations','[]'::jsonb)) allocation
        GROUP BY l.id
      ), paid AS (
        SELECT loan_id, SUM(amount)::numeric amount FROM paid_rows GROUP BY loan_id
      )
      SELECT d.currency_code, SUM(d.capital) capital_total, SUM(d.interest) interest_total,
        SUM(d.capital+d.interest) total_debt, COUNT(DISTINCT d.party_id)::int creditor_count
      FROM debt d LEFT JOIN paid p ON p.loan_id=d.id
      WHERE NOT ${hideSettled}::boolean OR d.capital+d.interest-COALESCE(p.amount,0)>0
      GROUP BY d.currency_code ORDER BY d.currency_code`;
  }

  private usdSummary(partyId?: string, hideSettled = true) {
    return this.prisma.$queryRaw`
      WITH funding AS (
        SELECT lp.loan_id, MIN(p.date)::date AS funded_date
        FROM tenant.creditor_loan_payments lp
        JOIN tenant.payments p ON p.id=lp.payment_id
        WHERE lp.purpose='DISBURSEMENT' AND p.deleted_at IS NULL AND p.status IN ('CONFIRMED','PAID')
        GROUP BY lp.loan_id
      ), native_scope AS (
        SELECT l.id, l.party_id
        FROM tenant.creditor_loans l
        LEFT JOIN funding f ON f.loan_id=l.id
        WHERE l.status='ACTIVE' AND (l.origin='EXISTING_DEBT' OR f.loan_id IS NOT NULL)
          AND (${partyId ?? null}::uuid IS NULL OR l.party_id=${partyId ?? null}::uuid)
      ), native_paid_rows AS (
        SELECT lp.loan_id, SUM((allocation->>'capital')::numeric + (allocation->>'interest')::numeric)::numeric AS amount
        FROM tenant.creditor_loan_payments lp
        JOIN native_scope l ON l.id=lp.loan_id
        JOIN tenant.payments p ON p.id=lp.payment_id
        CROSS JOIN LATERAL jsonb_array_elements(lp.allocations) allocation
        WHERE lp.purpose='REPAYMENT' AND p.deleted_at IS NULL AND p.status IN ('CONFIRMED','PAID')
        GROUP BY lp.loan_id
        UNION ALL
        SELECT l.id, SUM((allocation->>'capital')::numeric + (allocation->>'interest')::numeric)::numeric
        FROM native_scope l
        JOIN tenant.creditor_loans source ON source.id=l.id
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(source.simulation_settings->'opening_settlements','[]'::jsonb)) settlement
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(settlement->'allocations','[]'::jsonb)) allocation
        GROUP BY l.id
      ), native_paid AS (
        SELECT loan_id, SUM(amount)::numeric AS amount FROM native_paid_rows GROUP BY loan_id
      ), native_balances AS (
        SELECT source.id, source.capital_amount::numeric+COALESCE(SUM(i.interest_amount),0)::numeric-COALESCE(p.amount,0) AS pending
        FROM native_scope l
        JOIN tenant.creditor_loans source ON source.id=l.id
        LEFT JOIN tenant.creditor_installments i ON i.loan_id=l.id
        LEFT JOIN native_paid p ON p.loan_id=l.id
        GROUP BY source.id,source.capital_amount,p.amount
      ), interest_totals AS (
        SELECT loan_id, SUM(interest_amount)::numeric AS current_interest
        FROM tenant.creditor_installments GROUP BY loan_id
      ), interest_changes AS (
        SELECT ie.loan_id, SUM((distribution->>'delta')::numeric)::numeric AS changed_interest
        FROM tenant.creditor_interest_events ie
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(ie.distribution,'[]'::jsonb)) distribution
        GROUP BY ie.loan_id
      ), capital_changes AS (
        SELECT ie.loan_id, SUM(COALESCE(NULLIF(distribution->>'capital_delta','')::numeric,0))::numeric AS changed_capital
        FROM tenant.creditor_interest_events ie
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(ie.distribution,'[]'::jsonb)) distribution
        GROUP BY ie.loan_id
      ), active_loans AS (
        SELECT l.id, l.party_id, l.currency_code, l.capital_amount::numeric-COALESCE(cc.changed_capital,0) AS capital,
               COALESCE(it.current_interest,0)-COALESCE(ic.changed_interest,0) AS initial_interest,
               CASE WHEN l.origin='NEW_FUNDS' THEN f.funded_date ELSE l.start_date END::date AS origin_date
        FROM tenant.creditor_loans l
        LEFT JOIN funding f ON f.loan_id=l.id
        LEFT JOIN interest_totals it ON it.loan_id=l.id
        LEFT JOIN interest_changes ic ON ic.loan_id=l.id
        LEFT JOIN capital_changes cc ON cc.loan_id=l.id
        JOIN native_balances nb ON nb.id=l.id
        WHERE l.status='ACTIVE' AND (l.origin='EXISTING_DEBT' OR f.loan_id IS NOT NULL)
          AND (${partyId ?? null}::uuid IS NULL OR l.party_id=${partyId ?? null}::uuid)
          AND (NOT ${hideSettled}::boolean OR nb.pending>0)
      ), events AS (
        SELECT id AS loan_id, currency_code, 'CAPITAL'::text AS component, origin_date AS event_date,
               NULL::numeric AS rate_override, 'OFFICIAL'::text AS rate_type, capital AS amount, 1::numeric AS direction
        FROM active_loans
        UNION ALL
        SELECT id, currency_code, 'INTEREST', origin_date, NULL::numeric, 'OFFICIAL'::text, initial_interest, 1::numeric
        FROM active_loans
        UNION ALL
        SELECT ie.loan_id, l.currency_code, 'CAPITAL', ie.effective_date::date,
               NULLIF(ie.calculation->>'exchange_rate','')::numeric,
               COALESCE(ie.calculation->>'rate_type','OFFICIAL'),
               SUM(COALESCE(NULLIF(distribution->>'capital_delta','')::numeric,0)), 1::numeric
        FROM tenant.creditor_interest_events ie
        JOIN active_loans l ON l.id=ie.loan_id
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(ie.distribution,'[]'::jsonb)) distribution
        GROUP BY ie.loan_id,l.currency_code,ie.effective_date,ie.calculation
        HAVING SUM(COALESCE(NULLIF(distribution->>'capital_delta','')::numeric,0))<>0
        UNION ALL
        SELECT ie.loan_id, l.currency_code, 'INTEREST', ie.effective_date::date,
               NULLIF(ie.calculation->>'exchange_rate','')::numeric,
               COALESCE(ie.calculation->>'rate_type','OFFICIAL'),
               SUM((distribution->>'delta')::numeric), 1::numeric
        FROM tenant.creditor_interest_events ie
        JOIN active_loans l ON l.id=ie.loan_id
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(ie.distribution,'[]'::jsonb)) distribution
        GROUP BY ie.loan_id,l.currency_code,ie.effective_date,ie.calculation
        HAVING SUM((distribution->>'delta')::numeric)<>0
        UNION ALL
        SELECT lp.loan_id, l.currency_code, 'CAPITAL', p.date::date,
               NULLIF(p.exchange_rate,1)::numeric, COALESCE(p.rate_type::text,'OFFICIAL'),
               (allocation->>'capital')::numeric, -1::numeric
        FROM tenant.creditor_loan_payments lp
        JOIN active_loans l ON l.id=lp.loan_id
        JOIN tenant.payments p ON p.id=lp.payment_id
        CROSS JOIN LATERAL jsonb_array_elements(lp.allocations) allocation
        WHERE lp.purpose='REPAYMENT' AND p.deleted_at IS NULL AND p.status IN ('CONFIRMED','PAID')
          AND (allocation->>'capital')::numeric <> 0
        UNION ALL
        SELECT lp.loan_id, l.currency_code, 'INTEREST', p.date::date,
               NULLIF(p.exchange_rate,1)::numeric, COALESCE(p.rate_type::text,'OFFICIAL'),
               (allocation->>'interest')::numeric, -1::numeric
        FROM tenant.creditor_loan_payments lp
        JOIN active_loans l ON l.id=lp.loan_id
        JOIN tenant.payments p ON p.id=lp.payment_id
        CROSS JOIN LATERAL jsonb_array_elements(lp.allocations) allocation
        WHERE lp.purpose='REPAYMENT' AND p.deleted_at IS NULL AND p.status IN ('CONFIRMED','PAID')
          AND (allocation->>'interest')::numeric <> 0
        UNION ALL
        SELECT l.id, l.currency_code, 'CAPITAL',
               COALESCE(NULLIF(settlement->>'effective_date','')::date,l.start_date)::date,
               NULLIF(settlement->>'exchange_rate','')::numeric,
               'OFFICIAL'::text, (allocation->>'capital')::numeric, -1::numeric
        FROM tenant.creditor_loans l
        JOIN active_loans active ON active.id=l.id
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(l.simulation_settings->'opening_settlements','[]'::jsonb)) settlement
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(settlement->'allocations','[]'::jsonb)) allocation
        WHERE (allocation->>'capital')::numeric <> 0
        UNION ALL
        SELECT l.id, l.currency_code, 'INTEREST',
               COALESCE(NULLIF(settlement->>'effective_date','')::date,l.start_date)::date,
               NULLIF(settlement->>'exchange_rate','')::numeric,
               'OFFICIAL'::text, (allocation->>'interest')::numeric, -1::numeric
        FROM tenant.creditor_loans l
        JOIN active_loans active ON active.id=l.id
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(l.simulation_settings->'opening_settlements','[]'::jsonb)) settlement
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(settlement->'allocations','[]'::jsonb)) allocation
        WHERE (allocation->>'interest')::numeric <> 0
      ), valued AS (
        SELECT e.loan_id, l.party_id, e.component, e.direction,
               CASE WHEN e.amount=0 THEN 0::numeric
                    WHEN upper(e.currency_code)='USD' THEN e.amount
                    WHEN override_rate.usd_per_unit IS NOT NULL THEN ROUND(e.amount * override_rate.usd_per_unit,2)
                    WHEN historical_rate.usd_per_unit IS NOT NULL THEN ROUND(e.amount * historical_rate.usd_per_unit,2)
                    ELSE NULL::numeric END AS usd_amount
        FROM events e JOIN active_loans l ON l.id=e.loan_id
        LEFT JOIN tenant.currencies source_currency ON source_currency.code=upper(e.currency_code) AND source_currency.deleted_at IS NULL
        LEFT JOIN tenant.currencies usd_currency ON usd_currency.code='USD' AND usd_currency.deleted_at IS NULL
        LEFT JOIN LATERAL (
          SELECT 1 / e.rate_override AS usd_per_unit
          WHERE upper(e.currency_code)='ARS' AND e.rate_override > 0
        ) override_rate ON true
        LEFT JOIN LATERAL (
          SELECT CASE WHEN r.from_currency_id=source_currency.id THEN r.rate ELSE 1 / r.rate END AS usd_per_unit
          FROM tenant.currency_rates r
          WHERE source_currency.id IS NOT NULL AND usd_currency.id IS NOT NULL
            AND source_currency.id <> usd_currency.id AND e.rate_override IS NULL
            AND ((r.from_currency_id=source_currency.id AND r.to_currency_id=usd_currency.id)
              OR (r.from_currency_id=usd_currency.id AND r.to_currency_id=source_currency.id))
            AND r.effective_date <= e.event_date AND r.rate > 0 AND r.active AND r.deleted_at IS NULL
            AND (r.rate_type::text=e.rate_type OR r.rate_type::text='OFFICIAL')
          ORDER BY (r.rate_type::text=e.rate_type) DESC, r.effective_date DESC, r.created_at DESC
          LIMIT 1
        ) historical_rate ON true
      ), loan_totals AS (
        SELECT loan_id, party_id,
          CASE WHEN COUNT(*) FILTER (WHERE direction=1 AND component='CAPITAL' AND usd_amount IS NULL)>0 THEN NULL
               ELSE ROUND(COALESCE(SUM(usd_amount) FILTER (WHERE direction=1 AND component='CAPITAL'),0),2) END AS capital_total,
          CASE WHEN COUNT(*) FILTER (WHERE direction=1 AND component='INTEREST' AND usd_amount IS NULL)>0 THEN NULL
               ELSE ROUND(COALESCE(SUM(usd_amount) FILTER (WHERE direction=1 AND component='INTEREST'),0),2) END AS interest_total,
          CASE WHEN COUNT(*) FILTER (WHERE direction=1 AND usd_amount IS NULL)>0 THEN NULL
               ELSE ROUND(COALESCE(SUM(usd_amount) FILTER (WHERE direction=1),0),2) END AS total_debt,
          COUNT(*) FILTER (WHERE direction=1 AND usd_amount IS NULL)::int AS missing_rates
        FROM valued GROUP BY loan_id,party_id
      )
      SELECT 'USD'::text AS currency_code,
        CASE WHEN SUM(missing_rates) FILTER (WHERE capital_total IS NULL)>0 THEN NULL
             ELSE ROUND(COALESCE(SUM(capital_total),0),2) END AS capital_total,
        CASE WHEN SUM(missing_rates) FILTER (WHERE interest_total IS NULL)>0 THEN NULL
             ELSE ROUND(COALESCE(SUM(interest_total),0),2) END AS interest_total,
        CASE WHEN SUM(missing_rates)>0 THEN NULL
             ELSE ROUND(COALESCE(SUM(total_debt),0),2) END AS total_debt,
        COUNT(DISTINCT party_id)::int AS creditor_count,
        COALESCE(SUM(missing_rates),0)::int AS missing_rates
      FROM loan_totals`;
  }

  async get(id: string, client: any = this.prisma) {
    const loan = await client.creditor_loans.findUnique({ where: { id }, include: loanInclude });
    if (!loan) throw new NotFoundException('Préstamo no encontrado');
    if (loan.payment_links.length > 1000) throw new BadRequestException('El préstamo superó el límite de 1000 movimientos; revisá el historial antes de continuar');
    const events = await client.creditor_interest_events.findMany({ where: { loan_id: id }, orderBy: { created_at: 'desc' }, take: 100 });
    return { ...loanBalance(loan), interest_events: events };
  }

  async getView(id: string, currencyView = 'native') {
    const loan = await this.get(id);
    if (currencyView !== 'USD') return loan;

    const values = await this.prisma.$queryRaw<Array<Record<string, any>>>`
      WITH target_loan AS (
        SELECT l.id, upper(l.currency_code) AS currency_code,
               CASE WHEN l.origin='NEW_FUNDS' THEN COALESCE(f.funded_date,l.start_date)::date ELSE l.start_date::date END AS origin_date,
               l.simulation_settings
        FROM tenant.creditor_loans l
        LEFT JOIN (
          SELECT lp.loan_id, MIN(p.date)::date AS funded_date
          FROM tenant.creditor_loan_payments lp
          JOIN tenant.payments p ON p.id=lp.payment_id
          WHERE lp.purpose='DISBURSEMENT' AND p.deleted_at IS NULL AND p.status IN ('CONFIRMED','PAID')
          GROUP BY lp.loan_id
        ) f ON f.loan_id=l.id
        WHERE l.id=${id}::uuid
      ), interest_deltas AS (
        SELECT distribution->>'installment_id' AS installment_id,
               SUM((distribution->>'delta')::numeric) AS amount
        FROM tenant.creditor_interest_events ie
        JOIN target_loan l ON l.id=ie.loan_id
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(ie.distribution,'[]'::jsonb)) distribution
        GROUP BY distribution->>'installment_id'
      ), capital_deltas AS (
        SELECT distribution->>'installment_id' AS installment_id,
               SUM(COALESCE(NULLIF(distribution->>'capital_delta','')::numeric,0)) AS amount
        FROM tenant.creditor_interest_events ie
        JOIN target_loan l ON l.id=ie.loan_id
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(ie.distribution,'[]'::jsonb)) distribution
        GROUP BY distribution->>'installment_id'
      ), events AS (
        SELECT i.id::text AS installment_id, l.currency_code, 'CAPITAL'::text AS component, 'BASE'::text AS kind,
               l.origin_date AS event_date, NULL::numeric AS rate_override, 'OFFICIAL'::text AS rate_type,
               i.capital_amount::numeric-COALESCE(cd.amount,0) AS amount
        FROM tenant.creditor_installments i JOIN target_loan l ON l.id=i.loan_id
        LEFT JOIN capital_deltas cd ON cd.installment_id=i.id::text
        UNION ALL
        SELECT i.id::text, l.currency_code, 'INTEREST', 'BASE', l.origin_date, NULL::numeric, 'OFFICIAL'::text,
               i.interest_amount::numeric-COALESCE(d.amount,0)
        FROM tenant.creditor_installments i JOIN target_loan l ON l.id=i.loan_id
        LEFT JOIN interest_deltas d ON d.installment_id=i.id::text
        UNION ALL
        SELECT distribution->>'installment_id', l.currency_code, 'CAPITAL', 'ADJUSTMENT', ie.effective_date::date,
               NULLIF(ie.calculation->>'exchange_rate','')::numeric,
               COALESCE(ie.calculation->>'rate_type','OFFICIAL'), (distribution->>'capital_delta')::numeric
        FROM tenant.creditor_interest_events ie JOIN target_loan l ON l.id=ie.loan_id
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(ie.distribution,'[]'::jsonb)) distribution
        WHERE COALESCE(NULLIF(distribution->>'capital_delta','')::numeric,0)<>0
        UNION ALL
        SELECT distribution->>'installment_id', l.currency_code, 'INTEREST', 'ADJUSTMENT', ie.effective_date::date,
               NULLIF(ie.calculation->>'exchange_rate','')::numeric,
               COALESCE(ie.calculation->>'rate_type','OFFICIAL'), (distribution->>'delta')::numeric
        FROM tenant.creditor_interest_events ie JOIN target_loan l ON l.id=ie.loan_id
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(ie.distribution,'[]'::jsonb)) distribution
        UNION ALL
        SELECT allocation->>'installment_id', l.currency_code, 'CAPITAL', 'PAYMENT', p.date::date,
               NULLIF(p.exchange_rate,1)::numeric, COALESCE(p.rate_type::text,'OFFICIAL'), (allocation->>'capital')::numeric
        FROM tenant.creditor_loan_payments lp JOIN target_loan l ON l.id=lp.loan_id
        JOIN tenant.payments p ON p.id=lp.payment_id
        CROSS JOIN LATERAL jsonb_array_elements(lp.allocations) allocation
        WHERE lp.purpose='REPAYMENT' AND p.deleted_at IS NULL AND p.status IN ('CONFIRMED','PAID')
          AND (allocation->>'capital')::numeric<>0
        UNION ALL
        SELECT allocation->>'installment_id', l.currency_code, 'INTEREST', 'PAYMENT', p.date::date,
               NULLIF(p.exchange_rate,1)::numeric, COALESCE(p.rate_type::text,'OFFICIAL'), (allocation->>'interest')::numeric
        FROM tenant.creditor_loan_payments lp JOIN target_loan l ON l.id=lp.loan_id
        JOIN tenant.payments p ON p.id=lp.payment_id
        CROSS JOIN LATERAL jsonb_array_elements(lp.allocations) allocation
        WHERE lp.purpose='REPAYMENT' AND p.deleted_at IS NULL AND p.status IN ('CONFIRMED','PAID')
          AND (allocation->>'interest')::numeric<>0
        UNION ALL
        SELECT allocation->>'installment_id', l.currency_code, 'CAPITAL', 'PAYMENT',
               COALESCE(NULLIF(settlement->>'effective_date','')::date,l.origin_date)::date,
               NULLIF(settlement->>'exchange_rate','')::numeric, 'OFFICIAL'::text, (allocation->>'capital')::numeric
        FROM tenant.creditor_loans opening_loan JOIN target_loan l ON l.id=opening_loan.id
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(opening_loan.simulation_settings->'opening_settlements','[]'::jsonb)) settlement
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(settlement->'allocations','[]'::jsonb)) allocation
        WHERE (allocation->>'capital')::numeric<>0
        UNION ALL
        SELECT allocation->>'installment_id', l.currency_code, 'INTEREST', 'PAYMENT',
               COALESCE(NULLIF(settlement->>'effective_date','')::date,l.origin_date)::date,
               NULLIF(settlement->>'exchange_rate','')::numeric, 'OFFICIAL'::text, (allocation->>'interest')::numeric
        FROM tenant.creditor_loans opening_loan JOIN target_loan l ON l.id=opening_loan.id
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(opening_loan.simulation_settings->'opening_settlements','[]'::jsonb)) settlement
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(settlement->'allocations','[]'::jsonb)) allocation
        WHERE (allocation->>'interest')::numeric<>0
      ), valued AS (
        SELECT e.*,
          CASE WHEN e.amount=0 THEN 0::numeric
               WHEN e.currency_code='USD' THEN e.amount
               WHEN override_rate.usd_per_unit IS NOT NULL THEN ROUND(e.amount*override_rate.usd_per_unit,2)
               WHEN historical_rate.usd_per_unit IS NOT NULL THEN ROUND(e.amount*historical_rate.usd_per_unit,2)
               ELSE NULL::numeric END AS usd_amount
        FROM events e
        LEFT JOIN tenant.currencies source_currency ON source_currency.code=e.currency_code AND source_currency.deleted_at IS NULL
        LEFT JOIN tenant.currencies usd_currency ON usd_currency.code='USD' AND usd_currency.deleted_at IS NULL
        LEFT JOIN LATERAL (
          SELECT 1/e.rate_override AS usd_per_unit
          WHERE e.currency_code='ARS' AND e.rate_override>0
        ) override_rate ON true
        LEFT JOIN LATERAL (
          SELECT CASE WHEN r.from_currency_id=source_currency.id THEN r.rate ELSE 1/r.rate END AS usd_per_unit
          FROM tenant.currency_rates r
          WHERE source_currency.id IS NOT NULL AND usd_currency.id IS NOT NULL
            AND source_currency.id<>usd_currency.id AND e.rate_override IS NULL
            AND ((r.from_currency_id=source_currency.id AND r.to_currency_id=usd_currency.id)
              OR (r.from_currency_id=usd_currency.id AND r.to_currency_id=source_currency.id))
            AND r.effective_date<=e.event_date AND r.rate>0 AND r.active AND r.deleted_at IS NULL
            AND (r.rate_type::text=e.rate_type OR r.rate_type::text='OFFICIAL')
          ORDER BY (r.rate_type::text=e.rate_type) DESC, r.effective_date DESC, r.created_at DESC
          LIMIT 1
        ) historical_rate ON true
      ), totals AS (
        SELECT installment_id,
          SUM(usd_amount) FILTER (WHERE component='CAPITAL' AND kind='BASE') AS capital_base,
          SUM(usd_amount) FILTER (WHERE component='INTEREST' AND kind IN ('BASE','ADJUSTMENT')) AS interest_total,
          SUM(usd_amount) FILTER (WHERE component='CAPITAL' AND kind='PAYMENT') AS capital_paid,
          SUM(usd_amount) FILTER (WHERE component='INTEREST' AND kind='PAYMENT') AS interest_paid,
          COUNT(*) FILTER (WHERE component='CAPITAL' AND kind='BASE' AND usd_amount IS NULL) AS missing_capital_base,
          COUNT(*) FILTER (WHERE component='INTEREST' AND kind IN ('BASE','ADJUSTMENT') AND usd_amount IS NULL) AS missing_interest_total,
          COUNT(*) FILTER (WHERE component='CAPITAL' AND kind='PAYMENT' AND usd_amount IS NULL) AS missing_capital_paid,
          COUNT(*) FILTER (WHERE component='INTEREST' AND kind='PAYMENT' AND usd_amount IS NULL) AS missing_interest_paid,
          COUNT(*) FILTER (WHERE usd_amount IS NULL) AS missing_rates
        FROM valued GROUP BY installment_id
      )
      SELECT installment_id,
        CASE WHEN missing_capital_base>0 THEN NULL ELSE COALESCE(capital_base,0) END::double precision AS capital_amount_usd,
        CASE WHEN missing_interest_total>0 THEN NULL ELSE COALESCE(interest_total,0) END::double precision AS interest_amount_usd,
        CASE WHEN missing_capital_paid>0 THEN NULL ELSE COALESCE(capital_paid,0) END::double precision AS capital_paid_usd,
        CASE WHEN missing_interest_paid>0 THEN NULL ELSE COALESCE(interest_paid,0) END::double precision AS interest_paid_usd,
        CASE WHEN missing_capital_base+missing_capital_paid>0 THEN NULL ELSE COALESCE(capital_base,0)-COALESCE(capital_paid,0) END::double precision AS capital_pending_usd,
        CASE WHEN missing_interest_total+missing_interest_paid>0 THEN NULL ELSE COALESCE(interest_total,0)-COALESCE(interest_paid,0) END::double precision AS interest_pending_usd,
        CASE WHEN missing_capital_base+missing_capital_paid+missing_interest_total+missing_interest_paid>0 THEN NULL
             ELSE COALESCE(capital_base,0)+COALESCE(interest_total,0)-COALESCE(capital_paid,0)-COALESCE(interest_paid,0) END::double precision AS pending_usd,
        missing_rates::int
      FROM totals`;

    const actionValues = await this.prisma.$queryRaw<Array<Record<string, any>>>`
      WITH target_loan AS (
        SELECT id, upper(currency_code) AS currency_code FROM tenant.creditor_loans WHERE id=${id}::uuid
      ), actions AS (
        SELECT 'PAYMENT'::text AS action_kind, p.id::text AS action_id, upper(p.currency_code) AS currency_code,
               p.date::date AS event_date, NULLIF(p.exchange_rate,1)::numeric AS rate_override,
               COALESCE(p.rate_type::text,'OFFICIAL') AS rate_type, p.amount::numeric AS amount
        FROM tenant.creditor_loan_payments lp
        JOIN target_loan l ON l.id=lp.loan_id
        JOIN tenant.payments p ON p.id=lp.payment_id
        UNION ALL
        SELECT 'INTEREST', ie.id::text, l.currency_code, ie.effective_date::date,
               NULLIF(ie.calculation->>'exchange_rate','')::numeric,
               COALESCE(ie.calculation->>'rate_type','OFFICIAL'), ie.amount::numeric
        FROM tenant.creditor_interest_events ie
        JOIN target_loan l ON l.id=ie.loan_id
        WHERE ie.id IN (
          SELECT recent.id FROM tenant.creditor_interest_events recent
          WHERE recent.loan_id=l.id ORDER BY recent.created_at DESC LIMIT 100
        )
      ), valued AS (
        SELECT a.*, override_rate.usd_per_unit AS override_usd_per_unit,
          historical_rate.usd_per_unit AS historical_usd_per_unit,
          CASE WHEN a.amount=0 THEN 0::numeric
               WHEN a.currency_code='USD' THEN a.amount
               WHEN override_rate.usd_per_unit IS NOT NULL THEN ROUND(a.amount*override_rate.usd_per_unit,2)
               WHEN historical_rate.usd_per_unit IS NOT NULL THEN ROUND(a.amount*historical_rate.usd_per_unit,2)
               ELSE NULL::numeric END AS usd_amount
        FROM actions a
        LEFT JOIN tenant.currencies source_currency ON source_currency.code=a.currency_code AND source_currency.deleted_at IS NULL
        LEFT JOIN tenant.currencies usd_currency ON usd_currency.code='USD' AND usd_currency.deleted_at IS NULL
        LEFT JOIN LATERAL (
          SELECT 1/a.rate_override AS usd_per_unit
          WHERE a.currency_code='ARS' AND a.rate_override>0
        ) override_rate ON true
        LEFT JOIN LATERAL (
          SELECT CASE WHEN r.from_currency_id=source_currency.id THEN r.rate ELSE 1/r.rate END AS usd_per_unit
          FROM tenant.currency_rates r
          WHERE source_currency.id IS NOT NULL AND usd_currency.id IS NOT NULL
            AND source_currency.id<>usd_currency.id AND a.rate_override IS NULL
            AND ((r.from_currency_id=source_currency.id AND r.to_currency_id=usd_currency.id)
              OR (r.from_currency_id=usd_currency.id AND r.to_currency_id=source_currency.id))
            AND r.effective_date<=a.event_date AND r.rate>0 AND r.active AND r.deleted_at IS NULL
            AND (r.rate_type::text=a.rate_type OR r.rate_type::text='OFFICIAL')
          ORDER BY (r.rate_type::text=a.rate_type) DESC, r.effective_date DESC, r.created_at DESC
          LIMIT 1
        ) historical_rate ON true
      )
      SELECT action_kind, action_id, usd_amount::double precision AS usd_amount,
             CASE WHEN rate_override>0 THEN rate_override
                  WHEN currency_code<>'USD' AND usd_amount IS NOT NULL AND usd_amount<>0 THEN 1/COALESCE(override_usd_per_unit,historical_usd_per_unit)
                  ELSE NULL END::double precision AS exchange_rate_used,
             (usd_amount IS NULL) AS missing_rate FROM valued`;

    const byInstallment = new Map<string, Record<string, any>>();
    for (const value of values) byInstallment.set(String(value.installment_id), value);
    const byAction = new Map<string, Record<string, any>>();
    for (const value of actionValues) byAction.set(`${value.action_kind}:${value.action_id}`, value);
    const installments = loan.installments.map((row: any) => ({ ...row, ...byInstallment.get(row.id) }));
    const paymentLinks = loan.payment_links.map((link: any) => ({
      ...link,
      movement_amount_usd: byAction.get(`PAYMENT:${link.payment_id}`)?.usd_amount ?? null,
      exchange_rate_used: byAction.get(`PAYMENT:${link.payment_id}`)?.exchange_rate_used ?? null,
    }));
    const interestEvents = loan.interest_events.map((event: any) => ({
      ...event,
      amount_usd: byAction.get(`INTEREST:${event.id}`)?.usd_amount ?? null,
      exchange_rate_used: byAction.get(`INTEREST:${event.id}`)?.exchange_rate_used ?? null,
    }));
    const sumUsd = (field: string) => {
      if (installments.some((row: any) => row[field] === null || row[field] === undefined || !Number.isFinite(Number(row[field])))) return null;
      return money(installments.reduce((sum: number, row: any) => sum + Number(row[field]), 0));
    };
    return {
      ...loan,
      installments,
      payment_links: paymentLinks,
      interest_events: interestEvents,
      usd_view: {
        currency_code: 'USD',
        missing_rates: values.reduce((sum, value) => sum + Number(value.missing_rates ?? 0), 0)
          + actionValues.reduce((sum, value) => sum + Number(value.missing_rate), 0),
        capital_pending: sumUsd('capital_pending_usd'),
        interest_pending: sumUsd('interest_pending_usd'),
        total_pending: sumUsd('pending_usd'),
      },
    };
  }

  async create(dto: CreateLoanDto, userId: string) {
    if (!dto.name.trim()) throw new BadRequestException('Ingresá una descripción');
    if (!dto.start_date) throw new BadRequestException('Ingresá la fecha de inicio');
    const startDate = dto.start_date;
    if (dateOnly(dto.first_due_date) < dateOnly(startDate)) throw new BadRequestException('El primer vencimiento no puede ser anterior al inicio');
    const currency = await this.prisma.currencies.findFirst({ where: { code: dto.currency_code } });
    if (!currency) throw new BadRequestException('Moneda no configurada');
    const preview = this.simulate(dto);
    const loan = await this.prisma.$transaction(async tx => {
      const party = await tx.business_parties.findFirst({ where: { id: dto.party_id, active: true, deleted_at: null } });
      if (!party) throw new NotFoundException('Elegí una parte interesada activa');
      await tx.business_party_roles.upsert({ where: { party_id_role: { party_id: dto.party_id, role: 'CREDITOR' } }, create: { party_id: dto.party_id, role: 'CREDITOR', active: true, created_by: userId }, update: { active: true, updated_by: userId } });
      return tx.creditor_loans.create({ data: {
        party_id: dto.party_id, name: dto.name.trim(), currency_code: dto.currency_code, capital_amount: dto.capital_amount,
        start_date: dateOnly(startDate), first_due_date: dateOnly(dto.first_due_date), interval_months: dto.interval_months,
        origin: dto.origin, status: 'SIMULATION', notes: dto.notes,
        simulation_settings: { interest_mode: dto.interest_mode, interest_value: dto.interest_value, interest_frequency: dto.interest_frequency ?? 'MONTHLY', installments: dto.installments },
        created_by: userId, installments: { create: preview.installments.map(({ number, due_date, capital_amount, interest_amount }) => ({ number, due_date, capital_amount, interest_amount })) },
      } });
    });
    return this.get(loan.id);
  }

  async activate(id: string, userId: string, dto: ActivateLoanDto = {}) {
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM tenant.creditor_loans WHERE id = ${id}::uuid FOR UPDATE`;
      const loan = await tx.creditor_loans.findUnique({ where: { id }, include: loanInclude });
      if (!loan) throw new NotFoundException('Préstamo no encontrado');
      if (loan.status !== 'SIMULATION') throw new BadRequestException('Solo se puede registrar una simulación');

      const installments = [...loan.installments].sort((a: any, b: any) => a.number - b.number);
      const priorPayments = dto.opening_payments ?? [];
      if (loan.origin !== 'EXISTING_DEBT' && priorPayments.length) throw new BadRequestException('Los pagos previos solo aplican a deudas existentes');
      const remainingByInstallment = new Map<string, { capital: number; interest: number }>(installments.map((row: any): [string, { capital: number; interest: number }] => [row.id, { capital: Number(row.capital_amount), interest: Number(row.interest_amount) }]));
      const openingPayments: Array<Record<string, unknown>> = [];
      for (const priorPayment of priorPayments) {
        const effectiveDate = dateOnly(priorPayment.date);
        if (effectiveDate < dateOnly(loan.start_date)) throw new BadRequestException('La fecha del pago previo no puede ser anterior al inicio de la deuda');
        if (priorPayment.exchange_rate && loan.currency_code.toUpperCase() !== 'ARS') throw new BadRequestException('La cotización manual de estas acciones solo se usa para saldos en ARS');
        const allocations: { installment_id: string; capital: number; interest: number }[] = [];
        if (priorPayment.mode === 'INSTALLMENTS') {
          const ids = priorPayment.installment_ids ?? [];
          if (!ids.length || new Set(ids).size !== ids.length) throw new BadRequestException('Elegí cuotas pagadas sin repetir');
          const selected = installments.filter((row: any) => ids.includes(row.id));
          if (selected.length !== ids.length) throw new BadRequestException('Elegí cuotas pertenecientes a esta deuda');
          for (const row of selected) {
            const balance = remainingByInstallment.get(row.id)!;
            if (balance.capital + balance.interest <= 0) throw new BadRequestException(`La cuota ${row.number} ya está cubierta por un pago previo`);
            allocations.push({ installment_id: row.id, capital: balance.capital, interest: balance.interest });
          }
        } else if (priorPayment.mode === 'AMOUNT') {
          let remaining = money(Number(priorPayment.amount ?? 0));
          const available = money([...remainingByInstallment.values()].reduce((sum, row) => sum + row.capital + row.interest, 0));
          if (remaining <= 0 || remaining > available) throw new BadRequestException('El importe debe ser mayor a cero y no superar el saldo previo restante');
          for (const row of installments) {
            if (remaining <= 0) break;
            const balance = remainingByInstallment.get(row.id)!;
            const interest = Math.min(balance.interest, remaining);
            remaining = money(remaining - interest);
            const capital = Math.min(balance.capital, remaining);
            remaining = money(remaining - capital);
            if (interest || capital) allocations.push({ installment_id: row.id, capital, interest });
          }
          if (remaining > 0) throw new BadRequestException('No se pudo distribuir todo el importe entre las cuotas');
        } else {
          throw new BadRequestException('Elegí cuotas pagadas o ingresá un importe para cada acción previa');
        }
        const amount = money(allocations.reduce((sum, row) => sum + row.capital + row.interest, 0));
        for (const allocation of allocations) {
          const balance = remainingByInstallment.get(allocation.installment_id)!;
          balance.capital = money(balance.capital - allocation.capital);
          balance.interest = money(balance.interest - allocation.interest);
        }
        openingPayments.push({ mode: priorPayment.mode, amount, effective_date: effectiveDate.toISOString().slice(0, 10), exchange_rate: priorPayment.exchange_rate ?? null, allocations });
      }
      const settings = (loan.simulation_settings && typeof loan.simulation_settings === 'object' ? loan.simulation_settings : {}) as Record<string, any>;
      const simulationSettings = openingPayments.length ? { ...settings, opening_settlements: openingPayments.map(payment => ({ ...payment, created_by: userId, created_at: new Date().toISOString() })) } : settings;
      await tx.creditor_loans.update({ where: { id }, data: { status: 'ACTIVE', simulation_settings: simulationSettings, updated_by: userId } });
      return this.get(id, tx);
    });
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
    if (dto.adjustment_type === 'DEBT') return this.addDebt(id, dto, userId, preview);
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

  private async addDebt(id: string, dto: InterestDto, userId: string, preview = false) {
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM tenant.creditor_loans WHERE id = ${id}::uuid FOR UPDATE`;
      const previous = await tx.creditor_interest_events.findUnique({ where: { request_key: dto.request_key } });
      if (previous && !preview) {
        if (previous.loan_id !== id) throw new BadRequestException('La solicitud pertenece a otro préstamo');
        return this.get(id, tx);
      }

      const loan = await this.get(id, tx);
      if (loan.status !== 'ACTIVE') throw new BadRequestException('Activá el préstamo antes de agregar deuda');
      if (!dto.description.trim()) throw new BadRequestException('Indicá el motivo del ajuste');
      if (dateOnly(dto.effective_date) < dateOnly(loan.start_date)) throw new BadRequestException('La fecha de la deuda no puede ser anterior al préstamo');
      if (!Number.isFinite(dto.value) || dto.value <= 0 || dto.value > 999999999999) throw new BadRequestException('Ingresá un importe de deuda adicional mayor a cero');
      if (!loan.funded && loan.payment_links.some((link: any) => link.purpose === 'DISBURSEMENT' && link.payment.status === 'DRAFT' && !link.payment.deleted_at)) {
        throw new BadRequestException('El ingreso del préstamo tiene un borrador pendiente. Confirmalo o eliminá el borrador antes de ajustar la deuda');
      }
      const interestFrequency = dto.interest_frequency ?? 'MONTHLY';
      const interestPeriodMonths = interestFrequency === 'ANNUAL' ? 12 : interestFrequency === 'BIMONTHLY' ? 2 : 1;
      const interestPeriods = dto.interest_periods ?? dto.interest_months ?? 1;
      if (dto.recalculate_interest && (!Number.isFinite(Number(dto.interest_rate)) || Number(dto.interest_rate) <= 0
        || !['MONTHLY', 'BIMONTHLY', 'ANNUAL'].includes(interestFrequency)
        || !Number.isInteger(Number(interestPeriods)) || Number(interestPeriods) < 1 || Number(interestPeriods) > 120)) {
        throw new BadRequestException('Indicá una tasa por período, una frecuencia y una cantidad de períodos válidas para recalcular intereses');
      }

      const selectedIds = dto.installment_ids ?? [];
      let selected = loan.installments.filter((row: any) => selectedIds.includes(row.id));
      if (selected.length !== selectedIds.length || new Set(selectedIds).size !== selectedIds.length) {
        throw new BadRequestException('Elegí cuotas del préstamo sin repetir');
      }
      const newInstallment = Boolean(dto.new_due_date);
      if (newInstallment) {
        if (selected.length || loan.installments.length >= 360 || dateOnly(dto.new_due_date!) < dateOnly(dto.effective_date)) {
          throw new BadRequestException('La nueva cuota requiere un vencimiento desde la fecha de aplicación y no puede superar 360 cuotas');
        }
        selected = [{ id: randomUUID(), number: loan.installments.length + 1, capital_amount: 0, interest_amount: 0, pending: 0 }];
      } else if (!selected.length) {
        throw new BadRequestException('Elegí las cuotas donde distribuir la deuda o agregá una cuota nueva con vencimiento');
      }
      if (!newInstallment && selected.some((row: any) => row.pending <= 0)) {
        throw new BadRequestException('La deuda adicional solo se puede distribuir en cuotas con saldo pendiente');
      }

      const capitalAdded = money(dto.value);
      const interestAdded = dto.recalculate_interest
        ? money(capitalAdded * Number(dto.interest_rate) / 100 * Number(interestPeriods))
        : 0;
      const amount = money(capitalAdded + interestAdded);
      if (!Number.isFinite(amount) || amount <= 0 || amount > 999999999999
        || Number(loan.capital_amount) + capitalAdded > 999999999999
        || loan.total_pending + amount > 999999999999) {
        throw new BadRequestException('La deuda recalculada supera el importe máximo permitido');
      }

      const capitalParts = splitMoney(capitalAdded, selected.length);
      const interestParts = splitMoney(interestAdded, selected.length);
      const distribution = selected.map((row: any, index: number) => {
        const capitalBefore = Number(row.capital_amount);
        const interestBefore = Number(row.interest_amount);
        const capitalDelta = capitalParts[index];
        const interestDelta = interestParts[index];
        return {
          installment_id: row.id,
          number: row.number,
          before: interestBefore,
          delta: interestDelta,
          after: money(interestBefore + interestDelta),
          capital_before: capitalBefore,
          capital_delta: capitalDelta,
          capital_after: money(capitalBefore + capitalDelta),
        };
      });
      if (preview) return {
        kind: 'DEBT',
        amount,
        capital_added: capitalAdded,
        interest_added: interestAdded,
        before: loan.total_pending,
        after: money(loan.total_pending + amount),
        distribution,
      };
      if (dto.expected_before !== loan.total_pending || dto.expected_amount !== amount) {
        throw new BadRequestException('La deuda cambió desde la vista previa. Volvé a calcular antes de confirmar');
      }

      if (newInstallment) {
        await tx.creditor_installments.create({ data: {
          id: distribution[0].installment_id,
          loan_id: id,
          number: distribution[0].number,
          capital_amount: capitalAdded,
          interest_amount: interestAdded,
          due_date: dateOnly(dto.new_due_date!),
        } });
      } else {
        for (const row of distribution) await tx.creditor_installments.update({
          where: { id: row.installment_id },
          data: { capital_amount: row.capital_after, interest_amount: row.after },
        });
      }
      await tx.creditor_loans.update({
        where: { id },
        data: { capital_amount: money(Number(loan.capital_amount) + capitalAdded), updated_by: userId },
      });
      await tx.creditor_interest_events.create({ data: {
        loan_id: id,
        effective_date: dateOnly(dto.effective_date),
        amount,
        description: dto.description.trim(),
        request_key: dto.request_key,
        calculation: {
          kind: 'DEBT',
          mode: dto.recalculate_interest ? 'OUTSTANDING_CAPITAL' : 'FIXED',
          value: capitalAdded,
          months: dto.recalculate_interest ? interestPeriodMonths * Number(interestPeriods) : 0,
          capital_base: capitalAdded,
          recalculate_interest: Boolean(dto.recalculate_interest),
          interest_rate: dto.recalculate_interest ? Number(dto.interest_rate) : 0,
          interest_frequency: dto.recalculate_interest ? interestFrequency : null,
          interest_period_months: dto.recalculate_interest ? interestPeriodMonths : 0,
          interest_periods: dto.recalculate_interest ? Number(interestPeriods) : 0,
          interest_amount: interestAdded,
          capitalized: true,
        },
        distribution,
        created_by: userId,
      } });
      return this.get(id, tx);
    });
  }

  async createPayment(id: string, dto: LoanPaymentDto, userId: string, loanLockHeld = false): Promise<any> {
    if (!loanLockHeld) return this.prisma.$transaction(async tx => {
      // PaymentService crea el vínculo del pago desde otra conexión Prisma.
      // NO KEY UPDATE serializa cambios al préstamo y permite el KEY SHARE que
      // PostgreSQL toma al validar la FK creditor_loan_payments.loan_id.
      await tx.$queryRaw`SELECT id FROM tenant.creditor_loans WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
      return this.createPayment(id, dto, userId, true);
    }, { timeout: 30_000 });
    const existing = await this.prisma.creditor_loan_payments.findUnique({ where: { request_key: dto.request_key } });
    if (existing) {
      if (existing.loan_id !== id) throw new BadRequestException('La solicitud pertenece a otro préstamo');
      return this.payments.findOne(existing.payment_id);
    }
    const loan = await this.get(id);
    if (loan.status !== 'ACTIVE') throw new BadRequestException('El préstamo no está activo');
    if (dto.purpose === 'DISBURSEMENT') {
      if (loan.funded) throw new BadRequestException('El ingreso de este préstamo ya fue confirmado; no se puede registrar otro');
      const pendingDisbursement = loan.payment_links
        .filter((link: any) => link.purpose === 'DISBURSEMENT' && link.payment.status === 'DRAFT' && !link.payment.deleted_at)
        .sort((left: any, right: any) => new Date(right.created_at).getTime() - new Date(left.created_at).getTime())[0];
      if (pendingDisbursement) {
        const existingPayment = await this.payments.findOne(pendingDisbursement.payment_id);
        return { ...existingPayment, reused_existing_draft: true };
      }
    }
    if (loan.payment_links.length >= 1000) throw new BadRequestException('Cada préstamo admite hasta 1000 movimientos de Tesorería');
    if (dateOnly(dto.date) < dateOnly(loan.start_date)) throw new BadRequestException('El movimiento no puede ser anterior al préstamo');
    const paymentCurrency = (dto.currency_code ?? loan.currency_code).toUpperCase();
    const amountInLoanCurrency = dto.purpose === 'DISBURSEMENT' ? Number(loan.capital_amount) : money(dto.allocations.reduce((sum, row) => sum + row.capital + row.interest, 0));
    const amount = convertCreditorAmount(amountInLoanCurrency, loan.currency_code, paymentCurrency, dto.exchange_rate);
    if (dto.purpose === 'REPAYMENT') {
      if (!loan.funded) throw new BadRequestException('Primero registrá el ingreso del préstamo');
      validateAllocations(loan, dto.allocations, amountInLoanCurrency);
    } else if (loan.origin !== 'NEW_FUNDS' || loan.funded || dto.allocations.length) throw new BadRequestException('El préstamo no admite este ingreso');
    const account = dto.payment_method === 'BANK_TRANSFER'
      ? await this.prisma.bank_accounts.findFirst({ where: { id: dto.bank_account_id ?? '', active: true, deleted_at: null } })
      : await this.prisma.cash_boxes.findFirst({ where: { id: dto.cash_box_id ?? '', active: true, deleted_at: null } });
    if (!account || account.currency_code?.toUpperCase() !== paymentCurrency) throw new BadRequestException('Seleccioná una caja o cuenta activa en la moneda del movimiento');
    if (dto.account_id) {
      const accountingAccount = await this.prisma.accounts.findFirst({ where: { id: dto.account_id, active: true, deleted_at: null }, select: { id: true } });
      if (!accountingAccount) throw new BadRequestException('La cuenta contable seleccionada no existe o está inactiva');
    }
    try { return await this.payments.create({ type: dto.purpose === 'DISBURSEMENT' ? 'COLLECTION' : 'PAYMENT', payment_mode: 'NORMAL', date: dto.date,
      payment_method: dto.payment_method, amount, currency_code: paymentCurrency, exchange_rate: dto.exchange_rate,
      bank_account_id: dto.bank_account_id, cash_box_id: dto.cash_box_id,
      account_id: dto.account_id,
      party_id: loan.party_id, party_type: 'CREDITOR',
      description: `${dto.purpose === 'DISBURSEMENT' ? 'Ingreso de préstamo' : 'Pago a acreedor'} · ${loan.name} · ${loan.party.name}`.slice(0, 255),
    }, userId, { loan_id: id, purpose: dto.purpose, allocations: dto.allocations, request_key: dto.request_key });
    } catch (error) {
      const retry = await this.prisma.creditor_loan_payments.findUnique({ where: { request_key: dto.request_key } });
      if (retry?.loan_id === id) return this.payments.findOne(retry.payment_id);
      throw error;
    }
  }
}
