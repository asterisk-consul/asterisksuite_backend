import { Injectable } from '@nestjs/common';
import { Prisma } from '@/generated/prisma/client';
import { PrismaService } from '@/prisma/prisma.service';

export interface TreasuryPendingAccess {
  payments: boolean;
  transfers: boolean;
  creatorId?: string;
}
export interface PendingGroup {
  count: number;
  estimated_count: number;
  totals: Array<{ currency_code: string; amount: number }>;
  items: Array<{ id: string; label: string; detail: string; date: string; amount: number; currency_code: string; kind: string; estimated: boolean }>;
}

@Injectable()
export class TreasuryPendingService {
  constructor(private readonly db: PrismaService) {}

  /** Totales de todo el grupo en PostgreSQL y solamente cinco filas hacia Node. */
  private async group(query: Prisma.Sql) {
    const rows = await this.db.getClientForCurrentContext().$queryRaw(Prisma.sql`
      WITH pending AS (${query}), preview AS (
        SELECT * FROM pending ORDER BY date ASC, id ASC LIMIT 5
      ), totals AS (
        SELECT currency_code, sum(amount) AS amount FROM pending GROUP BY currency_code
      )
      SELECT (SELECT count(*)::integer FROM pending) AS count,
        (SELECT count(*)::integer FROM pending WHERE estimated) AS estimated_count,
        coalesce((SELECT jsonb_agg(to_jsonb(t) ORDER BY t.currency_code) FROM totals t), '[]'::jsonb) AS totals,
        coalesce((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.date, p.id) FROM preview p), '[]'::jsonb) AS items
    `) as PendingGroup[];
    return rows[0] ?? { count: 0, estimated_count: 0, totals: [], items: [] };
  }

  async findPending(access: TreasuryPendingAccess) {
    const creator = access.creatorId ? Prisma.sql`AND p.created_by = ${access.creatorId}::uuid` : Prisma.empty;
    const transferCreator = access.creatorId ? Prisma.sql`AND t.created_by = ${access.creatorId}::uuid` : Prisma.empty;
    const [advances, drafts, obligations, transfers] = await Promise.all([
      access.payments ? this.group(Prisma.sql`
        SELECT p.id,
          CASE WHEN p.source_document_id IS NOT NULL THEN 'Crédito inicial #' ELSE 'Anticipo #' END || p.number::text AS label,
          coalesce(bp.name, 'Sin tercero') AS detail, p.date,
          round(p.amount - a.applied, 2) AS amount, coalesce(p.currency_code, 'ARS') AS currency_code,
          p.type::text AS kind, false AS estimated
        FROM tenant.payments p
        LEFT JOIN tenant.business_parties bp ON bp.id = p.party_id AND bp.deleted_at IS NULL
        LEFT JOIN LATERAL (
          SELECT coalesce(sum(pd.amount_applied), 0) AS applied FROM tenant.payment_documents pd
          WHERE pd.payment_id = p.id AND pd.deleted_at IS NULL
        ) a ON true
        WHERE p.deleted_at IS NULL AND p.payment_mode = 'ADVANCE'
          AND p.status IN ('CONFIRMED', 'PAID') AND p.party_id IS NOT NULL
          AND round(p.amount - a.applied, 2) > 0.01 ${creator}
          AND (p.source_document_id IS NULL OR EXISTS (
            SELECT 1 FROM tenant.documents d JOIN tenant.document_types dt ON dt.id = d.document_type_id
            WHERE d.id = p.source_document_id AND d.deleted_at IS NULL AND d.status = 2
              AND dt.category = 'OPENING_BALANCE' AND dt.direction = -1 AND d.total < 0
          ))
      `) : null,
      access.payments ? this.group(Prisma.sql`
        SELECT p.id,
          CASE WHEN p.type = 'COLLECTION' THEN 'Cobro #' WHEN p.type = 'EXPENSE' THEN 'Gasto #' ELSE 'Pago #' END || p.number::text AS label,
          coalesce(bp.name, nullif(p.description, ''), 'Sin tercero') AS detail,
          p.date, p.amount, coalesce(p.currency_code, 'ARS') AS currency_code,
          p.type::text AS kind, false AS estimated
        FROM tenant.payments p LEFT JOIN tenant.business_parties bp ON bp.id = p.party_id AND bp.deleted_at IS NULL
        WHERE p.deleted_at IS NULL AND p.status = 'DRAFT' ${creator}
      `) : null,
      access.payments ? this.group(Prisma.sql`
        SELECT o.id, o.description AS label, coalesce(bp.name, o.period_key) AS detail,
          o.due_date AS date, coalesce(o.amount, o.estimated_amount) AS amount,
          coalesce(o.currency_code, 'ARS') AS currency_code, o.status::text AS kind,
          (o.amount IS NULL) AS estimated
        FROM tenant.treasury_obligations o
        LEFT JOIN tenant.business_parties bp ON bp.id = o.party_id AND bp.deleted_at IS NULL
        WHERE o.deleted_at IS NULL AND o.status IN ('PLANNED', 'REVIEW', 'READY', 'OVERDUE')
          AND o.payment_id IS NULL
          AND o.due_date <= (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date + 7
      `) : null,
      access.transfers ? this.group(Prisma.sql`
        SELECT t.id, coalesce(nullif(t.description, ''), 'Transferencia pendiente') AS label,
          coalesce(t.source_name, 'Origen') || ' → ' || coalesce(t.dest_name, 'Destino') AS detail,
          (t.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Argentina/Buenos_Aires') AS date,
          t.amount, t.currency_code, 'TRANSFER'::text AS kind, false AS estimated
        FROM tenant.cash_box_transfers t
        WHERE t.deleted_at IS NULL AND t.status = 'pending' AND t.record_side = 'source' ${transferCreator}
      `) : null,
    ]);
    return { advances, drafts, obligations, transfers };
  }
}
