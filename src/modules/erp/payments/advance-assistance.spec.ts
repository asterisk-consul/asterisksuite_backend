import { AdvanceAssistanceService } from './advance-assistance.service';
import { isAdvanceReserved, advanceToday } from './advance-eligibility';
import { BadRequestException } from '@nestjs/common';

jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('@/generated/prisma/client', () => ({ Prisma: { sql: jest.fn(), join: jest.fn() } }));
jest.mock('./payments.service', () => ({ PaymentsService: class {} }));
jest.mock('../documents-sales/documents_sales.services', () => ({ DocumentsSalesService: class {} }));
jest.mock('../documents-purchases/documents_purchases.service', () => ({ DocumentsPurchasesService: class {} }));

describe('asociación asistida de anticipos', () => {
  const setup = (direction = -1) => {
    const tx: any = { $queryRaw: jest.fn().mockResolvedValue([]),
      payment_advance_followups: { upsert: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
      user_notifications: { deleteMany: jest.fn() },
      payment_documents: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount_applied: 0 } }) },
      payments: { findFirst: jest.fn().mockResolvedValue({ payment_mode: 'ADVANCE', status: 'PAID', amount: 100 }) } };
    const client: any = { payments: { findFirst: jest.fn().mockResolvedValue({ payment_mode: 'ADVANCE' }) },
      documents: { findFirst: jest.fn().mockResolvedValue({ status: 0, document_types: { category: 'INVOICE', direction } }) },
      $transaction: jest.fn(fn => fn(tx)) };
    const payments: any = { confirm: jest.fn(async (_id, _user, hooks) => { await hooks?.before?.(tx); await hooks?.after?.(tx) }),
      applyAdvance: jest.fn(), findOne: jest.fn(), previewAdvanceForDocument: jest.fn() };
    const sales: any = { confirm: jest.fn(async (_id, _user, _assignee, _empty, _prices, hooks) => { await hooks.before(tx); await hooks.after(tx) }) };
    const purchases: any = { confirm: jest.fn(async (_id, _user, _shared, hooks) => { await hooks.before(tx); await hooks.after(tx) }) };
    return { service: new AdvanceAssistanceService({ getClientForCurrentContext: () => client } as any, payments, sales, purchases), client, tx, payments, sales, purchases };
  };
  it('confirma y aplica varios documentos en la misma transacción del pago', async () => {
    const { service, tx, payments } = setup();
    const applications = [{ document_id: 'doc-1', amount: 40 }, { document_id: 'doc-2', amount: 60 }];
    await service.confirmPayment('payment', { applications }, 'user');
    expect(payments.applyAdvance).toHaveBeenCalledWith('payment', { applications }, 'user', tx);
  });
  it.each([-1, 1])('confirma una factura de dirección %s bloqueando todos los anticipos antes de aplicarlos', async direction => {
    const { service, tx, payments } = setup(direction);
    await service.documentAction('invoice', [{ payment_id: 'b', amount: 60 }, { payment_id: 'a', amount: 40 }], 'user', true);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
    expect(payments.applyAdvance.mock.calls.map(c => c[0])).toEqual(['a', 'b']);
    expect(payments.applyAdvance.mock.calls.every(c => c[3] === tx)).toBe(true);
  });
  it('propaga el rechazo de una aplicación para abortar la confirmación', async () => {
    const { service, payments } = setup();
    payments.applyAdvance.mockRejectedValue(new BadRequestException('Saldo insuficiente'));
    await expect(service.documentAction('invoice', [{ payment_id: 'a', amount: 100 }], 'user', true)).rejects.toThrow('Saldo insuficiente');
  });
  it('rechaza anticipos repetidos aunque el UUID cambie de mayúsculas', async () => {
    const { service, tx, payments } = setup();
    await expect(service.documentAction('invoice', [{ payment_id: 'ABC', amount: 10 }, { payment_id: 'abc', amount: 10 }], 'user', true)).rejects.toThrow('sin repetir');
    expect(tx.$queryRaw).not.toHaveBeenCalled(); expect(payments.applyAdvance).not.toHaveBeenCalled();
  });
  it('no permite reservar y aplicar en la misma confirmación', async () => {
    const { service, payments } = setup();
    await expect(service.confirmPayment('p', { applications: [{ document_id: 'd', amount: 1 }], followup: { intent: 'REVIEW', note: 'Auditar' } }, 'u')).rejects.toThrow('no ambas');
    expect(payments.confirm).not.toHaveBeenCalled();
  });
  it('exige motivo y fecha futura para una reserva; conservarla no mueve dinero', async () => {
    const { service, tx, payments } = setup();
    await expect(service.followup('p', { intent: 'RESERVED', note: 'Compra futura', review_date: '2020-01-01' }, 'u', tx)).rejects.toThrow('posterior a hoy');
    await expect(service.followup('p', { intent: 'REVIEW' }, 'u', tx)).rejects.toThrow('motivo');
    await service.followup('p', { intent: 'REVIEW', note: 'Auditoría histórica' }, 'u', tx);
    expect(tx.payment_advance_followups.upsert).toHaveBeenCalled();
    expect(payments.applyAdvance).not.toHaveBeenCalled(); expect(payments.confirm).not.toHaveBeenCalled();
    expect(tx.user_notifications.deleteMany).toHaveBeenCalledWith({ where: { type: 'ADVANCE_REMINDER', target_id: 'p' } });
  });
  it('vuelve a ofrecer las reservas al llegar la fecha, usando el día argentino', () => {
    expect(advanceToday(new Date('2026-12-09T01:00:00Z'))).toBe('2026-12-08');
    expect(isAdvanceReserved({ intent: 'RESERVED', review_date: '2026-12-09' }, '2026-12-08')).toBe(true);
    expect(isAdvanceReserved({ intent: 'RESERVED', review_date: '2026-12-09' }, '2026-12-09')).toBe(false);
    expect(isAdvanceReserved({ intent: 'REVIEW' }, '2026-12-09')).toBe(true);
  });
});
