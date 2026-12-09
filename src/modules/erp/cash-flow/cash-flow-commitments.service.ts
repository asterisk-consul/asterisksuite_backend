import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { DocumentAccessService } from '@/access-control/services/document-access.service';
import { PermissionContextBuilder } from '@/access-control/authorization/permission-context.builder';
import { Prisma } from '@/generated/prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { documentAdjustmentAmounts } from '../current-accounts/document-balance-adjustments';

export const cashFlowToday = () => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Argentina/Buenos_Aires',
  year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date());

type Viewer = { userId: string; companyRole?: string };
type DocumentSelection = 'scheduled' | 'overdue' | 'undated' | 'alerts';
type Commitment = { date: string | null; remind: boolean; managed_by_obligation: boolean };
type OpenDocument = {
  id: string;
  number: number;
  description: string;
  category: string;
  direction: number;
  party_name: string | null;
  currency_code: string | null;
  pending: Prisma.Decimal;
  date: string | null;
};

const operationJoin = Prisma.sql`
  LEFT JOIN tenant.documents parent_document ON dt.direction = 1 AND dt.category = 'INVOICE'
    AND parent_document.id = d.parent_document_id AND parent_document.deleted_at IS NULL
  LEFT JOIN tenant.commercial_operations co ON co.id = COALESCE(d.commercial_operation_id, parent_document.commercial_operation_id)
`;

// El selector de cobros usa la OV como representante de la operación en ORDER y BOTH.
// Sin una operación guardada, se usa la configuración vigente del tipo documental.
const supportedType = Prisma.sql`(
  (dt.category = 'OPENING_BALANCE' AND dt.direction IN (-1, 1))
  OR (dt.direction = -1 AND dt.category = 'INVOICE')
  OR (dt.direction = 1 AND (
    (co.id IS NULL AND dt.category IN ('ORDER', 'INVOICE') AND dt.affects_payment)
    OR (dt.category = 'INVOICE' AND co.payment_document_basis = 'INVOICE')
    OR (dt.category = 'ORDER' AND co.root_document_id = d.id AND co.payment_document_basis IN ('ORDER', 'BOTH'))
  ))
)`;
const confirmedStatus = Prisma.sql`(d.status = 2 OR (dt.category = 'ORDER' AND d.status = 5))`;
const orderOperation = Prisma.sql`(dt.category = 'ORDER' AND co.id IS NOT NULL)`;
const documentTotal = Prisma.sql`CASE WHEN ${orderOperation} THEN co.ordered_total ELSE d.total END`;
const documentPaid = Prisma.sql`CASE WHEN ${orderOperation} THEN co.paid_total ELSE d.paid_amount END`;
const pendingAmount = Prisma.sql`ROUND((${documentTotal}) - GREATEST(0, (${documentPaid})) - COALESCE(credit.amount, 0) - COALESCE(balance_adjustment.amount, 0), 2)`;
const linkedObligation = Prisma.sql`EXISTS (
  SELECT 1 FROM tenant.treasury_obligations obligation
  WHERE obligation.document_id = d.id AND obligation.deleted_at IS NULL
    AND obligation.status NOT IN ('PAID', 'CANCELLED')
)`;

@Injectable()
export class CashFlowCommitmentsService {
  constructor(
    private readonly db: PrismaService,
    private readonly access: DocumentAccessService,
    private readonly permissions: PermissionContextBuilder,
  ) {}

  async get(documentId: string, viewer: Viewer): Promise<Commitment> {
    await this.access.assertAnyDocument(viewer.userId, viewer.companyRole, documentId, 'read');
    const visibleAmounts = await this.visibleAmounts(viewer);
    const [row] = await this.db.getClientForCurrentContext().$queryRaw<Commitment[]>`
      SELECT to_char(c.commitment_date, 'YYYY-MM-DD') AS date, COALESCE(c.remind, TRUE) AS remind,
        ${linkedObligation} AS managed_by_obligation
      FROM tenant.documents d
      JOIN tenant.document_types dt ON dt.id = d.document_type_id
      ${operationJoin}
      LEFT JOIN tenant.cash_flow_document_commitments c ON c.document_id = d.id
      WHERE d.id = ${documentId}::uuid AND d.deleted_at IS NULL AND (${documentTotal}) > 0
        AND (d.status IN (0, 1) OR ${confirmedStatus})
        AND ${supportedType} AND ${visibleAmounts}
    `;
    if (!row) throw new NotFoundException('El comprobante no admite fechas en la agenda');
    return row;
  }

  async save(documentId: string, viewer: Viewer, date: string | null, remind: boolean): Promise<Commitment> {
    await this.access.assertAnyDocument(viewer.userId, viewer.companyRole, documentId, 'read');
    if (date !== null) {
      const parsed = new Date(`${date}T00:00:00Z`);
      if (date.startsWith('0000') || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
        throw new BadRequestException('Ingresá una fecha de compromiso válida');
      }
    }
    const visibleAmounts = await this.visibleAmounts(viewer);
    const [row] = await this.db.getClientForCurrentContext().$queryRaw<Commitment[]>`
      INSERT INTO tenant.cash_flow_document_commitments (document_id, commitment_date, remind, updated_by)
      SELECT d.id, ${date}::date, ${remind}, ${viewer.userId}::uuid
      FROM tenant.documents d
      JOIN tenant.document_types dt ON dt.id = d.document_type_id
      ${operationJoin}
      WHERE d.id = ${documentId}::uuid AND d.deleted_at IS NULL AND (${documentTotal}) > 0
        AND (d.status IN (0, 1) OR ${confirmedStatus})
        AND ${supportedType} AND ${visibleAmounts} AND NOT ${linkedObligation}
      ON CONFLICT (document_id) DO UPDATE SET commitment_date = EXCLUDED.commitment_date,
        remind = EXCLUDED.remind, updated_by = EXCLUDED.updated_by, updated_at = CURRENT_TIMESTAMP
      RETURNING to_char(commitment_date, 'YYYY-MM-DD') AS date, remind, FALSE AS managed_by_obligation
    `;
    if (!row) throw new ConflictException('El comprobante no está disponible para programar en el circuito actual');
    return row;
  }

  async getAgendaDocuments(viewer: Viewer, from: string, to: string) {
    const access = await this.readableTypes(viewer);
    const today = cashFlowToday();
    const [scheduled, overdue, undated] = await Promise.all([
      this.findDocuments('scheduled', access, from, to, 1000),
      this.findDocuments('overdue', access, from < today ? from : today, to, 1000),
      this.findDocuments('undated', access, from, to, 2000),
    ]);
    return {
      documents: [...scheduled, ...overdue, ...undated],
      undatedCount: undated.length,
      limited: scheduled.length >= 1000 || overdue.length >= 1000 || undated.length >= 2000,
    };
  }

  async getAlerts(viewer: Viewer) {
    const access = await this.readableTypes(viewer);
    const today = cashFlowToday();
    const rows = await this.findDocuments('alerts', access, today, today, 100);
    return rows.map(row => ({
      id: row.id,
      title: `${row.description} #${row.number}`,
      date: row.date,
      direction: row.direction === 1 ? 'IN' : 'OUT',
      party_name: row.party_name,
      amount: Number(row.pending),
      currency_code: row.currency_code ?? 'ARS',
      href: cashFlowDocumentPath(row.id, row.direction, row.category),
    }));
  }

  private async readableTypes(viewer: Viewer) {
    const [sales, purchases, visibleAmounts] = await Promise.all([
      this.access.allowedCategories(viewer.userId, viewer.companyRole, 'sales', 'read'),
      this.access.allowedCategories(viewer.userId, viewer.companyRole, 'purchases', 'read'),
      this.visibleAmounts(viewer),
    ]);
    const allows = (direction: number, categories: string[] | undefined) => {
      if (!categories) return Prisma.sql`dt.direction = ${direction}`;
      if (!categories.length) return Prisma.sql`FALSE`;
      return Prisma.sql`dt.direction = ${direction} AND dt.category IN (${Prisma.join(categories)})`;
    };
    return Prisma.sql`((${allows(1, sales)}) OR (${allows(-1, purchases)})) AND ${visibleAmounts}`;
  }

  private async visibleAmounts(viewer: Viewer) {
    if (viewer.companyRole === 'OWNER' || viewer.companyRole === 'ADMIN'
      || (await this.permissions.build(viewer.userId)).can('sales.orders.view_amounts')) {
      return Prisma.sql`TRUE`;
    }
    return Prisma.sql`(
      dt.category <> 'ORDER' OR NOT (
        COALESCE(dt.hidden_amount_statuses @> jsonb_build_array(d.status), FALSE)
        OR COALESCE(dt.hidden_amount_statuses @> jsonb_build_array(d.status::text), FALSE)
      )
    )`;
  }

  private findDocuments(selection: DocumentSelection, access: Prisma.Sql, from: string, to: string, limit: number) {
    const filters = {
      scheduled: Prisma.sql`c.commitment_date BETWEEN ${from}::date AND ${to}::date`,
      overdue: Prisma.sql`c.commitment_date < ${from}::date`,
      undated: Prisma.sql`c.commitment_date IS NULL`,
      alerts: Prisma.sql`c.commitment_date <= ${to}::date AND c.remind AND ${confirmedStatus}`,
    };
    const order = selection === 'alerts' || selection === 'overdue'
      ? Prisma.sql`c.commitment_date DESC` : Prisma.sql`c.commitment_date ASC`;
    return this.db.getClientForCurrentContext().$queryRaw<OpenDocument[]>`
      SELECT d.id::text, d.number, dt.description, dt.category, dt.direction, bp.name AS party_name,
        CASE WHEN ${orderOperation} THEN COALESCE(co.currency_code, d.currency_code) ELSE d.currency_code END AS currency_code,
        ${pendingAmount} AS pending,
        to_char(c.commitment_date, 'YYYY-MM-DD') AS date
      FROM tenant.documents d
      JOIN tenant.document_types dt ON dt.id = d.document_type_id
      ${operationJoin}
      LEFT JOIN tenant.cash_flow_document_commitments c ON c.document_id = d.id
      LEFT JOIN tenant.business_parties bp ON bp.id = d.party_id
      LEFT JOIN LATERAL (
        SELECT SUM(n.total) AS amount
        FROM tenant.documents n JOIN tenant.document_types nt ON nt.id = n.document_type_id
        WHERE n.deleted_at IS NULL AND n.status = 2 AND nt.category = 'CREDIT_NOTE' AND nt.direction = dt.direction
          AND (
            (${orderOperation} AND n.commercial_operation_id = co.id)
            OR (NOT ${orderOperation} AND dt.category IN ('INVOICE', 'ORDER') AND n.parent_document_id = d.id)
          )
      ) credit ON TRUE
      LEFT JOIN LATERAL (
        SELECT SUM(entry.amount) AS amount
        FROM (${documentAdjustmentAmounts(Prisma.sql`d.id`)}) entry
      ) balance_adjustment ON TRUE
      WHERE d.deleted_at IS NULL AND (${confirmedStatus} OR (dt.category <> 'ORDER' AND d.status = 1))
        AND ${supportedType} AND (${access})
        AND (${documentTotal}) > GREATEST(0, (${documentPaid})) AND NOT ${linkedObligation}
        AND ${pendingAmount} > 0
        AND ${filters[selection]}
      ORDER BY ${order}, d.date, d.id
      LIMIT ${limit}
    `;
  }
}

export function cashFlowDocumentPath(id: string, direction: number, category: string) {
  if (direction === 1 && category === 'ORDER') return `/erp/orders/${id}`;
  return direction === 1 ? `/erp/sales/${id}` : `/erp/purchases/purchases-documents/${id}`;
}
