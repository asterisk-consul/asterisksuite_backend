import { Prisma } from '@/generated/prisma/client';

// Los cierres anteriores estaban vinculados directamente desde el asiento.
// Las nuevas imputaciones admiten un asiento compartido o un cierre solo documental.
export function documentAdjustmentAmounts(documentId: Prisma.Sql) {
  return Prisma.sql`
    SELECT entry.amount
    FROM tenant.current_account_entries entry
    WHERE entry.reference_type = 'document_balance_adjustment'
      AND entry.reference_id = ${documentId} AND entry.deleted_at IS NULL
    UNION ALL
    SELECT adjustment.amount
    FROM tenant.document_balance_adjustments adjustment
    LEFT JOIN tenant.current_account_entries entry ON entry.id = adjustment.current_account_entry_id
    WHERE adjustment.document_id = ${documentId} AND adjustment.deleted_at IS NULL
      AND (adjustment.current_account_entry_id IS NULL OR entry.deleted_at IS NULL)
  `;
}

export async function getDocumentBalanceAdjustmentTotals(prisma: any, documentIds: string[]) {
  const ids = [...new Set(documentIds.filter(Boolean))];
  const totals = new Map<string, number>();
  const batchSize = 500;
  for (let offset = 0; offset < ids.length; offset += batchSize) {
    const batch = ids.slice(offset, offset + batchSize);
    const rows = await prisma.$queryRaw(Prisma.sql`
      SELECT wanted.id, SUM(adjustment.amount) AS amount
      FROM unnest(ARRAY[${Prisma.join(batch.map(id => Prisma.sql`${id}::uuid`))}]) AS wanted(id)
      CROSS JOIN LATERAL (${documentAdjustmentAmounts(Prisma.sql`wanted.id`)}) adjustment
      GROUP BY wanted.id
    `) as Array<{ id: string; amount: Prisma.Decimal }>;
    for (const row of rows) totals.set(row.id, Number(row.amount));
  }
  return totals;
}
