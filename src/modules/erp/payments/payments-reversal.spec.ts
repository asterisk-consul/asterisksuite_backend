import { PaymentsService } from './payments.service';

jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('@/generated/prisma/client', () => ({ Prisma: { sql: jest.fn(), join: jest.fn() } }));
jest.mock('../documents-sales/documents_sales.services', () => ({ DocumentsSalesService: class {} }));
jest.mock('../documents-sales/sales-commercial-flow.service', () => ({ SalesCommercialFlowService: class {} }));
jest.mock('../current-accounts/current-accounts.service', () => ({ CurrentAccountsService: class {} }));
jest.mock('../currencies/currency-conversion.service', () => ({ CurrencyConversionService: class {} }));
jest.mock('../bank-movements/bank-movements.service', () => ({ BankMovementsService: class {} }));
jest.mock('@/modules/logistica/cash-boxes/cash-boxes.service', () => ({ CashBoxesService: class {} }));
jest.mock('../credit-cards/credit-cards.service', () => ({ CreditCardsService: class {} }));
jest.mock('../intercompany-treasury/intercompany-treasury.service', () => ({ IntercompanyTreasuryService: class {} }));

describe('reversión de aplicaciones de pago', () => {
  it.each([100, 150])('descuenta la aplicación de 100 del importe pagado %s', async (paid) => {
    const client = {
      withholdings: { updateMany: jest.fn() },
      payment_documents: { findMany: jest.fn().mockResolvedValue([
        { document_id: 'invoice', amount_applied: { toNumber: () => 100 } },
      ]) },
      documents: {
        findUnique: jest.fn(async ({ select }: any) => select
          ? { id: 'invoice', currency_code: 'ARS', exchange_rate: null,
              ...(select.paid_amount ? { paid_amount: paid } : {}),
              converted_paid_amount: paid }
          : { document_types: { category: 'INVOICE' } }),
        update: jest.fn(),
      },
      hr_account_entries: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new PaymentsService(
      { getClientForCurrentContext: () => client } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    );
    jest.spyOn(service as any, 'removePaymentBankCashMovements').mockResolvedValue(undefined);
    await (service as any).reverseSideEffects({
      id: 'payment', payment_method: 'CASH', currency_code: 'ARS', party_id: null,
    }, 'user');

    expect(client.payment_documents.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { payment_id: 'payment', deleted_at: null },
    }));
    expect(client.documents.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'invoice' },
      data: expect.objectContaining({
        paid_amount: { decrement: 100 },
        converted_paid_amount: { decrement: 100 },
      }),
    }));
  });
});
