import { ChecksService } from './checks.service';

jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class PrismaService {} }));

describe('eliminación de cheques asociados', () => {
  const setup = (status = 'PENDING', activePayment = false) => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      checks: {
        findFirst: jest.fn().mockResolvedValue({ status, payment_id: 'payment-1', payment_allocations: [{ payment_id: 'payment-1' }] }),
        update: jest.fn().mockResolvedValue({ id: 'check-1' }),
      },
      payments: { findFirst: jest.fn().mockResolvedValue(activePayment ? { id: 'payment-1' } : null) },
      payment_checks: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const client = { $transaction: (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx) };
    const service = new ChecksService({ getClientForCurrentContext: () => client } as any, {} as any, {} as any);
    return { service, tx };
  };

  it('libera las asociaciones al eliminar un cheque sin pagos vigentes', async () => {
    const { service, tx } = setup();
    await service.remove('check-1', 'user-1');
    expect(tx.payment_checks.deleteMany).toHaveBeenCalledWith({ where: { check_id: 'check-1' } });
    expect(tx.checks.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ payment_id: null, deleted_by: 'user-1' }),
    }));
  });

  it.each([['PENDING', true], ['CLEARED', false]])('rechaza eliminar un cheque %s con pago vigente %s', async (status, active) => {
    const { service, tx } = setup(status, active);
    await expect(service.remove('check-1', 'user-1')).rejects.toThrow();
    expect(tx.payment_checks.deleteMany).not.toHaveBeenCalled();
    expect(tx.checks.update).not.toHaveBeenCalled();
  });
});
