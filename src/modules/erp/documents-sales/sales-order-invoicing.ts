import { BadRequestException } from '@nestjs/common';
import type { PrismaTransactionClient } from '@/prisma/prisma.service';

// Serializa las facturas de la misma OV y su posible anulación.
export async function lockInvoiceOrder(tx: PrismaTransactionClient, orderId: string, partyId: string | null) {
  const [order] = await tx.$queryRaw<{ status: number; party_id: string | null }[]>`
    SELECT d.status, d.party_id
    FROM tenant.documents d JOIN tenant.document_types t ON t.id = d.document_type_id
    WHERE d.id = ${orderId}::uuid AND d.deleted_at IS NULL AND t.category = 'ORDER' AND t.direction = 1
    FOR UPDATE OF d
  `;
  if (!order || order.status < 1 || order.status >= 7) {
    throw new BadRequestException('Solo se puede facturar una orden de venta aprobada y activa.');
  }
  if (order.party_id !== partyId) {
    throw new BadRequestException('La factura debe corresponder al cliente de la orden de venta.');
  }
}

// Bajo el bloqueo de la OV, descontar únicamente lo que otras facturas ya
// reemplazaron. Los cobros siguen aplicados a la venta y no consumen este cupo.
export async function getOrderReplacement(
  tx: PrismaTransactionClient, orderId: string, partyId: string, currency: string, invoiceTotal: number,
) {
  const entry = await tx.current_account_entries.findFirst({
    where: {
      reference_type: 'document', reference_id: orderId, type: 'INVOICE', deleted_at: null,
      current_account: { party_id: partyId, deleted_at: null },
    },
    select: { amount: true, currency_code: true, current_account_id: true, exchange_rate: true, rate_type: true },
  });
  if (!entry) return null;
  if (entry.currency_code !== currency) {
    throw new BadRequestException('La moneda de la factura debe coincidir con la deuda provisoria de la OV.');
  }
  const [used] = await tx.$queryRaw<{ amount: string }[]>`
    SELECT COALESCE(SUM(e.amount), 0)::text AS amount
    FROM tenant.documents f
    JOIN tenant.current_account_entries e ON e.reference_id = f.id
    WHERE f.parent_document_id = ${orderId}::uuid
      AND e.current_account_id = ${entry.current_account_id}::uuid
      AND e.reference_type = 'order_invoice_replacement' AND e.deleted_at IS NULL
  `;
  const amount = Math.min(invoiceTotal, entry.amount.minus(used.amount).toNumber());
  return amount > 0 ? {
    amount,
    exchange_rate: entry.exchange_rate?.toNumber(),
    rate_type: entry.rate_type ?? undefined,
  } : null;
}

// Con la OV bloqueada, los borradores también reservan unidades. Distribuir por producto y variante
// hasta el límite de cada renglón, incluso si el mismo producto se repite.
export async function refreshInvoicedQuantities(tx: PrismaTransactionClient, orderId: string) {
  await tx.$executeRaw`
    WITH invoiced AS (
      SELECT i.product_id, i.variant_id, SUM(i.quantity) AS qty
      FROM tenant.documents f
      JOIN tenant.document_types t ON t.id = f.document_type_id
      JOIN tenant.document_items i ON i.document_id = f.id AND i.deleted_at IS NULL
      WHERE f.parent_document_id = ${orderId}::uuid AND f.deleted_at IS NULL
        AND f.status <> 3 AND t.category = 'INVOICE' AND t.direction = 1
      GROUP BY i.product_id, i.variant_id
    ), allocation AS (
      SELECT o.id, LEAST(o.quantity, GREATEST(0, COALESCE(i.qty, 0) - COALESCE(
        SUM(o.quantity) OVER (PARTITION BY o.product_id, o.variant_id ORDER BY o.created_at, o.id
          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0))) AS qty
      FROM tenant.document_items o
      LEFT JOIN invoiced i ON i.product_id IS NOT DISTINCT FROM o.product_id
        AND i.variant_id IS NOT DISTINCT FROM o.variant_id
      WHERE o.document_id = ${orderId}::uuid AND o.deleted_at IS NULL
    )
    UPDATE tenant.document_items item SET quantity_invoiced = a.qty, updated_at = CURRENT_TIMESTAMP
    FROM allocation a WHERE a.id = item.id AND COALESCE(item.quantity_invoiced, 0) <> a.qty
  `;
}
