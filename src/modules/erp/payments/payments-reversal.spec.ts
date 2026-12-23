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

const ars = { currency_code: 'ARS', exchange_rate: null };

function setup(status = 'PAID') {
  const payment = { id: '214', status, type: 'PAYMENT', party_id: 'party', payment_method: 'CASH',
    credit_card_transactions: [], tenders: [], ...ars };
  const docs = new Map([
    ['111', { ...ars, paid_amount: 151200, converted_paid_amount: null as number | null }],
    ['112', { ...ars, paid_amount: 192000, converted_paid_amount: 192000 as number | null }],
  ]);
  const links = [
    { document_id: '111', payment_id: '214', amount_applied: 151200, payment },
    { document_id: '112', payment_id: '214', amount_applied: 47200, payment },
    { document_id: '112', payment_id: '164', amount_applied: 144800, payment: { ...payment, id: '164', status: 'PAID' } },
  ];
  const tx: any = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    payments: {
      findFirst: jest.fn(async () => ({ ...payment, documents: links.slice(0, 2), withholdings: [] })),
      update: jest.fn(async ({ data }) => Object.assign(payment, data)),
    },
    payment_documents: {
      findMany: jest.fn(async ({ where, select }) => {
        if (select.document) return [];
        if (where.payment_id) return links.filter(l => l.payment_id === where.payment_id);
        return links.filter(l => l.document_id === where.document_id && where.payment.status.in.includes(l.payment.status));
      }),
    },
    documents: {
      findFirst: jest.fn(async ({ where }) => docs.get(where.id)),
      findUnique: jest.fn(async () => ({ document_types: { category: 'INVOICE' } })),
      update: jest.fn(async ({ where, data }) => Object.assign(docs.get(where.id)!, data)),
    },
    withholdings: { updateMany: jest.fn() },
    withholding_allocations: { findMany: jest.fn().mockResolvedValue([]) },
    treasury_obligations: { updateMany: jest.fn() },
    checks: { updateMany: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    payment_checks: { findMany: jest.fn().mockResolvedValue([]) },
    current_account_entries: { findMany: jest.fn().mockResolvedValue([]) },
    hr_account_entries: { findMany: jest.fn().mockResolvedValue([]) },
    cash_box_movements: { findMany: jest.fn().mockResolvedValue([]) },
    bank_operations: { findMany: jest.fn().mockResolvedValue([]) },
    bank_account_movements: { findMany: jest.fn().mockResolvedValue([]) },
  };
  // Fuera de la transacción no hay delegados disponibles para escribir.
  const root = { $transaction: jest.fn(fn => fn(tx)), documents: tx.documents };
  const service = new PaymentsService(
    { getClientForCurrentContext: () => root } as any,
    {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
  );
  jest.spyOn(service as any, 'getCompanyId').mockReturnValue(undefined);
  return { tx, docs, service, payment, links };
}

describe('reconstrucción de importes al revertir pagos', () => {
  it('muestra solo diferencias corregibles en la vista previa', async () => {
    const { service, tx } = setup();
    tx.documents.findMany = jest.fn().mockResolvedValue([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
    jest.spyOn(service as any, 'inspectHistoricalPayment')
      .mockResolvedValueOnce({ id: 'a', difference: 0, eligible: false })
      .mockResolvedValueOnce({ id: 'b', difference: 47200, eligible: true })
      .mockResolvedValueOnce({ id: 'c', difference: 100, eligible: false });
    await expect(service.previewHistoricalPayments()).resolves.toMatchObject({
      items: [{ id: 'b', difference: 47200, eligible: true }], manualReview: 1, nextCursor: null,
    });
  });

  it('regulariza solo diferencias justificadas y registra auditoría', async () => {
    const { service, tx } = setup();
    tx.documents.findFirst.mockResolvedValue({
      id: '111', number: 111, status: 2, total: 151200, currency_code: 'ARS', party_id: 'party',
      document_types: { code: 'FA-C', category: 'INVOICE' }, business_parties: { name: 'Oscar' }
    });
    tx.payment_documents.findMany.mockImplementation(async ({ where }) => where.payment.status.in.includes('CANCELLED')
      ? [{ amount_applied: 151200, payment: { number: 214, currency_code: 'ARS', party_id: 'party' } }]
      : []);
    const rebuild = jest.spyOn(service as any, 'rebuildDocumentPaidAmount')
      .mockImplementation(async (_tx, _id, _user, preview) => preview ? { actual: 151200, calculated: 0 } : undefined);
    tx.audit_logs = { create: jest.fn() };
    const id = 'd44b6ae8-48c0-429f-bf05-dad46720a599';
    await expect(service.repairHistoricalPayments([id], 'user')).resolves.toEqual({ corrected: 1 });
    expect(tx.audit_logs.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ record_id: id, changed_by: 'user', new_data: expect.objectContaining({ paid_amount: 0 }) })
    }));
    rebuild.mockImplementation(async () => ({ actual: 0, calculated: 0 }));
    await expect(service.repairHistoricalPayments([id], 'user')).resolves.toEqual({ corrected: 0 });
    expect(tx.audit_logs.create).toHaveBeenCalledTimes(1);
    rebuild.mockImplementation(async () => ({ actual: 200000, calculated: 0 }));
    await expect(service.repairHistoricalPayments([id], 'user')).rejects.toThrow('revisión manual');
  });

  it.each(['reverse', 'reject'] as const)('%s excluye el #214 una sola vez y conserva el #164', async action => {
    const { service, docs, tx, payment } = setup(action === 'reject' ? 'CONFIRMED' : 'PAID');
    // Una confirmación duplicada dejó saldos superiores al total.
    docs.get('111')!.paid_amount += 151200;
    docs.get('112')!.paid_amount += 47200;
    await service[action]('214', 'user');
    expect(payment.status).toBe(action === 'reject' ? 'REVERSED' : 'CANCELLED');
    expect(docs.get('111')).toMatchObject({ paid_amount: 0, converted_paid_amount: null });
    expect(docs.get('112')).toMatchObject({ paid_amount: 144800, converted_paid_amount: 144800 });
    expect(tx.payment_documents.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { document_id: '112', deleted_at: null, payment: { deleted_at: null, status: { in: ['CONFIRMED', 'PAID'] } } },
    }));
    await expect(service[action]('214', 'user')).rejects.toThrow();
    expect(tx.documents.update).toHaveBeenCalledTimes(2);
    expect(tx.cash_box_movements.findMany).toHaveBeenCalledTimes(1);
  });

  it('recalcula también al volver a borrador sin restar otra vez el pago', async () => {
    const { service, docs } = setup('CANCELLED');
    jest.spyOn(service, 'findOne').mockResolvedValue({} as any);
    await service.reopenAsDraft('214', 'user');
    expect(docs.get('111')!.paid_amount).toBe(0);
    expect(docs.get('112')!.paid_amount).toBe(144800);
  });

  it('no permite marcar pagado después de anular ni volver a anular un rechazo', async () => {
    const { service, tx } = setup('CONFIRMED');
    await service.reject('214', 'user');
    await expect(service.markAsPaid('214', 'user')).rejects.toThrow('confirmados');
    await expect(service.reverse('214', 'user')).rejects.toThrow('confirmados o pagados');
    expect(tx.payments.update).toHaveBeenCalledTimes(1);
  });

  it('retira una sola vez el efecto de cuenta corriente y conserva los otros movimientos', async () => {
    const { service, tx } = setup();
    const account = { id: 'cc', balance: -500 };
    tx.current_accounts = {
      findUnique: jest.fn(async () => account),
      update: jest.fn(async ({ data }) => Object.assign(account, data)),
    };
    tx.current_account_entries.findMany.mockResolvedValueOnce([
      { id: 'mov', current_account_id: 'cc', balance_before: 197900, balance_after: -500 },
    ]).mockResolvedValueOnce([
      { id: 'prev', date: new Date(), balance_before: 0, balance_after: 197900 },
    ]);
    tx.current_account_entries.updateMany = jest.fn();
    await service.reverse('214', 'user');
    expect(account.balance).toBe(197900);
    expect(tx.current_account_entries.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ['mov'] } },
    }));
    expect(tx.current_account_entries.updateMany).toHaveBeenCalledTimes(1);
  });

  it('quitar una aplicación de anticipo deja vigentes las demás y restituye el disponible', async () => {
    const { service, tx, links, payment, docs } = setup();
    Object.assign(payment, { payment_mode: 'ADVANCE', amount: { toNumber: () => 198400 } });
    tx.payments.findUnique = jest.fn().mockResolvedValue(payment);
    tx.payment_documents.findFirst = jest.fn().mockResolvedValue({ id: 'link' });
    tx.payment_documents.count = jest.fn().mockResolvedValue(2);
    tx.payment_documents.delete = jest.fn(async () => links.splice(1, 1));
    tx.payment_documents.aggregate = jest.fn().mockResolvedValue({ _sum: { amount_applied: { toNumber: () => 151200 } } });
    tx.current_account_entries.count = jest.fn().mockResolvedValue(0);
    const sync = jest.spyOn(service as any, 'syncAdvanceCurrentAccountEntry').mockResolvedValue(undefined);
    await service.removeAdvanceApplication('214', '112', 'user');
    expect(docs.get('112')!.paid_amount).toBe(144800);
    expect(sync).toHaveBeenCalledWith(tx, payment, 'user', 47200);
    expect(tx.cash_box_movements.findMany).not.toHaveBeenCalled();
  });

  it('conserva retenciones directas y excluye las ya cubiertas por el bruto de un pago', async () => {
    const { service, tx, docs } = setup();
    tx.withholding_allocations.findMany.mockImplementation(async ({ where }) => {
      if (where.document_id !== '112') return [];
      expect(where.withholding).toMatchObject({
        deleted_at: null, status: { in: ['APPLIED', 'CERTIFIED'] },
        OR: [{ payment_id: null }, { payment: { documents: { none: { deleted_at: null } } } }],
      });
      return [{ allocated_amount: 10, withholding: { currency_code: 'USD', exchange_rate: 1500 } }];
    });
    await service.reverse('214', 'user');
    expect(docs.get('112')!.paid_amount).toBe(159800);
  });

  it('usa la cotización de cada cobro y la del comprobante para el convertido', async () => {
    const { service, tx, docs, payment, links } = setup();
    payment.type = 'COLLECTION';
    Object.assign(links[2].payment, { exchange_rate: 1448 });
    Object.assign(docs.get('112')!, { currency_code: 'USD', exchange_rate: 1400 });
    await service.reverse('214', 'user');
    expect(tx.documents.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: '112' }, data: expect.objectContaining({ paid_amount: 100, converted_paid_amount: 140000 }),
    }));
  });

  it('rechaza una conversión sin cotización en vez de sumar pesos como dólares', async () => {
    const { service, docs } = setup();
    docs.get('112')!.currency_code = 'USD';
    await expect(service.reverse('214', 'user')).rejects.toThrow('cotización');
  });

  it('recalcula un comprobante alcanzado solo por una retención imputada posteriormente', async () => {
    const { service, tx, docs, links } = setup();
    links.splice(0, 2);
    tx.withholding_allocations.findMany.mockResolvedValueOnce([{ document_id: '112' }]);
    await service.reverse('214', 'user');
    expect(docs.get('112')!.paid_amount).toBe(144800);
    expect(tx.documents.update).toHaveBeenCalledTimes(1);
  });
});
