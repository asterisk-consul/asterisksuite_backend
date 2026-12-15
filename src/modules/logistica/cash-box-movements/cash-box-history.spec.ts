import { CashBoxMovementsService } from './cash-box-movements.service';

jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class PrismaService {} }));

describe('Histórico de caja', () => {
  it('ordena por fecha de impacto y desempata por fecha de carga e id', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const db = { getClientForCurrentContext: () => ({ cash_box_movements: { findMany } }) };
    const service = new CashBoxMovementsService(db as any);

    await service.findAll({ cash_box_id: 'caja' });

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { cash_box_id: 'caja', deleted_at: null },
      orderBy: [{ date: 'desc' }, { created_at: 'desc' }, { id: 'desc' }],
    }));
  });
});
