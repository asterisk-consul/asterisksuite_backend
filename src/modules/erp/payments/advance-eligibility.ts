import { Prisma } from '@/generated/prisma/client';
import { documentAdjustmentAmounts } from '../current-accounts/document-balance-adjustments';

export const advanceToday = (now = new Date()) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(now);

export function isAdvanceReserved(followup: any, today = advanceToday()) {
  return followup?.intent === 'REVIEW' || (followup?.intent === 'RESERVED'
    && Boolean(followup.review_date) && new Date(followup.review_date).toISOString().slice(0, 10) > today);
}

/** Una sola regla para sugerencias y recordatorios; el apply vuelve a validarla bajo lock. */
export async function findAdvanceDocuments(client: any, partyId: string, type: 'PAYMENT' | 'COLLECTION', options: {
  limit?: number; documentId?: string; includeDraft?: boolean; categories?: string[];
  payment?: { currency_code: string; exchange_rate?: any };
} = {}) {
  const direction = type === 'COLLECTION' ? 1 : -1;
  const categories = options.categories?.length ? options.categories : ['INVOICE', 'ORDER', 'OPENING_BALANCE'];
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  return client.$queryRaw(Prisma.sql`
    WITH candidates AS (
      SELECT d.id, d.number, d.date, d.party_id, d.status, d.currency_code, d.exchange_rate, d.rate_type,
        dt.category, dt.code AS document_type_code, dt.description AS document_type_description,
        CASE WHEN dt.category = 'ORDER' AND co.id IS NOT NULL THEN co.ordered_total ELSE d.total END AS total,
        CASE WHEN dt.category = 'ORDER' AND co.id IS NOT NULL THEN co.paid_total ELSE d.paid_amount END AS paid_amount,
        coalesce((SELECT sum(n.total) FROM tenant.documents n JOIN tenant.document_types nt ON nt.id=n.document_type_id
          WHERE n.deleted_at IS NULL AND n.status=2 AND nt.category='CREDIT_NOTE' AND nt.direction=${direction}
            AND ((dt.category='INVOICE' AND n.parent_document_id=d.id)
              OR (dt.category='ORDER' AND co.id IS NOT NULL AND n.commercial_operation_id=co.id))),0) AS credited_amount,
        COALESCE(balance_adjustment.amount,0) AS adjusted_amount
      FROM tenant.documents d JOIN tenant.document_types dt ON dt.id=d.document_type_id
      LEFT JOIN tenant.commercial_operations co ON co.id=d.commercial_operation_id
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(entry.amount),0) AS amount
        FROM (${documentAdjustmentAmounts(Prisma.sql`d.id`)}) entry
      ) balance_adjustment ON TRUE
      WHERE d.party_id=${partyId}::uuid AND d.deleted_at IS NULL AND dt.direction=${direction}
        AND dt.category IN (${Prisma.join(categories)})
        AND (${options.payment ? Prisma.sql`(upper(d.currency_code)=upper(${options.payment.currency_code})
          OR (upper(d.currency_code) IN ('ARS','USD') AND upper(${options.payment.currency_code}) IN ('ARS','USD')
            AND coalesce(nullif(greatest(${Number(options.payment.exchange_rate) || 0}::numeric,0),0),nullif(greatest(d.exchange_rate,0),0))>0))` : Prisma.sql`true`})
        AND (${options.documentId ? Prisma.sql`d.id=${options.documentId}::uuid` : Prisma.sql`true`})
        AND (d.status=2 OR (dt.category='ORDER' AND d.status=5)
          OR (${Boolean(options.includeDraft)} AND d.status=0))
        AND (dt.category='OPENING_BALANCE'
          OR (${type}='PAYMENT' AND dt.category='INVOICE' AND dt.affects_payment)
          OR (${type}='COLLECTION' AND dt.category IN ('INVOICE','ORDER')
            AND ((co.id IS NULL AND dt.affects_payment)
              OR (dt.category='INVOICE' AND co.payment_document_basis='INVOICE')
              OR (dt.category='ORDER' AND co.payment_document_basis IN ('ORDER','BOTH')))))
    ) SELECT *, greatest(0,total-paid_amount-credited_amount-adjusted_amount) AS pending_amount
      FROM candidates WHERE total-paid_amount-credited_amount-adjusted_amount > 0.01 ORDER BY date,number,id LIMIT ${limit}
  `) as Promise<any[]>;
}
