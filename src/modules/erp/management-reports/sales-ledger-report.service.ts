import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import type { Prisma } from '@/generated/prisma/client';
import * as XLSX from 'xlsx';
import { getStatusLabel, INVOICE_STATUSES, ORDER_STATUSES } from '../documents/types/document-statuses';
import { getSalesCreditNoteTotalsByInvoice, getSalesCreditNoteTotalsByOperation } from '../documents/utils/credit-note-balance';
import { ExportSalesLedgerReportDto, SalesLedgerReportDto } from './dto/sales-ledger-report.dto';

const MAX_REPORT_ROWS = 5_000;
const METADATA_BATCH_SIZE = 100;
const activeCollectionApplication = {
  deleted_at: null,
  payment: { deleted_at: null, type: 'COLLECTION', status: { in: ['CONFIRMED', 'PAID'] } },
} satisfies Prisma.payment_documentsWhereInput;
type DateRange = { from: Date; to: Date };
type SellerGroup = 'SILLAS_HOTELERAS' | 'DISMO' | 'MERCADO_LIBRE';
type FilterOptionKey = 'company_name' | 'point_of_sale' | 'document_reference' | 'seller_name' | 'seller_group' | 'customer_name' | 'product_names' | 'status_label';

export function salesLedgerSellerGroup(name: string): SellerGroup | null {
  const normalized = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('es');
  if (normalized.includes('mercado libre')) return 'MERCADO_LIBRE';
  const firstName = normalized.split(/\s+/)[0];
  if (firstName === 'sofia') return 'SILLAS_HOTELERAS';
  if (firstName === 'valentin' || firstName === 'juan') return 'DISMO';
  return null;
}

function sellerGroupLabel(group: SellerGroup | null | undefined) {
  return group === 'SILLAS_HOTELERAS' ? 'Sillas hoteleras'
    : group === 'DISMO' ? 'Dismo'
      : group === 'MERCADO_LIBRE' ? 'Mercado Libre' : 'Sin grupo';
}

function compareCandidates(left: Candidate, right: Candidate) {
  const dateDifference = right.date.getTime() - left.date.getTime();
  if (dateDifference) return dateDifference;
  const companyDifference = left.company_name.localeCompare(right.company_name, 'es');
  return companyDifference || left.document_id.localeCompare(right.document_id);
}

type CompanyMembership = {
  company: { id: string; name: string; subdomain: string | null };
};

type Candidate = {
  id: string;
  company_id: string;
  company_name: string;
  subdomain: string;
  document_id: string;
  category: 'ORDER' | 'INVOICE';
  number: number;
  date: Date;
  status: number;
  total: unknown;
  currency_code: string | null;
  ref: string | null;
  descrip: string | null;
  commercial_operation_id: string | null;
  parent_document_id: string | null;
  point_of_sale: string | null;
  prefix: string | null;
};

@Injectable()
export class SalesLedgerReportService {
  constructor(private readonly db: PrismaService) {}

  async getReport(dto: SalesLedgerReportDto, userId: string, includeAllRows = false) {
    const range = this.parseRange(dto.date_from, dto.date_to);
    const dateBasis = dto.date_basis ?? 'DOCUMENT';
    const collectionPeriod = dateBasis === 'COLLECTION' ? range : undefined;
    const availableMemberships = await this.getMemberships(dto.company_ids, userId);
    const companyNameTerms = this.filterTerms(dto.company_name);
    const memberships = availableMemberships.filter(({ company }) => companyNameTerms.every((term) =>
      company.name.toLocaleLowerCase('es').includes(term.toLocaleLowerCase('es')),
    ));
    const page = includeAllRows ? 1 : Number(dto.page ?? 1);
    const pageSize = includeAllRows ? MAX_REPORT_ROWS : Number(dto.page_size ?? 25);
    const offset = (page - 1) * pageSize;
    if (offset + pageSize > MAX_REPORT_ROWS) {
      throw new BadRequestException('Acotá el período o la búsqueda para consultar más resultados.');
    }

    const search = dto.search?.trim() ?? '';
    const includeMetadata = !includeAllRows && dto.include_metadata === true;
    const candidateLimit = includeAllRows || includeMetadata ? MAX_REPORT_ROWS : offset + pageSize;
    const candidates: Candidate[] = [];
    let totalRows = 0;

    // Cada tenant se consulta de forma secuencial y con un límite de filas acotado.
    for (const membership of memberships) {
      const company = membership.company;
      const subdomain = company.subdomain!;
      const result = await this.db.withTemporaryTenantClient(`${subdomain}_db`, async (client) => {
        const where = this.buildWhere(range, dto, company.name);
        const total = await client.documents.count({ where });
        const take = Math.min(total, candidateLimit);
        if (take === 0) return { total, rows: [] as any[] };
        const rows = await client.documents.findMany({
          where,
          orderBy: [{ date: 'desc' }, { id: 'asc' }],
          take,
          select: {
            id: true,
            number: true,
            date: true,
            status: true,
            total: true,
            currency_code: true,
            ref: true,
            descrip: true,
            commercial_operation_id: true,
            parent_document_id: true,
            document_types: { select: { category: true } },
            document_sequences: { select: { point_of_sale: true, prefix: true } },
          },
        });
        return { total, rows };
      });

      totalRows += result.total;
      for (const row of result.rows) {
        candidates.push({
          id: `${company.id}:${row.id}`,
          company_id: company.id,
          company_name: company.name,
          subdomain,
          document_id: row.id,
          category: row.document_types.category as 'ORDER' | 'INVOICE',
          number: row.number,
          date: row.date,
          status: row.status,
          total: row.total,
          currency_code: row.currency_code,
          ref: row.ref,
          descrip: row.descrip,
          commercial_operation_id: row.commercial_operation_id,
          parent_document_id: row.parent_document_id,
          point_of_sale: row.document_sequences?.point_of_sale ?? null,
          prefix: row.document_sequences?.prefix ?? null,
        });
      }
      // Conserva sólo los primeros N candidatos globales. Así el uso de memoria
      // queda acotado aunque se consulten 20 empresas con períodos grandes.
      if (candidates.length > candidateLimit) {
        candidates.sort(compareCandidates);
        candidates.length = candidateLimit;
      }
    }

    candidates.sort(compareCandidates);

    const selected = candidates.slice(offset, offset + pageSize);
    const selectedIds = new Set(selected.map((candidate) => candidate.id));
    const enrichmentCandidates = includeMetadata ? candidates : selected;
    const candidatesByCompany = new Map<string, Candidate[]>();
    for (const candidate of enrichmentCandidates) {
      const rows = candidatesByCompany.get(candidate.company_id) ?? [];
      rows.push(candidate);
      candidatesByCompany.set(candidate.company_id, rows);
    }

    const rowsById = new Map<string, Record<string, unknown>>();
    const totalsByCurrency = new Map<string, { total_cents: number; commission_base_cents: number; paid_cents: number }>();
    const filterOptions = Object.fromEntries(
      (['company_name', 'point_of_sale', 'document_reference', 'seller_name', 'seller_group', 'customer_name', 'product_names', 'status_label'] as FilterOptionKey[])
        .map((key) => [key, new Set<string>()]),
    ) as Record<FilterOptionKey, Set<string>>;
    for (const membership of memberships) {
      const company = membership.company;
      const companyCandidates = candidatesByCompany.get(company.id);
      if (!companyCandidates?.length) continue;
      await this.db.withTemporaryTenantClient(`${company.subdomain}_db`, async (client) => {
        for (let start = 0; start < companyCandidates.length; start += METADATA_BATCH_SIZE) {
          const rows = await this.enrichCompanyRows(
            client,
            companyCandidates.slice(start, start + METADATA_BATCH_SIZE),
            collectionPeriod,
            dto.apply_commissionable_products === true,
          );
          for (const row of rows) {
            if (selectedIds.has(String(row.id))) rowsById.set(String(row.id), row);
            if (!includeMetadata) continue;
            const currency = String(row.currency_code);
            const totals = totalsByCurrency.get(currency) ?? { total_cents: 0, commission_base_cents: 0, paid_cents: 0 };
            totals.total_cents += Math.round(Number(row.total_amount) * 100);
            totals.commission_base_cents += Math.round(Number(row.commission_base_amount) * 100);
            totals.paid_cents += Math.round(Number(row.paid_amount) * 100);
            totalsByCurrency.set(currency, totals);
            for (const key of ['company_name', 'point_of_sale', 'document_reference', 'seller_name', 'seller_group', 'customer_name'] as const) {
              if (row[key]) filterOptions[key].add(String(row[key]));
            }
            filterOptions.status_label.add(getStatusLabel(row.category as 'ORDER' | 'INVOICE', Number(row.status)));
            for (const product of row.products as Array<{ name: string }>) filterOptions.product_names.add(product.name);
          }
        }
      });
    }

    return {
      generated_at: new Date().toISOString(),
      period: { from: dto.date_from, to: dto.date_to, basis: dateBasis },
      criteria: {
        companies: memberships.map(({ company }) => company.name).join(', '),
        grouping: 'Una fila por OV con sus facturas asociadas; las facturas sin OV aparecen como filas independientes.',
        date: collectionPeriod
          ? 'El período filtra por fecha efectiva de los cobros aplicados a la venta.'
          : 'El período filtra por fecha de OV; las facturas sin OV, por fecha de factura.',
        payments: 'Sólo cobros confirmados o pagados, por las aplicaciones vigentes al documento u operación.',
        balance: 'Saldo actual = total de OV o factura menos todos los cobros aplicados y notas de crédito confirmadas; mínimo cero.',
        currencies: 'Venta y saldo se expresan en la moneda de la OV; cada cobro y factura conserva su moneda en el detalle. El cobrado se convierte a la moneda de la OV con la cotización guardada.',
        commission_base: dto.apply_commissionable_products === true
          ? 'Los renglones con snapshot usan la marca guardada al emitir; los renglones históricos sin snapshot usan la marca actual del producto y su base neta por línea.'
          : 'Se consideran todos los renglones y se excluye el IVA guardado. La marca de producto no modifica esta vista.',
      },
      page,
      page_size: pageSize,
      total_rows: totalRows,
      available_rows: Math.min(totalRows, MAX_REPORT_ROWS),
      items: selected.map((candidate) => rowsById.get(candidate.id)).filter(Boolean),
      ...(includeMetadata ? {
        metadata: {
          covered_rows: candidates.length,
          complete: totalRows <= MAX_REPORT_ROWS,
          totals: [...totalsByCurrency].sort(([left], [right]) => left.localeCompare(right)).map(([currency_code, cents]) => ({
            currency_code,
            total_amount: cents.total_cents / 100,
            paid_amount: cents.paid_cents / 100,
          })),
          commission_totals: [...totalsByCurrency].sort(([left], [right]) => left.localeCompare(right)).map(([currency_code, cents]) => ({
            currency_code,
            commission_base_amount: cents.commission_base_cents / 100,
          })),
          filter_options: Object.fromEntries(
            Object.entries(filterOptions).map(([key, values]) => [key, [...values].sort((left, right) => left.localeCompare(right, 'es'))]),
          ),
        },
      } : {}),
    };
  }

  async export(dto: ExportSalesLedgerReportDto, userId: string) {
    const report = await this.getReport(dto, userId, true);
    const byCollection = report.period.basis === 'COLLECTION';
    const salesRows = report.items.map((row: any) => ({
      Empresa: row.company_name,
      Fecha: row.date,
      Tipo: row.category === 'ORDER' ? 'OV' : 'Factura sin OV',
      Documento: row.document_reference,
      'Punto de venta': row.point_of_sale ?? '',
      Vendedor: row.seller_name,
      'Grupo de vendedor': sellerGroupLabel(row.seller_group),
      Cliente: row.customer_name,
      Estado: getStatusLabel(row.category, row.status),
      'Estado de cobro': row.payment_state === 'PAID' ? 'Pagado' : row.payment_state === 'PARTIAL' ? 'Parcial' : 'Sin cobrar',
      Moneda: row.currency_code,
      'Base de comisión sin IVA': Number(row.commission_base_amount),
      'Total del documento': Number(row.total_amount),
      [byCollection ? 'Cobrado en el período' : 'Cobrado']: Number(row.paid_amount),
      'Notas de crédito': Number(row.credited_amount),
      [byCollection ? 'Saldo actual' : 'Saldo']: Number(row.balance),
      Productos: row.products.map((product: any) => `${product.name}${product.variant ? ` (${product.variant})` : ''} × ${product.quantity}`).join(' | '),
      Facturas: row.invoices.map((invoice: any) => `${invoice.reference} · ${invoice.date} · ${invoice.currency_code} ${invoice.total}`).join(' | '),
      Cobros: row.payments.map((payment: any) => `#${payment.number} · ${payment.date} · ${payment.method} · ${payment.currency_code} ${payment.amount_applied}`).join(' | '),
    }));

    const baseName = `comisiones-de-venta${byCollection ? '-por-cobro' : ''}-${dto.date_from}-${dto.date_to}`;
    if (dto.format === 'csv') {
      const csv = XLSX.utils.sheet_to_csv(XLSX.utils.json_to_sheet(salesRows), { FS: ';' });
      return {
        filename: `${baseName}.csv`,
        contentType: 'text/csv; charset=utf-8',
        buffer: Buffer.from(`\uFEFF${csv}`, 'utf8'),
      };
    }

    const productRows = report.items.flatMap((row: any) => row.products.map((product: any) => ({
      Empresa: row.company_name,
      Documento: row.document_reference,
      Cliente: row.customer_name,
      Producto: product.name,
      Variante: product.variant ?? '',
      SKU: product.sku ?? '',
      Cantidad: Number(product.quantity),
      'Precio unitario': Number(product.unit_price),
      'Importe de renglón': Number(product.line_amount),
      Comisionable: product.commissionable_snapshot === null
        ? product.commissionable_for_report === null ? 'Histórico' : product.commissionable_for_report ? 'Sí · marca actual' : 'No · marca actual'
        : product.commissionable_snapshot ? 'Sí · snapshot' : 'No · snapshot',
      'Base de comisión': product.commission_base_amount === null
        ? ''
        : dto.apply_commissionable_products === true && product.commissionable_snapshot === false
          ? 0
          : Number(product.commission_base_amount),
      Moneda: product.currency_code,
    })));
    const invoiceRows = report.items.flatMap((row: any) => row.invoices.map((invoice: any) => ({
      Empresa: row.company_name,
      OV: row.document_reference,
      Cliente: row.customer_name,
      Factura: invoice.reference,
      'Punto de venta': invoice.point_of_sale ?? '',
      Fecha: invoice.date,
      Estado: getStatusLabel('INVOICE', invoice.status),
      Total: Number(invoice.total),
      Moneda: invoice.currency_code,
    })));
    const paymentRows = report.items.flatMap((row: any) => row.payments.map((payment: any) => ({
      Empresa: row.company_name,
      Documento: row.document_reference,
      Cliente: row.customer_name,
      Cobro: payment.number,
      Fecha: payment.date,
      Medio: payment.method,
      Referencia: payment.reference ?? payment.description ?? '',
      'Importe aplicado': Number(payment.amount_applied),
      Moneda: payment.currency_code,
      'Aplicado a': payment.applied_to.join(', '),
    })));
    const workbook = XLSX.utils.book_new();
    const appendSheet = (name: string, rows: Record<string, unknown>[]) => {
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), name);
    };
    appendSheet('Ventas', salesRows);
    appendSheet('Productos', productRows);
    appendSheet('Facturas', invoiceRows);
    appendSheet('Cobros', paymentRows);
    appendSheet('Criterios', [{
      Desde: dto.date_from,
      Hasta: dto.date_to,
      'Filtrar por': byCollection ? 'Fecha de cobro' : 'Fecha del documento',
      Empresas: report.criteria.companies || dto.company_ids.length,
      Vendedor: dto.seller?.join(' · ') || 'Todos',
      'Grupo de vendedor': dto.seller_group ? sellerGroupLabel(dto.seller_group) : 'Todos',
      'Punto de venta': dto.point_of_sale?.join(' · ') || 'Todos',
      Cliente: dto.customer?.join(' · ') || 'Todos',
      Documento: dto.document_reference?.join(' · ') || 'Todos',
      Productos: dto.product_name?.join(' · ') || 'Todos',
      'Tipo de documento': dto.category === 'ORDER' ? 'Órdenes de venta' : dto.category === 'INVOICE' ? 'Facturas sin OV' : 'Todos',
      Estado: dto.status_search?.join(' · ') || 'Todos',
      Búsqueda: dto.search?.trim() || 'Sin búsqueda',
      'Filas encontradas': report.total_rows,
      'Filas exportadas': report.items.length,
      'Límite del reporte': report.total_rows > report.items.length ? `Se exportan hasta ${MAX_REPORT_ROWS} filas. Acotá el período o los filtros para obtener el resto.` : 'Sin recorte.',
    }]);
    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    return {
      filename: `${baseName}.xlsx`,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer,
    };
  }

  private buildWhere(range: DateRange, dto: SalesLedgerReportDto, companyName: string) {
    const search = dto.search?.trim() ?? '';
    const searchMatchesCompany = search && companyName.toLocaleLowerCase('es').includes(search.toLocaleLowerCase('es'));
    const statusTerms = this.filterTerms(dto.status_search).map((term) => term.toLocaleLowerCase('es'));
    const documentCategories = dto.category ? [dto.category] : ['ORDER', 'INVOICE'];
    const statusFilter = (category: 'ORDER' | 'INVOICE', cancelledStatus: number) => {
      if (!statusTerms.length) return { not: cancelledStatus };
      const statuses = category === 'ORDER' ? ORDER_STATUSES : INVOICE_STATUSES;
      const matches = Object.entries(statuses)
        .filter(([value, label]) => Number(value) !== cancelledStatus && statusTerms.every((term) =>
          label.toLocaleLowerCase('es').includes(term) || (/^\d+$/.test(term) && value === term),
        ))
        .map(([value]) => Number(value));
      return { in: matches };
    };
    const where: any = {
      deleted_at: null,
      OR: documentCategories.flatMap((category) => category === 'ORDER'
        ? [{ document_types: { direction: 1, category: 'ORDER' }, status: statusFilter('ORDER', 8) }]
        : [{
          document_types: { direction: 1, category: 'INVOICE' },
          status: statusFilter('INVOICE', 3),
          parent_document_id: null,
          commercial_operation_id: null,
        }]),
    };
    const filters: any[] = [];
    const dates = { gte: range.from, lt: range.to };
    if (dto.date_basis === 'COLLECTION') {
      const paymentDocuments = { some: {
        ...activeCollectionApplication,
        payment: {
          ...activeCollectionApplication.payment,
          OR: [{ payment_date: dates }, { payment_date: null, date: dates }],
        },
      } } satisfies Prisma.documentsWhereInput['payment_documents'];
      const invoiceWithCollection = {
        deleted_at: null,
        status: { not: 3 },
        document_types: { direction: 1, category: 'INVOICE' },
        payment_documents: paymentDocuments,
      } satisfies Prisma.documentsWhereInput;
      filters.push({ OR: [
        { payment_documents: paymentDocuments },
        {
          document_types: { category: 'ORDER' },
          OR: [
            { child_documents: { some: invoiceWithCollection } },
            { commercial_operation: { is: { documents: { some: invoiceWithCollection } } } },
          ],
        },
      ] });
    } else {
      where.date = dates;
    }
    for (const term of this.filterTerms(dto.point_of_sale)) {
      filters.push({ document_sequences: { is: { point_of_sale: { contains: term, mode: 'insensitive' } } } });
    }
    for (const term of this.filterTerms(dto.customer)) {
      filters.push(term === 'Sin cliente'
        ? { party_id: null }
        : { business_parties: { is: { name: { contains: term, mode: 'insensitive' } } } });
    }
    for (const seller of this.filterTerms(dto.seller)) {
      if (seller === 'Sin vendedor') {
        filters.push({ OR: [
          { orden_venta_doc: { is: null } },
          { orden_venta_doc: { is: { seller_id: null, seller_partner_id: null } } },
        ] });
        continue;
      }
      const sellerNameTerms = seller.split(/\s+/).filter(Boolean);
      const matchSellerName = {
        AND: sellerNameTerms.map((term) => ({
          OR: [
            { first_name: { contains: term, mode: 'insensitive' } },
            { last_name: { contains: term, mode: 'insensitive' } },
          ],
        })),
      };
      filters.push({
        orden_venta_doc: {
          is: {
            OR: [
              { seller: { is: matchSellerName } },
              { seller_partner: { is: matchSellerName } },
            ],
          },
        },
      });
    }
    if (dto.seller_group) {
      const marketNameMatches = { OR: [
        { AND: [
          { first_name: { contains: 'mercado', mode: 'insensitive' } },
          { first_name: { contains: 'libre', mode: 'insensitive' } },
        ] },
        { AND: [
          { last_name: { contains: 'mercado', mode: 'insensitive' } },
          { last_name: { contains: 'libre', mode: 'insensitive' } },
        ] },
        { AND: [
          { first_name: { contains: 'mercado', mode: 'insensitive' } },
          { last_name: { contains: 'libre', mode: 'insensitive' } },
        ] },
      ] };
      const nameMatches = dto.seller_group === 'MERCADO_LIBRE'
        ? marketNameMatches
        : { AND: [{ OR: (dto.seller_group === 'SILLAS_HOTELERAS' ? ['Sofia', 'Sofía'] : ['Valentin', 'Valentín', 'Juan'])
          .flatMap((name) => [
            { first_name: { equals: name, mode: 'insensitive' } },
            { first_name: { startsWith: `${name} `, mode: 'insensitive' } },
          ]) }, { NOT: marketNameMatches }] };
      filters.push({ orden_venta_doc: { is: { OR: [
        { seller_partner: { is: nameMatches } },
        { seller_partner_id: null, seller: { is: nameMatches } },
      ] } } });
    }
    for (const term of this.filterTerms(dto.document_reference)) {
      const referenceMatches: any[] = [
        { ref: { contains: term, mode: 'insensitive' } },
        { descrip: { contains: term, mode: 'insensitive' } },
      ];
      if (/^\d+$/.test(term) && Number(term) <= 2_147_483_647) referenceMatches.push({ number: Number(term) });
      const generatedReference = term.match(/(?:^|\s)(\d{4})-(\d{1,8})$/);
      if (generatedReference) {
        const pointOfSale = generatedReference[1];
        referenceMatches.push({
          number: Number(generatedReference[2]),
          document_sequences: { is: { point_of_sale: { in: [pointOfSale, String(Number(pointOfSale))] } } },
        });
      } else {
        const generatedNumber = term.match(/(?:^|\s)(\d{1,8})$/);
        if (generatedNumber) referenceMatches.push({ number: Number(generatedNumber[1]) });
      }
      filters.push({ OR: referenceMatches });
    }
    for (const term of this.filterTerms(dto.product_name)) {
      const productItemCondition = {
        some: {
          deleted_at: null,
          products: {
            is: {
              OR: [
                { name: { contains: term, mode: 'insensitive' } },
                { sku: { contains: term, mode: 'insensitive' } },
              ],
            },
          },
        },
      };
      const linkedInvoiceWithProduct = {
        deleted_at: null,
        status: { not: 3 },
        document_types: { direction: 1, category: 'INVOICE' },
        document_items: productItemCondition,
      };
      filters.push({
        OR: [
          { document_items: productItemCondition },
          { child_documents: { some: linkedInvoiceWithProduct } },
          { commercial_operation: { is: { documents: { some: linkedInvoiceWithProduct } } } },
        ],
      });
    }
    if (search && !searchMatchesCompany) {
      const linkedInvoiceSearchFields: any[] = [
        { ref: { contains: search, mode: 'insensitive' } },
        { descrip: { contains: search, mode: 'insensitive' } },
        {
          document_items: {
            some: {
              deleted_at: null,
              products: {
                is: {
                  OR: [
                    { name: { contains: search, mode: 'insensitive' } },
                    { sku: { contains: search, mode: 'insensitive' } },
                  ],
                },
              },
            },
          },
        },
      ];
      if (/^\d+$/.test(search) && Number(search) <= 2_147_483_647) {
        linkedInvoiceSearchFields.push({ number: Number(search) });
      }
      const linkedInvoiceSearch = {
        deleted_at: null,
        status: { not: 3 },
        document_types: { direction: 1, category: 'INVOICE' },
        OR: linkedInvoiceSearchFields,
      };
      const searchOr: any[] = [
        { ref: { contains: search, mode: 'insensitive' } },
        { descrip: { contains: search, mode: 'insensitive' } },
        { business_parties: { is: { name: { contains: search, mode: 'insensitive' } } } },
        {
          document_items: {
            some: {
              deleted_at: null,
              products: {
                is: {
                  OR: [
                    { name: { contains: search, mode: 'insensitive' } },
                    { sku: { contains: search, mode: 'insensitive' } },
                  ],
                },
              },
            },
          },
        },
        {
          orden_venta_doc: {
            is: {
              OR: [
                { seller: { is: { first_name: { contains: search, mode: 'insensitive' } } } },
                { seller: { is: { last_name: { contains: search, mode: 'insensitive' } } } },
                { seller_partner: { is: { first_name: { contains: search, mode: 'insensitive' } } } },
                { seller_partner: { is: { last_name: { contains: search, mode: 'insensitive' } } } },
              ],
            },
          },
        },
        { child_documents: { some: linkedInvoiceSearch } },
        { commercial_operation: { is: { documents: { some: linkedInvoiceSearch } } } },
      ];
      if (/^\d+$/.test(search) && Number(search) <= 2_147_483_647) searchOr.push({ number: Number(search) });
      filters.push({ OR: searchOr });
    }
    if (filters.length) where.AND = filters;
    return where;
  }

  private filterTerms(values?: string[]) {
    return (values ?? []).map((value) => value.trim()).filter(Boolean);
  }

  private async enrichCompanyRows(
    client: any,
    candidates: Candidate[],
    collectionPeriod?: DateRange,
    applyCommissionableProducts = false,
  ) {
    const orderIds = candidates.filter((row) => row.category === 'ORDER').map((row) => row.document_id);
    const operationIds = [...new Set(candidates
      .filter((row) => row.category === 'ORDER' && row.commercial_operation_id)
      .map((row) => row.commercial_operation_id!))];
    const roots = await client.documents.findMany({
      where: { id: { in: candidates.map((row) => row.document_id) }, deleted_at: null },
      select: {
        id: true,
        number: true,
        date: true,
        status: true,
        total: true,
        document_taxes: {
          where: { deleted_at: null },
          select: { tax_amount: true, taxes: { select: { tax_type: true } } },
        },
        currency_code: true,
        exchange_rate: true,
        ref: true,
        descrip: true,
        commercial_operation_id: true,
        parent_document_id: true,
        document_types: { select: { category: true } },
        document_sequences: { select: { point_of_sale: true, prefix: true } },
        business_parties: { select: { name: true } },
        orden_venta_doc: {
          select: {
            seller: { select: { first_name: true, last_name: true } },
            seller_partner: { select: { first_name: true, last_name: true } },
          },
        },
        document_items: {
          where: { deleted_at: null },
          orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            quantity: true,
            unit_price: true,
            price: true,
            commissionable_snapshot: true,
            commission_base_amount: true,
            currency_code: true,
            document_item_taxes: {
              where: { deleted_at: null },
              select: { tax_amount: true, taxes: { select: { tax_type: true } } },
            },
            products: { select: { name: true, sku: true, is_commissionable: true } },
            product_variants: { select: { name: true } },
          },
        },
      },
    });
    const rootById = new Map<string, any>(roots.map((row: any) => [row.id, row]));

    const linkedInvoices = orderIds.length
      ? await client.documents.findMany({
        where: {
          deleted_at: null,
          status: { not: 3 },
          document_types: { direction: 1, category: 'INVOICE' },
          OR: [
            { parent_document_id: { in: orderIds } },
            ...(operationIds.length ? [{ commercial_operation_id: { in: operationIds } }] : []),
          ],
        },
        orderBy: [{ date: 'asc' }, { number: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          number: true,
          date: true,
          status: true,
          total: true,
          currency_code: true,
          ref: true,
          descrip: true,
          parent_document_id: true,
          commercial_operation_id: true,
          document_sequences: { select: { point_of_sale: true, prefix: true } },
        },
      })
      : [];

    const operationById = new Map<string, any>();
    if (operationIds.length) {
      const operations = await client.commercial_operations.findMany({
        where: { id: { in: operationIds } },
        select: { id: true, ordered_total: true, currency_code: true },
      });
      for (const operation of operations) operationById.set(operation.id, operation);
    }

    const invoiceById = new Map<string, any>(linkedInvoices.map((invoice: any) => [invoice.id, invoice]));
    const groupDocsByCandidate = new Map<string, any[]>();
    const candidateByDocumentId = new Map<string, Candidate>();
    for (const candidate of candidates) {
      const root: any = rootById.get(candidate.document_id);
      if (!root) continue;
      candidateByDocumentId.set(root.id, candidate);
      const invoices = candidate.category === 'ORDER'
        ? linkedInvoices.filter((invoice: any) =>
          (invoice.parent_document_id && invoice.parent_document_id === root.id)
          || (root.commercial_operation_id && invoice.commercial_operation_id === root.commercial_operation_id),
        )
        : [];
      const documents = [root, ...invoices];
      groupDocsByCandidate.set(candidate.id, documents);
      for (const invoice of invoices) candidateByDocumentId.set(invoice.id, candidate);
    }

    const groupDocumentIds = [...new Set([...candidateByDocumentId.keys()])];
    const applications = groupDocumentIds.length
      ? await client.payment_documents.findMany({
        where: {
          document_id: { in: groupDocumentIds },
          ...activeCollectionApplication,
        },
        orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
        select: {
          document_id: true,
          amount_applied: true,
          document: { select: { id: true, currency_code: true, exchange_rate: true, ref: true, descrip: true, number: true } },
          payment: {
            select: {
              id: true,
              number: true,
              date: true,
              payment_date: true,
              payment_method: true,
              amount: true,
              currency_code: true,
              exchange_rate: true,
              reference: true,
              description: true,
            },
          },
        },
      })
      : [];

    const applicationGroups = new Map<string, Map<string, any>>();
    const paidByCandidate = new Map<string, { current: number; inPeriod: number }>();
    for (const application of applications as any[]) {
      const candidate = candidateByDocumentId.get(application.document_id);
      if (!candidate) continue;
      const groupKey = candidate.id;
      const target = candidate.category === 'ORDER'
        ? (operationById.get(candidate.commercial_operation_id ?? '')?.currency_code || candidate.currency_code || 'ARS')
        : (candidate.currency_code || 'ARS');
      const paymentCurrency = application.payment.currency_code || target;
      const exchangeRate = application.payment.exchange_rate ?? application.document.exchange_rate;
      const amountApplied = Number(application.amount_applied);
      const convertedAmount = this.convertCurrency(amountApplied, paymentCurrency, target, exchangeRate);
      const paid = paidByCandidate.get(groupKey) ?? { current: 0, inPeriod: 0 };
      paid.current += convertedAmount;
      paidByCandidate.set(groupKey, paid);

      const paymentDate = application.payment.payment_date ?? application.payment.date;
      if (collectionPeriod && (paymentDate < collectionPeriod.from || paymentDate >= collectionPeriod.to)) continue;
      paid.inPeriod += convertedAmount;

      const byPayment = applicationGroups.get(groupKey) ?? new Map<string, any>();
      const current = byPayment.get(application.payment.id) ?? {
        id: application.payment.id,
        number: application.payment.number,
        date: paymentDate.toISOString().slice(0, 10),
        method: application.payment.payment_method,
        reference: application.payment.reference,
        description: application.payment.description,
        currency_code: paymentCurrency,
        amount_applied: 0,
        applied_to: new Set<string>(),
      };
      current.amount_applied += amountApplied;
      current.applied_to.add(this.documentReference(
        application.document,
        application.document.id === candidate.document_id ? candidate.category : 'INVOICE',
      ));
      byPayment.set(application.payment.id, current);
      applicationGroups.set(groupKey, byPayment);
    }

    const creditedByOperation = operationIds.length
      ? await getSalesCreditNoteTotalsByOperation(client, operationIds)
      : new Map<string, number>();
    const creditInvoiceIds = [...new Set([
      ...candidates.filter((row) => row.category === 'INVOICE').map((row) => row.document_id),
      ...linkedInvoices.map((invoice: any) => invoice.id),
      ...candidates.filter((row) => row.category === 'ORDER').map((row) => row.document_id),
    ])];
    const creditedByInvoice = creditInvoiceIds.length
      ? await getSalesCreditNoteTotalsByInvoice(client, creditInvoiceIds)
      : new Map<string, number>();

    return candidates.flatMap((candidate) => {
      const root: any = rootById.get(candidate.document_id);
      if (!root) return [];
      const operation = operationById.get(root.commercial_operation_id ?? '');
      const documents = groupDocsByCandidate.get(candidate.id) ?? [root];
      const invoices = documents
        .filter((document: any) => document.document_types?.category === 'INVOICE' || document.id !== root.id)
        .map((invoice: any) => {
          const detail = invoiceById.get(invoice.id) ?? invoice;
          const billed = detail.status === 2;
          return {
            id: detail.id,
            reference: this.documentReference(detail, 'INVOICE'),
            point_of_sale: detail.document_sequences?.point_of_sale ?? null,
            date: detail.date.toISOString().slice(0, 10),
            status: detail.status,
            total: Number(detail.total),
            currency_code: detail.currency_code || candidate.currency_code || 'ARS',
            confirmed: billed,
          };
        });
      const currencyCode = (operation?.currency_code || root.currency_code || 'ARS').toUpperCase();
      const totalAmount = Number(operation?.ordered_total ?? root.total ?? 0);
      const itemsHaveCommissionSnapshots = root.document_items.length > 0 && root.document_items.every(
        (item: any) => item.commissionable_snapshot !== null && item.commissionable_snapshot !== undefined
          && item.commission_base_amount !== null && item.commission_base_amount !== undefined,
      );
      const isCommissionableForReport = (item: any) => item.commissionable_snapshot === null || item.commissionable_snapshot === undefined
        ? item.products ? item.products.is_commissionable !== false : true
        : Boolean(item.commissionable_snapshot);
      let commissionBaseAmount: number;
      if (applyCommissionableProducts && root.document_items.length > 0) {
        // Los snapshots explícitos preservan el criterio de la operación. En renglones
        // históricos sin snapshot, usamos la marca actual del producto para poder filtrarlos.
        const commissionableItemsBase = root.document_items.reduce(
          (sum: number, item: any) => isCommissionableForReport(item)
            ? sum + Number(item.commission_base_amount ?? item.price ?? 0)
            : sum,
          0,
        );
        commissionBaseAmount = this.convertCurrency(
          commissionableItemsBase,
          (root.currency_code || currencyCode).toUpperCase(),
          currencyCode,
          root.exchange_rate,
        );
      } else if (itemsHaveCommissionSnapshots) {
        const netCommissionableItems = root.document_items.reduce(
          (sum: number, item: any) => sum + Number(item.commission_base_amount),
          0,
        );
        commissionBaseAmount = this.convertCurrency(
          netCommissionableItems,
          (root.currency_code || currencyCode).toUpperCase(),
          currencyCode,
          root.exchange_rate,
        );
      } else {
        // Para documentos anteriores a los snapshots, conservamos la base histórica
        // y restamos el IVA disponible sin inferir impuestos ni cambiar su saldo.
        const documentTaxes = root.document_taxes ?? [];
        const ivaSnapshots = documentTaxes.filter((tax: any) => tax.taxes.tax_type?.toUpperCase() === 'IVA');
        const ivaAmountInDocumentCurrency = ivaSnapshots.length
          ? ivaSnapshots.reduce((sum: number, tax: any) => sum + Number(tax.tax_amount), 0)
          : root.document_items.reduce((itemsTotal: number, item: any) => itemsTotal + (item.document_item_taxes ?? []).reduce(
            (itemTotal: number, tax: any) => tax.taxes.tax_type?.toUpperCase() === 'IVA' ? itemTotal + Number(tax.tax_amount) : itemTotal,
            0,
          ), 0);
        const ivaAmount = this.convertCurrency(
          ivaAmountInDocumentCurrency,
          (root.currency_code || currencyCode).toUpperCase(),
          currencyCode,
          root.exchange_rate,
        );
        commissionBaseAmount = Math.max(0, Number((totalAmount - ivaAmount).toFixed(2)));
      }
      const paid = paidByCandidate.get(candidate.id);
      const paidAmount = Math.max(0, Number((paid?.inPeriod ?? 0).toFixed(2)));
      const currentPaidAmount = Math.max(0, Number((paid?.current ?? 0).toFixed(2)));
      const creditedAmount = operation
        ? creditedByOperation.get(operation.id) ?? 0
        : candidate.category === 'INVOICE'
          ? creditedByInvoice.get(root.id) ?? 0
          : documents.reduce((sum: number, document: any) => sum + (creditedByInvoice.get(document.id) ?? 0), creditedByInvoice.get(root.id) ?? 0);
      const balance = Math.max(0, Number((totalAmount - currentPaidAmount - creditedAmount).toFixed(2)));
      const paymentState = balance <= 0.01 ? 'PAID' : currentPaidAmount > 0 ? 'PARTIAL' : 'UNPAID';
      const paymentRows = [...(applicationGroups.get(candidate.id)?.values() ?? [])]
        .map((payment: any) => ({ ...payment, applied_to: [...payment.applied_to] }))
        .sort((left: any, right: any) => left.date.localeCompare(right.date) || left.number - right.number);
      const seller = root.orden_venta_doc?.seller_partner ?? root.orden_venta_doc?.seller;
      const sellerName = seller ? `${seller.first_name ?? ''} ${seller.last_name ?? ''}`.trim() : '';
      const products = root.document_items
        .filter((item: any) => !applyCommissionableProducts || isCommissionableForReport(item))
        .map((item: any) => ({
        id: item.id,
        name: item.products?.name ?? 'Artículo sin producto',
        variant: item.product_variants?.name ?? null,
        sku: item.products?.sku ?? null,
        quantity: Number(item.quantity),
        unit_price: Number(item.unit_price),
        line_amount: Number(item.price),
        commissionable_snapshot: item.commissionable_snapshot === null || item.commissionable_snapshot === undefined
          ? null
          : Boolean(item.commissionable_snapshot),
        commissionable_for_report: item.commissionable_snapshot === null || item.commissionable_snapshot === undefined
          ? item.products ? item.products.is_commissionable !== false : null
          : Boolean(item.commissionable_snapshot),
        commission_base_amount: item.commission_base_amount === null || item.commission_base_amount === undefined
          ? item.price === null || item.price === undefined ? null : Number(item.price)
          : Number(item.commission_base_amount),
        currency_code: (item.currency_code || root.currency_code || 'ARS').toUpperCase(),
      }));
      const category = candidate.category;
      return [{
        id: candidate.id,
        company_id: candidate.company_id,
        company_name: candidate.company_name,
        subdomain: candidate.subdomain,
        document_id: root.id,
        category,
        document_reference: this.documentReference(root, category),
        point_of_sale: root.document_sequences?.point_of_sale ?? null,
        date: root.date.toISOString().slice(0, 10),
        seller_name: sellerName || 'Sin vendedor',
        seller_group: salesLedgerSellerGroup(sellerName),
        customer_name: root.business_parties?.name ?? 'Sin cliente',
        status: root.status,
        currency_code: currencyCode,
        total_amount: Number(totalAmount.toFixed(2)),
        commission_base_amount: commissionBaseAmount,
        paid_amount: paidAmount,
        credited_amount: Number(Number(creditedAmount).toFixed(2)),
        balance,
        payment_state: paymentState,
        products,
        invoices,
        payments: paymentRows,
      }];
    });
  }

  private convertCurrency(amount: number, fromCurrency: string, toCurrency: string, rateValue?: unknown) {
    const from = fromCurrency.toUpperCase();
    const to = toCurrency.toUpperCase();
    if (from === to) return amount;
    const rate = Number(rateValue);
    if (!Number.isFinite(rate) || rate <= 0) return amount;
    if (from === 'USD' && to === 'ARS') return amount * rate;
    if (from === 'ARS' && to === 'USD') return amount / rate;
    return amount;
  }

  private documentReference(document: any, category: 'ORDER' | 'INVOICE') {
    const reference = document.ref?.trim() || document.descrip?.trim();
    if (reference) return reference;
    const prefix = document.document_sequences?.prefix?.trim();
    const pointOfSale = document.document_sequences?.point_of_sale?.trim();
    const number = String(document.number).padStart(8, '0');
    return [prefix, pointOfSale ? `${pointOfSale.padStart(4, '0')}-${number}` : number].filter(Boolean).join(' ')
      || `${category === 'ORDER' ? 'OV' : 'Factura'} #${document.number}`;
  }

  private parseRange(dateFrom: string, dateTo: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateFrom) || !/^\d{4}-\d{2}-\d{2}$/.test(dateTo) || dateFrom > dateTo) {
      throw new BadRequestException('Ingresá un período válido: Desde debe ser anterior o igual a Hasta.');
    }
    const from = new Date(`${dateFrom}T00:00:00.000Z`);
    const to = new Date(`${dateTo}T00:00:00.000Z`);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())
      || from.toISOString().slice(0, 10) !== dateFrom
      || to.toISOString().slice(0, 10) !== dateTo) {
      throw new BadRequestException('Ingresá fechas válidas para el período.');
    }
    to.setUTCDate(to.getUTCDate() + 1);
    return { from, to };
  }

  private async getMemberships(companyIds: string[], userId: string) {
    const uniqueIds = [...new Set(companyIds)];
    if (!uniqueIds.length || uniqueIds.length > 20) throw new BadRequestException('Seleccioná entre 1 y 20 empresas.');
    const memberships = await this.db.getDefaultClient().company_users.findMany({
      where: { user_id: userId, company_id: { in: uniqueIds }, company: { deleted_at: null, subdomain: { not: null } } },
      select: { company: { select: { id: true, name: true, subdomain: true } } },
    });
    if (memberships.length !== uniqueIds.length || memberships.some((row) => !row.company.subdomain)) {
      throw new ForbiddenException('Una o más empresas no están disponibles para este usuario.');
    }
    return memberships as CompanyMembership[];
  }
}
