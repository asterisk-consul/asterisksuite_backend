import { PaymentsService } from './payments.service';

jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class PrismaService {} }));
jest.mock('@/generated/prisma/client', () => ({ Prisma: { sql: jest.fn(), join: jest.fn() } }));
jest.mock('../documents-sales/documents_sales.services', () => ({ DocumentsSalesService: class {} }));
jest.mock('../documents-sales/sales-commercial-flow.service', () => ({ SalesCommercialFlowService: class {} }));
jest.mock('../current-accounts/current-accounts.service', () => ({ CurrentAccountsService: class {} }));
jest.mock('../currencies/currency-conversion.service', () => ({ CurrencyConversionService: class {} }));
jest.mock('../bank-movements/bank-movements.service', () => ({ BankMovementsService: class {} }));
jest.mock('@/modules/logistica/cash-boxes/cash-boxes.service', () => ({ CashBoxesService: class {} }));
jest.mock('../credit-cards/credit-cards.service', () => ({ CreditCardsService: class {} }));
jest.mock('../intercompany-treasury/intercompany-treasury.service', () => ({ IntercompanyTreasuryService: class {} }));

const decimal = (value: number) => ({ toNumber: () => value, valueOf: () => value });

describe('confirmación de pagos con cotización propia', () => {
  it.each([
    { currency: 'ARS', amount: 15291030, invoiceAmounts: [7131, 2250], rates: [1570, 1615] },
    { currency: 'USD', amount: 2000, invoiceAmounts: [2000], rates: [1500] },
  ])('aplica un pago en $currency sin crear compensaciones automáticas', async ({ currency, amount, invoiceAmounts, rates }) => {
    const documents = invoiceAmounts.map((total, index) => ({
      id: `invoice-${index}`, number: index + 26, total: decimal(total),
      paid_amount: decimal(0), currency_code: 'USD', exchange_rate: decimal(rates[index]!),
      converted_paid_amount: decimal(0), document_types: { category: 'INVOICE', direction: -1 },
    }));
    const payment = {
      id: 'payment', number: 217, type: 'PAYMENT', status: 'DRAFT', payment_mode: 'NORMAL',
      party_id: 'supplier', party_type: 'SUPPLIER', date: new Date('2026-11-27T00:00:00Z'),
      payment_method: 'BANK_TRANSFER', bank_account_id: 'bank', currency_code: currency,
      amount: decimal(amount), exchange_rate: 1630, rate_type: 'OFFICIAL',
    };
    const links = documents.map(document => ({
      document_id: document.id,
      amount_applied: decimal(document.total.toNumber() * (currency === 'ARS' ? 1630 : 1)),
    }));
    const client: any = {
      creditor_loan_payments: { findUnique: jest.fn().mockResolvedValue(null) },
      payment_documents: { findMany: jest.fn().mockResolvedValue(links) },
      documents: {
        groupBy: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(({ where }) => Promise.resolve(documents.find(document => document.id === where.id))),
        findMany: jest.fn().mockResolvedValue(documents.map(document => ({ id: document.id, commercial_operation_id: null }))),
        update: jest.fn().mockResolvedValue({}),
      },
      treasury_obligations: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      withholdings: { findMany: jest.fn().mockResolvedValue([]) },
      current_account_entries: {
        findFirst: jest.fn().mockResolvedValue({ id: 'invoice-entry' }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      payments: { findUnique: jest.fn().mockResolvedValue(payment), update: jest.fn().mockResolvedValue({ ...payment, status: 'CONFIRMED' }) },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    client.$transaction = jest.fn(callback => callback(client));
    const accountService = { addEntry: jest.fn().mockResolvedValue({}) };
    const service = new PaymentsService(
      { getClientForCurrentContext: () => client } as any,
      { getBaseCurrency: jest.fn().mockResolvedValue({ code: 'ARS' }) } as any,
      accountService as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    );
    jest.spyOn(service, 'findOne').mockResolvedValue(payment as any);
    jest.spyOn(service as any, 'getCompanyId').mockReturnValue('company');
    jest.spyOn(service as any, 'createBankMovement').mockResolvedValue(undefined);

    const result = await service.confirm(payment.id, 'user');

    expect(result.status).toBe('CONFIRMED');
    expect(client.documents.update).toHaveBeenCalledTimes(documents.length);
    documents.forEach(document => {
      expect(client.documents.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: document.id },
        data: expect.objectContaining({ paid_amount: { increment: document.total.toNumber() } }),
      }));
    });
    expect(accountService.addEntry).toHaveBeenCalledTimes(1);
    expect(accountService.addEntry).toHaveBeenCalledWith(expect.objectContaining({
      type: 'PAYMENT', reference_type: 'payment', amount, exchange_rate: 1630,
    }), 'user', client);
  });
});
