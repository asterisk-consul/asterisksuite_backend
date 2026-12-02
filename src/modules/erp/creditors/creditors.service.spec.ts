jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('../payments/payments.service', () => ({ PaymentsService: class {} }));
import { CreditorsService } from './creditors.service';

describe('Ajustes de intereses persistidos', () => {
  function fixture() {
    const loan = { id: 'loan', status: 'ACTIVE', origin: 'EXISTING_DEBT', capital_amount: 100, start_date: '2026-01-01',
      installments: [{ id: 'i1', number: 1, capital_amount: 100, interest_amount: 20 }],
      payment_links: [{ purpose: 'REPAYMENT', payment_id: 'p1', allocations: [{ installment_id: 'i1', capital: 40, interest: 15 }], payment: { status: 'CONFIRMED' } }] };
    const tx: any = { $queryRaw: jest.fn().mockResolvedValue([]),
      creditor_loans: { findUnique: jest.fn().mockResolvedValue(loan) },
      creditor_installments: { update: jest.fn().mockResolvedValue({}), create: jest.fn().mockResolvedValue({}) },
      creditor_interest_events: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), create: jest.fn().mockResolvedValue({}) },
    };
    tx.$transaction = (task: any) => task(tx);
    const service = new CreditorsService({ getClientForCurrentContext: () => tx } as any, {} as any);
    const dto = { request_key: 'request', effective_date: '2026-02-01', description: 'Interés acordado luego', mode: 'FIXED', value: 12, months: 1, installment_ids: ['i1'] };
    return { loan, tx, service, dto };
  }
  it('la vista previa no cambia cuotas ni crea deuda y muestra el saldo posterior', async () => {
    const { service, tx, dto } = fixture();
    const preview = await service.interest('loan', dto, 'user', true);
    expect(preview).toMatchObject({ before: 65, amount: 12, after: 77 });
    expect(tx.creditor_installments.update).not.toHaveBeenCalled();
    expect(tx.creditor_interest_events.create).not.toHaveBeenCalled();
  });
  it('la tasa sobre saldo toma solamente capital pendiente y no intereses', async () => {
    const { service, dto } = fixture();
    const preview = await service.interest('loan', { ...dto, mode: 'OUTSTANDING_CAPITAL', value: 10, months: 2 }, 'user', true);
    expect(preview).toMatchObject({ amount: 12, before: 65, after: 77 });
  });
  it('no permite reducir intereses que ya fueron pagados', async () => {
    const { service, dto, tx } = fixture();
    await expect(service.interest('loan', { ...dto, value: -6 }, 'user', true)).rejects.toThrow('supera los intereses pendientes');
    expect(tx.creditor_installments.update).not.toHaveBeenCalled();
  });
  it('un ajuste confirmado mantiene el capital y guarda motivo y distribución', async () => {
    const { service, dto, tx } = fixture();
    await service.interest('loan', { ...dto, expected_before: 65, expected_amount: 12 }, 'user');
    expect(tx.creditor_installments.update).toHaveBeenCalledWith({ where: { id: 'i1' }, data: { interest_amount: 32 } });
    expect(tx.creditor_interest_events.create.mock.calls[0][0].data).toMatchObject({ amount: 12, description: dto.description, created_by: 'user', calculation: { capitalized: false } });
  });
  it('rechaza una confirmación si la deuda cambió después de la vista previa', async () => {
    const { service, dto, tx } = fixture();
    await expect(service.interest('loan', { ...dto, expected_before: 70, expected_amount: 12 }, 'user')).rejects.toThrow('cambió');
    expect(tx.creditor_installments.update).not.toHaveBeenCalled();
  });
  it('permite registrar un nuevo vencimiento de intereses después de devolver todo el capital', async () => {
    const { service, dto, tx, loan } = fixture();
    loan.payment_links[0].allocations = [{ installment_id: 'i1', capital: 100, interest: 20 }];
    await service.interest('loan', { ...dto, installment_ids: [], new_due_date: '2026-03-01', expected_before: 0, expected_amount: 12 }, 'user');
    expect(tx.creditor_installments.create.mock.calls[0][0].data).toMatchObject({ capital_amount: 0, interest_amount: 12, number: 2 });
    expect(tx.creditor_installments.update).not.toHaveBeenCalled();
  });
  it('reintentar el mismo ajuste no vuelve a aplicarlo', async () => {
    const { service, dto, tx } = fixture();
    tx.creditor_interest_events.findUnique.mockResolvedValue({ loan_id: 'loan' });
    await service.interest('loan', dto, 'user');
    expect(tx.creditor_installments.update).not.toHaveBeenCalled();
    expect(tx.creditor_interest_events.create).not.toHaveBeenCalled();
  });
});
