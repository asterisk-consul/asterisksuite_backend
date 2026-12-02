import { SalesLedgerReportService, salesLedgerSellerGroup } from './sales-ledger-report.service';
import type { SalesLedgerReportDto } from './dto/sales-ledger-report.dto';

jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class {} }));

describe('SalesLedgerReportService metadata', () => {
  it.each([
    ['SOFIA  AMBROGIO', 'SILLAS_HOTELERAS'],
    ['Sofía Ambrogio', 'SILLAS_HOTELERAS'],
    ['VALENTIN RASETTI', 'DISMO'],
    ['Valentín Rasetti', 'DISMO'],
    ['Juan Pérez', 'DISMO'],
    ['Ventas Mercado Libre', 'MERCADO_LIBRE'],
    ['Juan Mercado Libre', 'MERCADO_LIBRE'],
    ['MERCADO  LIBRE', 'MERCADO_LIBRE'],
    ['Sin vendedor', null],
  ])('groups %s as %s', (name, expected) => {
    expect(salesLedgerSellerGroup(name)).toBe(expected);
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
});
