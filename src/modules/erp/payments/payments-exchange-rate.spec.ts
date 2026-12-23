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

    // Otro pago consumió el saldo entre la validación previa y la lectura bajo bloqueo.
    client.documents.findUnique.mockImplementationOnce(async () => documents[0]);
    if (documents.length > 1) client.documents.findUnique.mockImplementationOnce(async () => documents[1]);
    client.documents.findUnique.mockImplementationOnce(async () => ({ ...documents[0], paid_amount: documents[0].total }));
    await expect(service.confirm(payment.id, 'user')).rejects.toThrow('Cambió el pendiente');
    expect(client.documents.update).not.toHaveBeenCalled();
    expect(accountService.addEntry).not.toHaveBeenCalled();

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

describe('corrección de cotización de anticipos confirmados', () => {
  function setup({ currency = 'ARS', amount = 150000, includeDocument = false, documentCategory = 'INVOICE', sourceDocumentId = '' } = {}) {
    const isOrder = documentCategory === 'ORDER';
    const payment = {
      id: 'advance', type: isOrder ? 'COLLECTION' : 'PAYMENT', status: 'PAID', payment_mode: 'ADVANCE', party_id: 'party',
      currency_code: currency, amount, converted_amount: currency === 'USD' ? 1500 * amount : null,
      date: new Date('2026-09-18T00:00:00Z'), exchange_rate: 1500, rate_type: 'OFFICIAL',
      source_document_id: sourceDocumentId || null,
    };
    const document = {
      id: isOrder ? 'order' : 'invoice', number: 20, currency_code: 'USD', total: 100, paid_amount: 100,
      exchange_rate: 1400, converted_paid_amount: 140000,
      document_types: { category: documentCategory, direction: isOrder ? 1 : -1 },
      commercial_operation_id: isOrder ? 'sales-operation' : null,
    };
    const links = includeDocument ? [{ document_id: document.id, document, amount_applied: 150000 }] : [];
    const bankMovement = { id: 'movement', amount: -amount, currency_code: currency };
    const entry = { id: 'entry', current_account_id: 'account', amount, currency_code: currency, balance_before: 0, balance_after: -amount * 1500 };
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      payments: { findUnique: jest.fn().mockResolvedValue(payment), update: jest.fn() },
      payment_documents: { findMany: jest.fn().mockResolvedValue(links), update: jest.fn() },
      documents: { findMany: jest.fn().mockResolvedValue([document]), groupBy: jest.fn().mockResolvedValue([]), update: jest.fn() },
      cash_box_movements: { findMany: jest.fn().mockResolvedValue([]), create: jest.fn() },
      bank_account_movements: { findMany: jest.fn().mockResolvedValue([bankMovement]), update: jest.fn(), create: jest.fn() },
      credit_card_transactions: { findFirst: jest.fn().mockResolvedValue(null) },
      withholdings: { updateMany: jest.fn() },
      commercial_operations: { findMany: jest.fn().mockResolvedValue(isOrder
        ? [{ id: 'sales-operation', root_document_id: document.id, currency_code: 'USD' }]
        : []) },
      current_accounts: { update: jest.fn(), findUnique: jest.fn().mockResolvedValue({ balance: -amount * 1600 }) },
      current_account_entries: {
        updateMany: jest.fn(), update: jest.fn(),
        findMany: jest.fn(({ where }) => Promise.resolve(where.reference_type?.not ? [entry] : [])),
      },
    };
    const client = { ...tx, $transaction: jest.fn(callback => callback(tx)) };
    const commercialFlow = { refresh: jest.fn().mockResolvedValue(undefined) };
    const service = new PaymentsService(
      { getClientForCurrentContext: () => client } as any,
      { getBaseCurrency: jest.fn().mockResolvedValue({ code: 'ARS' }) } as any,
      {} as any, commercialFlow as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    );
    jest.spyOn(service, 'findOne').mockResolvedValue(payment as any);
    return { service, tx, commercialFlow };
  }

  it('guarda una cotización en un anticipo en pesos sin documentos', async () => {
    const { service, tx } = setup();
    await service.updateFinalizedFinancialDetails('advance', { rate_only: true, exchange_rate: 1600 }, 'user');

    const updated = tx.payments.update.mock.calls[0][0].data;
    expect(updated).toMatchObject({ exchange_rate: 1600, converted_amount: null });
    expect(updated).not.toHaveProperty('amount');
    expect(tx.documents.update).not.toHaveBeenCalled();
    expect(tx.bank_account_movements.create).not.toHaveBeenCalled();
  });

  it('actualiza la valuación del anticipo en dólares sobre sus movimientos existentes', async () => {
    const { service, tx } = setup({ currency: 'USD', amount: 100 });
    await service.updateFinalizedFinancialDetails('advance', { rate_only: true, exchange_rate: 1600 }, 'user');

    expect(tx.bank_account_movements.update).toHaveBeenCalledWith({ where: { id: 'movement' }, data: expect.objectContaining({ converted_amount: -160000 }) });
    expect(tx.current_accounts.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ balance: { increment: -10000 } }) }));
    expect(tx.bank_account_movements.create).not.toHaveBeenCalled();
    expect(tx.cash_box_movements.create).not.toHaveBeenCalled();
  });

  it.each(['INVOICE', 'OPENING_BALANCE'])('recalcula un documento %s en dólares con el mismo anticipo en pesos', async (documentCategory) => {
    const { service, tx } = setup({ includeDocument: true, documentCategory });
    await service.updateFinalizedFinancialDetails('advance', { rate_only: true, exchange_rate: 1600 }, 'user');

    expect(tx.documents.update).toHaveBeenCalledWith({
      where: { id: 'invoice' },
      data: expect.objectContaining({ paid_amount: 93.75, converted_paid_amount: 131250 }),
    });
    expect(tx.payment_documents.update).not.toHaveBeenCalled();
  });

  it('protege la cotización de un crédito cuyo origen es un saldo inicial', async () => {
    const { service, tx } = setup({ sourceDocumentId: 'opening-credit' });

    await expect(service.updateFinalizedFinancialDetails('advance', { rate_only: true, exchange_rate: 1600 }, 'user'))
      .rejects.toThrow('con fondos registrados');
    expect(tx.payments.update).not.toHaveBeenCalled();
  });

  it('actualiza una OV en dólares y refresca su operación comercial', async () => {
    const { service, tx, commercialFlow } = setup({ includeDocument: true, documentCategory: 'ORDER' });
    await service.updateFinalizedFinancialDetails('advance', { rate_only: true, exchange_rate: 1600 }, 'user');

    expect(tx.documents.update).toHaveBeenCalledWith({
      where: { id: 'order' },
      data: expect.objectContaining({ paid_amount: 93.75, converted_paid_amount: 131250 }),
    });
    expect(commercialFlow.refresh).toHaveBeenCalledWith('sales-operation');
  });

  it('controla el saldo de la operación de la OV con las notas de crédito del circuito', async () => {
    const { service, tx, commercialFlow } = setup({ includeDocument: true, documentCategory: 'ORDER' });
    tx.documents.findMany.mockResolvedValue([{
      id: 'order', number: 20, total: 100, currency_code: 'USD', paid_amount: 75, exchange_rate: 1400,
      converted_paid_amount: 105000, commercial_operation_id: 'sales-operation',
      document_types: { category: 'ORDER', direction: 1 },
    }]);
    tx.payment_documents.findMany.mockResolvedValueOnce([{
      document_id: 'order', amount_applied: 112500, document: { currency_code: 'USD' },
    }]);
    tx.documents.groupBy.mockResolvedValueOnce([{ commercial_operation_id: 'sales-operation', _sum: { total: 20 } }]);
    commercialFlow.refresh.mockResolvedValueOnce({ paid_total: 90, ordered_total: 100 });

    await expect(service.updateFinalizedFinancialDetails('advance', { rate_only: true, exchange_rate: 1250 }, 'user'))
      .rejects.toThrow('saldo pendiente de la operación comercial');
    expect(commercialFlow.refresh).toHaveBeenCalledWith('sales-operation', expect.any(Object));
  });

  it('rechaza una cotización que excede lo que puede aplicarse a la factura', async () => {
    const { service, tx } = setup({ includeDocument: true });
    await expect(service.updateFinalizedFinancialDetails('advance', { rate_only: true, exchange_rate: 1400 }, 'user'))
      .rejects.toThrow('supere su total pendiente');
    expect(tx.documents.update).not.toHaveBeenCalled();
  });
});
