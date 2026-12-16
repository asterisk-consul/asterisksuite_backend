import { SalesLedgerReportService } from './sales-ledger-report.service';
import { SalesLedgerReportDto } from './dto/sales-ledger-report.dto';
import { validate } from 'class-validator';
import * as XLSX from 'xlsx';

jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class {} }));

describe('SalesLedgerReportService metadata', () => {
  it('filters by configured employee and partner membership', () => {
    const service = new SalesLedgerReportService({} as never);
    const where = (service as any).buildWhere(
      { from: new Date('2026-11-01'), to: new Date('2026-12-01') },
      { seller_group: 'GRUPO_NUEVO' }, 'Avanzia',
      [{ employee_id: 'employee-id', partner_id: null }, { employee_id: null, partner_id: 'partner-id' }],
    );
    expect(where.AND).toContainEqual({ orden_venta_doc: { is: { OR: [
      { seller_id: { in: ['employee-id'] } }, { seller_partner_id: { in: ['partner-id'] } },
    ] } } });
  });

  it('totals all filtered documents by currency, beyond the visible page', async () => {
    const companies = [
      { id: 'company-a', name: 'Avanzia', subdomain: 'avanzia' },
      { id: 'company-b', name: 'Dismo', subdomain: 'dismo' },
    ];
    const documents = {
      avanzia_db: [
        { id: 'a-1', date: new Date('2026-12-01'), total: 100, currency_code: 'ARS' },
        { id: 'a-2', date: new Date('2026-11-30'), total: 50, currency_code: 'USD' },
      ],
      dismo_db: [
        { id: 'b-1', date: new Date('2026-12-02'), total: 200, currency_code: 'ARS' },
      ],
    };
    const paid = { 'a-1': 40, 'a-2': 20, 'b-1': 60 };
    const sellers = { 'a-1': 'SOFIA AMBROGIO', 'a-2': 'VALENTIN RASETTI', 'b-1': 'MERCADO LIBRE' };
    const groups = { 'a-1': 'SILLAS_HOTELERAS', 'a-2': 'DISMO', 'b-1': 'MERCADO_LIBRE' };
    const db = {
      getDefaultClient: () => ({ company_users: { findMany: async () => companies.map(company => ({ company })) } }),
      withTemporaryTenantClient: async (database: keyof typeof documents, callback: (client: unknown) => Promise<unknown>) => {
        const rows = documents[database];
        return callback({ documents: {
          count: async () => rows.length,
          findMany: async ({ take }: { take: number }) => rows.slice(0, take).map(row => ({
            ...row,
            number: 1,
            status: 2,
            ref: row.id,
            descrip: null,
            commercial_operation_id: null,
            parent_document_id: null,
            document_types: { category: 'ORDER' },
            document_sequences: { point_of_sale: '0001', prefix: 'OV' },
          })),
        } });
      },
    };
    const service = new SalesLedgerReportService(db as never);
    const enrich = jest.spyOn(service as any, 'enrichCompanyRows').mockImplementation(async (_client: unknown, candidates: Array<{ id: string; document_id: keyof typeof paid; company_name: string; currency_code: string }>) =>
      candidates.map(candidate => ({
        id: candidate.id,
        company_name: candidate.company_name,
        point_of_sale: '0001',
        document_reference: candidate.document_id,
        seller_name: sellers[candidate.document_id],
        seller_group: groups[candidate.document_id],
        customer_name: 'Cliente',
        category: 'ORDER',
        status: 2,
        currency_code: candidate.currency_code,
        total_amount: documents[candidate.id.startsWith('company-a') ? 'avanzia_db' : 'dismo_db'].find(row => row.id === candidate.document_id)!.total,
        paid_amount: paid[candidate.document_id],
        products: [{ name: 'Silla' }],
      })));
    const dto = {
      company_ids: companies.map(company => company.id),
      date_from: '2026-11-01',
      date_to: '2026-12-02',
      page: 1,
      page_size: 2,
      include_metadata: true,
    } as SalesLedgerReportDto;

    const first = await service.getReport(dto, 'user-id');
    expect(first.total_rows).toBe(3);
    expect(first.items).toHaveLength(2);
    expect(first.metadata?.totals).toEqual([
      { currency_code: 'ARS', total_amount: 300, paid_amount: 100 },
      { currency_code: 'USD', total_amount: 50, paid_amount: 20 },
    ]);
    expect(first.metadata?.filter_options.seller_group).toEqual(['DISMO', 'MERCADO_LIBRE', 'SILLAS_HOTELERAS']);
    expect(first.metadata?.filter_options.product_names).toEqual(['Silla']);

    enrich.mockClear();
    const second = await service.getReport({ ...dto, page: 2, include_metadata: false }, 'user-id');
    expect(second.items).toHaveLength(1);
    expect(second.metadata).toBeUndefined();
    expect(enrich).toHaveBeenCalledTimes(1);
  });

  it('accepts both date bases and rejects unknown values at the API boundary', async () => {
    const input = {
      company_ids: ['00000000-0000-4000-8000-000000000001'],
      date_from: '2026-11-01',
      date_to: '2026-11-30',
    };
    for (const date_basis of [undefined, 'DOCUMENT', 'COLLECTION', 'other']) {
      const errors = await validate(Object.assign(new SalesLedgerReportDto(), input, { date_basis }));
      expect(errors.map(error => error.property)).toEqual(date_basis === 'other' ? ['date_basis'] : []);
    }
  });

  it('scopes collections by effective date, groups their applications, and preserves the current balance', async () => {
    const company = { id: 'company', name: 'Avanzia', subdomain: 'avanzia' };
    const order = {
      id: 'order', date: new Date('2026-10-14'), number: 1, status: 1, total: 100, currency_code: 'USD',
      ref: 'OV 1', commercial_operation_id: 'operation', parent_document_id: null, document_types: { category: 'ORDER' }, document_items: [],
    };
    const invoice = {
      ...order, id: 'invoice-of-order', ref: 'FA 1', parent_document_id: order.id, status: 2,
      document_types: { category: 'INVOICE' },
    };
    const standalone = {
      ...invoice, id: 'standalone', ref: 'FA 2', commercial_operation_id: null, parent_document_id: null,
      date: new Date('2026-11-01'), total: 200, currency_code: 'ARS',
    };
    const payment = (number: number, date: string, effectiveDate?: string, currency = 'USD') => ({
      id: `payment-${number}`, number, date: new Date(date), payment_date: effectiveDate ? new Date(effectiveDate) : null,
      payment_method: 'TRANSFER', currency_code: currency, exchange_rate: currency === 'ARS' ? 1_500 : null,
    });
    const application = (document: Pick<typeof order, 'id' | 'ref' | 'number' | 'currency_code'>, amount_applied: number, receipt: ReturnType<typeof payment>) => ({
      document_id: document.id, document, amount_applied, payment: receipt,
    });
    const firstPayment = payment(1, '2026-11-06', '2026-10-31');
    const splitPayment = payment(2, '2026-10-28', '2026-11-01');
    const endOfPeriod = payment(3, '2026-11-30', undefined, 'ARS');
    const decemberPayment = payment(4, '2026-12-01');
    const applications = [
      application(order, 25, firstPayment),
      application(order, 15, splitPayment),
      application(invoice, 25, splitPayment),
      application(invoice, 15_000, endOfPeriod),
      application(standalone, 60, endOfPeriod),
      application(invoice, 25, decemberPayment),
    ];
    const client = {
      documents: {
        count: jest.fn(async ({ where }) => where.date ? 1 : 2),
        findMany: jest.fn(async ({ where, take }) => {
          if (take) return (where.date ? [standalone] : [standalone, order]).slice(0, take);
          if (!where.id) return [invoice];
          return [order, standalone].filter(doc => where.id.in.includes(doc.id));
        }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      commercial_operations: { findMany: async () => [{ id: 'operation', ordered_total: 100, currency_code: 'USD' }] },
      payment_documents: { findMany: jest.fn(async ({ where }) => applications.filter(record => where.document_id.in.includes(record.document_id))) },
    };
    const db = {
      getDefaultClient: () => ({ company_users: { findMany: async () => [{ company }] } }),
      withTemporaryTenantClient: async (_database: string, callback: (value: typeof client) => Promise<unknown>) => callback(client),
    };
    const service = new SalesLedgerReportService(db as never);
    const query = Object.assign(new SalesLedgerReportDto(), {
      company_ids: [company.id], date_from: '2026-11-01', date_to: '2026-11-30', include_metadata: true,
    });
    const byDocument = await service.getReport(query, 'user');
    expect(byDocument.period.basis).toBe('DOCUMENT');
    expect(byDocument.metadata?.totals).toEqual([{ currency_code: 'ARS', total_amount: 200, paid_amount: 60 }]);

    const byCollection = { ...query, date_basis: 'COLLECTION' as const };
    const result = await service.getReport(byCollection, 'user');
    const dates = { gte: new Date('2026-11-01'), lt: new Date('2026-12-01') };
    const qualifying = { some: { deleted_at: null, payment: {
      deleted_at: null, type: 'COLLECTION', status: { in: ['CONFIRMED', 'PAID'] },
      OR: [{ payment_date: dates }, { payment_date: null, date: dates }],
    } } };
    const linked = { deleted_at: null, status: { not: 3 }, document_types: { direction: 1, category: 'INVOICE' }, payment_documents: qualifying };
    const where = client.documents.count.mock.calls.at(-1)![0].where;
    expect(where).not.toHaveProperty('date');
    expect(where.AND).toContainEqual({ OR: [
      { payment_documents: qualifying },
      { document_types: { category: 'ORDER' }, OR: [
        { child_documents: { some: linked } },
        { commercial_operation: { is: { documents: { some: linked } } } },
      ] },
    ] });
    expect(client.payment_documents.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({
      deleted_at: null, payment: { deleted_at: null, type: 'COLLECTION', status: { in: ['CONFIRMED', 'PAID'] } },
    }) }));
    expect(result.period.basis).toBe('COLLECTION');
    expect(result.items).toHaveLength(2);
    expect(result.metadata?.totals).toEqual([
      { currency_code: 'ARS', total_amount: 200, paid_amount: 60 },
      { currency_code: 'USD', total_amount: 100, paid_amount: 50 },
    ]);
    expect(result.items.find(row => row?.document_id === order.id)).toMatchObject({
      date: '2026-10-14', paid_amount: 50, balance: 0, payment_state: 'PAID',
      invoices: [expect.objectContaining({ id: invoice.id })],
      payments: [
        expect.objectContaining({ id: splitPayment.id, date: '2026-11-01', amount_applied: 40, applied_to: ['OV 1', 'FA 1'] }),
        expect.objectContaining({ id: endOfPeriod.id, date: '2026-11-30', amount_applied: 15_000 }),
      ],
    });

    const file = await service.export({ ...byCollection, format: 'xlsx' }, 'user');
    const workbook = XLSX.read(file.buffer);
    expect(file.filename).toContain('-por-cobro-');
    expect(XLSX.utils.sheet_to_json(workbook.Sheets.Ventas!)).toContainEqual(expect.objectContaining({ Documento: 'OV 1', 'Cobrado en el período': 50, 'Saldo actual': 0 }));
    expect(XLSX.utils.sheet_to_json(workbook.Sheets.Criterios!)).toEqual([expect.objectContaining({ 'Filtrar por': 'Fecha de cobro' })]);
    const csv = await service.export({ ...byCollection, format: 'csv' }, 'user');
    expect(csv.buffer.toString('utf8').split('\n')[0]).toContain(';Cobrado en el período;Notas de crédito;Saldo actual;');
  });
});
