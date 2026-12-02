import { BadRequestException } from '@nestjs/common';
jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class PrismaService {} }));
import { FinancialInvestmentsService } from './financial-investments.service';

const investment = (overrides: Record<string, unknown> = {}) => ({
  id: 'investment-1',
  type: 'FIXED_TERM',
  status: 'ACTIVE',
  name: 'Plazo de prueba',
  currency_code: 'ARS',
  source_bank_account_id: 'bank-1',
  destination_bank_account_id: 'bank-1',
  capital_amount: 1000,
  start_date: new Date('2026-11-01T00:00:00.000Z'),
  maturity_date: new Date('2026-12-01T00:00:00.000Z'),
  annual_nominal_rate: 0,
  day_count_basis: 365,
  expected_final_amount: 1000,
  units: 10,
  valuations: [],
  transactions: [{ type: 'SUBSCRIPTION', bank_account_movement_id: 'movement-1' }],
  source_bank_account: { id: 'bank-1', bank_name: 'Banco de prueba', name: 'Cuenta ARS' },
  ...overrides,
});

describe('FinancialInvestmentsService', () => {
  const makeService = (record = investment(), transactions = [{ type: 'SUBSCRIPTION', bank_account_movement_id: 'movement-1' }]) => {
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: record.id }]),
      financial_investments: {
        findFirst: jest.fn().mockResolvedValue(record),
        update: jest.fn().mockResolvedValue(undefined),
      },
      financial_investment_transactions: {
        findMany: jest.fn().mockResolvedValue(transactions),
        create: jest.fn().mockResolvedValue({ id: 'transaction-reversal' }),
      },
      bank_account_movements: { findFirst: jest.fn().mockResolvedValue({ id: 'movement-1', amount: -1000 }) },
      bank_accounts: { findFirst: jest.fn().mockResolvedValue({ id: 'bank-1', currency_code: 'ARS', active: true }) },
    };
    const prisma: any = {
      ...tx,
      $transaction: jest.fn((callback: (client: any) => unknown) => callback(tx)),
    };
    const bankMovements: any = {
      openOperation: jest.fn().mockResolvedValue({ id: 'operation-reversal' }),
      addMovement: jest.fn().mockResolvedValue({ id: 'movement-reversal' }),
      closeOperation: jest.fn().mockResolvedValue(undefined),
    };
    const service = new FinancialInvestmentsService({ getClientForCurrentContext: () => prisma } as any, bankMovements);
    jest.spyOn(service, 'findOne').mockResolvedValue(record as any);
    return { service, prisma, tx, bankMovements };
  };

  it('rejects creating the unsupported OTHER type', () => {
    const { service } = makeService();
    expect(() => (service as any).validateCreation({ type: 'OTHER' })).toThrow(BadRequestException);
  });

  it('cancels an untouched investment by recording a compensating credit and keeping the original debit', async () => {
    const { service, tx, bankMovements } = makeService();
    await service.cancel('investment-1', 'user-1');

    expect(tx.$queryRaw).toHaveBeenCalledTimes(2); // investment row, then source bank account
    expect(bankMovements.addMovement).toHaveBeenCalledWith(expect.objectContaining({
      type: 'DEPOSIT', nature: 'CREDIT', amount: 1000, referenceType: 'financial_investment_cancellation',
    }), tx);
    expect(tx.financial_investments.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'CANCELLED' }),
    }));
    expect(tx.financial_investment_transactions.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: 'ADJUSTMENT', amount: -1000, bank_account_movement_id: 'movement-reversal' }),
    }));
  });

  it('refuses to cancel an investment after it has another financial transaction', async () => {
    const { service, bankMovements } = makeService(investment(), [
      { type: 'SUBSCRIPTION', bank_account_movement_id: 'movement-1' },
      { type: 'REDEMPTION', bank_account_movement_id: 'movement-2' },
    ]);
    await expect(service.cancel('investment-1', 'user-1')).rejects.toThrow('No se puede anular completa');
    expect(bankMovements.addMovement).not.toHaveBeenCalled();
  });

  it('reads the locked state before settling so a repeated request cannot settle twice', async () => {
    const { service, tx, bankMovements } = makeService(investment({ status: 'REDEEMED' }));
    await expect(service.settleFixedTerm('investment-1', { mode: 'CREDIT_ALL', date: '2026-12-01' } as any, 'user-1'))
      .rejects.toThrow('ya fue liquidado o cancelado');
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(tx.financial_investments.findFirst).toHaveBeenCalledTimes(1);
    expect(bankMovements.addMovement).not.toHaveBeenCalled();
  });

  it('checks the fresh locked unit balance before redeeming', async () => {
    const { service, tx, bankMovements } = makeService(investment({ type: 'INVESTMENT_FUND', units: 6 }));
    await expect(service.redeemFund('investment-1', { units: 8, credited_amount: 100, date: '2026-11-28', bank_account_id: 'bank-1' } as any, 'user-1'))
      .rejects.toThrow('no superar las cuotapartes disponibles');
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(bankMovements.addMovement).not.toHaveBeenCalled();
  });
});
