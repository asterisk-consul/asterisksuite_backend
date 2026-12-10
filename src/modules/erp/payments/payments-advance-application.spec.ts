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
const dec = (n: number) => ({ toNumber: () => n, valueOf: () => n });
describe('aplicación de anticipos sin volver a mover dinero', () => {
  function setup() {
    const payment = { id: 'p', number: 1, status: 'PAID', payment_mode: 'ADVANCE', type: 'PAYMENT', party_id: 'party', party_type: 'SUPPLIER', amount: dec(150000), currency_code: 'ARS', exchange_rate: dec(1500), date: new Date('2026-09-01T00:00:00Z') };
    const documents: any[] = [{ id: 'd', number: 1, status: 2, party_id: 'party', total: dec(100), paid_amount: dec(0), currency_code: 'USD', exchange_rate: dec(1400), converted_paid_amount: dec(0), document_types: { category: 'INVOICE', direction: -1, affects_payment: true } }];
    const tx: any = { $queryRaw: jest.fn().mockResolvedValue([]), payments: { findUnique: jest.fn().mockResolvedValue(payment) },
      documents: { findMany: jest.fn().mockResolvedValue(documents), groupBy: jest.fn().mockResolvedValue([]), update: jest.fn() },
      current_account_entries: { groupBy: jest.fn().mockResolvedValue([]) },
      payment_documents: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount_applied: dec(0) } }), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(), update: jest.fn() },
      payment_advance_followups: { findUnique: jest.fn().mockResolvedValue(null), updateMany: jest.fn() }, user_notifications: { deleteMany: jest.fn() },
      bank_accounts: { update: jest.fn() }, bank_account_movements: { create: jest.fn() }, cash_box_movements: { create: jest.fn() } };
    tx.$transaction = jest.fn(fn => fn(tx));
    const currentAccounts = { addEntry: jest.fn() };
    const commercialFlow = { refresh: jest.fn(async () => documents[0].commercial_operation) };
    const service = new PaymentsService({ getClientForCurrentContext: () => tx } as any, {} as any, currentAccounts as any, commercialFlow as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const sync = jest.spyOn(service as any, 'syncAdvanceCurrentAccountEntry').mockResolvedValue(undefined);
    return { service, tx, documents, payment, sync, currentAccounts };
  }
  it('aplica ARS a USD con la cotización del pago, conserva su fecha y retira el aviso al completar', async () => {
    const { service, tx, sync, currentAccounts } = setup();
    await service.applyAdvance('p', { document_id: 'd', amount: 150000 }, 'user');
    expect(tx.documents.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ paid_amount: { increment: 100 }, converted_paid_amount: { increment: 140000 } }) }));
    expect(tx.payment_documents.create).toHaveBeenCalledWith({ data: { payment_id: 'p', document_id: 'd', amount_applied: 150000, created_by: 'user' } });
    expect(currentAccounts.addEntry).toHaveBeenCalledWith(expect.objectContaining({ amount: 150000, date: '2026-09-01', reference_type: 'payment_advance_application' }), 'user', tx);
    expect(sync.mock.calls.map(c => c[3])).toEqual([150000, 0]);
    expect(tx.user_notifications.deleteMany).toHaveBeenCalledWith({ where: { type: 'ADVANCE_REMINDER', target_id: 'p' } });
    expect(tx.bank_accounts.update).not.toHaveBeenCalled(); expect(tx.bank_account_movements.create).not.toHaveBeenCalled(); expect(tx.cash_box_movements.create).not.toHaveBeenCalled();
  });
  it('restaura un vínculo eliminado con el nuevo importe, sin sumar la aplicación anterior', async () => {
    const { service, tx, sync } = setup();
    tx.payment_documents.findUnique.mockResolvedValue({ id: 'old-link', amount_applied: dec(60000), deleted_at: new Date() });
    await service.applyAdvance('p', { document_id: 'd', amount: 75000 }, 'user');
    expect(tx.payment_documents.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ amount_applied: 75000, deleted_at: null, deleted_by: null }) }));
    expect(sync.mock.calls.map(c => c[3])).toEqual([150000,75000]);
  });
  it('no sugiere un centavo de USD que al convertir exceda el pendiente en pesos', () => {
    const { service } = setup();
    const preview = service.previewAdvanceForDocument({ currency_code: 'USD', exchange_rate: 1500 }, { currency_code: 'ARS' },100);
    expect(preview.max_payment_amount).toBe(0.06);
    expect(preview.max_payment_amount * preview.factor!).toBeLessThanOrEqual(100);
  });
  it.each([
    ['INVOICE', 'INVOICE', true],
    ['INVOICE', 'ORDER', false],
    ['ORDER', 'ORDER', true],
    ['ORDER', 'INVOICE', false],
    ['BOTH', 'ORDER', true],
    ['BOTH', 'INVOICE', false],
  ])('con base %s aplica a %s solo si el circuito lo permite', async (basis, category, eligible) => {
    const { service, tx, documents, payment } = setup();
    payment.type = 'COLLECTION';
    payment.party_type = 'CUSTOMER';
    documents[0].document_types = { category, direction: 1, affects_payment: false };
    documents[0].commercial_operation = { id: 'sale', payment_document_basis: basis, ordered_total: 100, paid_total: 0 };

    const result = service.applyAdvance('p', { document_id: 'd', amount: 150000 }, 'user');
    if (eligible) {
      await result;
      expect(tx.payment_documents.create).toHaveBeenCalledTimes(1);
    } else {
      await expect(result).rejects.toThrow('base de pagos configurada');
      expect(tx.payment_documents.create).not.toHaveBeenCalled();
    }
  });
  it.each(['cancelled','other-party','missing-rate','reserved','oversubscribed'])('rechaza %s antes de cambiar saldos o vínculos', async problem => {
    const { service, tx, documents, payment, sync } = setup();
    if (problem === 'cancelled') documents[0].status = 3;
    if (problem === 'other-party') documents[0].party_id = 'other';
    if (problem === 'missing-rate') { (payment as any).exchange_rate = null; documents[0].exchange_rate = null; }
    if (problem === 'reserved') tx.payment_advance_followups.findUnique.mockResolvedValue({ intent: 'REVIEW' });
    if (problem === 'oversubscribed') tx.payment_documents.aggregate.mockResolvedValue({ _sum: { amount_applied: dec(100000) } });
    await expect(service.applyAdvance('p', { document_id: 'd', amount: 150000 }, 'user')).rejects.toThrow();
    expect(tx.documents.update).not.toHaveBeenCalled(); expect(tx.payment_documents.create).not.toHaveBeenCalled(); expect(sync).not.toHaveBeenCalled();
  });
});
