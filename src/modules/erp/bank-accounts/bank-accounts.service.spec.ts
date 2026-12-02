import { BankAccountsService } from './bank-accounts.service';
import { BankMovementsService } from '../bank-movements/bank-movements.service';
import { recalculateBankAccountLedger } from './bank-account-ledger';

jest.mock('@/prisma/prisma.service', () => ({ PrismaService: class PrismaService {} }));
jest.mock('./bank-account-ledger', () => ({ recalculateBankAccountLedger: jest.fn().mockResolvedValue(undefined) }));

describe('cancelar la carga manual de una cuenta', () => {
  const accountId = 'bank-1';
  const movementId = 'movement-1';
  const userId = 'user-1';
  const manualMovement = {
    id: movementId,
    bank_account_id: accountId,
    bank_operation_id: 'operation-1',
    type: 'FEE',
    reference_type: 'bank_manual_movement',
    operation: { operation_type: 'MANUAL', source_type: 'manual', source_id: null },
    amount: 70.25,
    balance_before: 1000,
    balance_after: 929.75,
  };

  const setup = (movement: typeof manualMovement | Record<string, unknown> | null = manualMovement, changed = 1) => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      bank_account_movements: {
        findFirst: jest.fn().mockResolvedValueOnce(movement).mockResolvedValueOnce(movement).mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: changed }),
      },
      bank_movement_accounting_entries: { findUnique: jest.fn().mockResolvedValue(null) },
      bank_accounts: { update: jest.fn().mockResolvedValue({}) },
      bank_operations: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const prisma = { $transaction: jest.fn((action: (client: typeof tx) => unknown) => action(tx)) };
    const db = { getClientForCurrentContext: () => prisma } as any;
    return { tx, service: new BankAccountsService(db, new BankMovementsService(db)) };
  };

  beforeEach(() => jest.clearAllMocks());

  it('quita una comisión aunque el importe histórico no tenga signo y reconstruye el historial', async () => {
    const { tx, service } = setup();
    await expect(service.cancelMovement(accountId, movementId, userId)).resolves.toEqual({ ok: true });
    expect(tx.bank_account_movements.updateMany).toHaveBeenCalledWith({
      where: { id: movementId, deleted_at: null },
      data: { deleted_at: expect.any(Date), deleted_by: userId, updated_by: userId },
    });
    expect(tx.bank_accounts.update).toHaveBeenCalledWith({
      where: { id: accountId },
      data: { balance: { increment: 70.25 }, updated_at: expect.any(Date) },
    });
    expect(recalculateBankAccountLedger).toHaveBeenCalledTimes(1);
    expect(recalculateBankAccountLedger).toHaveBeenCalledWith(tx, accountId);
    expect(tx.bank_operations.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'operation-1', deleted_at: null },
    }));
  });

  it('resta del saldo el crédito de un depósito manual', async () => {
    const { tx, service } = setup({ ...manualMovement, type: 'DEPOSIT', balance_before: 200, balance_after: 270.25 });
    await service.cancelMovement(accountId, movementId, userId);
    expect(tx.bank_accounts.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ balance: { increment: -70.25 } }),
    }));
  });

  it('un segundo intento no vuelve a afectar el saldo', async () => {
    const { tx, service } = setup(manualMovement, 0);
    await expect(service.cancelMovement(accountId, movementId, userId)).rejects.toThrow('Movimiento bancario no encontrado');
    expect(tx.bank_accounts.update).not.toHaveBeenCalled();
    expect(recalculateBankAccountLedger).not.toHaveBeenCalled();
  });

  it.each([
    ['pago asociado', { payment_id: 'payment-1' }],
    ['cargo asociado', { charge: { id: 'charge-1' } }],
    ['transferencia', { reference_type: 'bank_account_transfer' }],
    ['cheque', { reference_type: 'check', reference_id: 'check-1' }],
    ['saldo inicial', { type: 'OPENING_BALANCE' }],
    ['extracto importado', { reference_type: 'bank_statement_import' }],
  ])('protege un movimiento de %s', async (_label, linkedFields) => {
    const { tx, service } = setup({ ...manualMovement, ...linkedFields });
    await expect(service.cancelMovement(accountId, movementId, userId)).rejects.toThrow('Solo podés eliminar movimientos cargados manualmente');
    expect(tx.bank_account_movements.updateMany).not.toHaveBeenCalled();
    expect(tx.bank_accounts.update).not.toHaveBeenCalled();
  });

  it('busca el movimiento en la cuenta seleccionada', async () => {
    const { tx, service } = setup(null);
    await expect(service.cancelMovement(accountId, movementId, userId)).rejects.toThrow('Movimiento bancario no encontrado');
    expect(tx.bank_account_movements.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: movementId, bank_account_id: accountId, deleted_at: null, bank_account: { deleted_at: null } },
    }));
  });
});

describe('bank account internal transfers', () => {
  const source = { id: 'wallet-1', name: 'Mercado Pago', currency_code: 'ARS', balance: 500, active: true };
  const destination = { id: 'bank-1', name: 'Banco', currency_code: 'ARS', balance: 20, active: true };
  const transfer = { id: 'transfer-1', source_bank_account_id: source.id, destination_bank_account_id: destination.id, amount: 100 };

  const makeService = () => {
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      bank_accounts: { findMany: jest.fn().mockResolvedValue([source, destination]) },
      bank_account_transfers: {
        create: jest.fn().mockResolvedValue(transfer),
        findUnique: jest.fn().mockResolvedValue(transfer),
      },
    };
    const prisma: any = {
      bank_accounts: { findMany: jest.fn().mockResolvedValue([source, destination]) },
      $transaction: jest.fn((callback: (client: any) => Promise<any>) => callback(tx)),
    };
    const bankMovements: any = {
      openOperation: jest.fn().mockResolvedValueOnce({ id: 'operation-source' }).mockResolvedValueOnce({ id: 'operation-destination' }),
      addMovement: jest.fn().mockResolvedValue({}),
      closeOperation: jest.fn().mockResolvedValue({}),
    };
    return {
      tx,
      prisma,
      bankMovements,
      service: new BankAccountsService({ getClientForCurrentContext: () => prisma } as any, bankMovements),
    };
  };

  it('records matching debit and credit movements for the wallet-to-bank transfer', async () => {
    const { service, tx, bankMovements } = makeService();

    await service.transfer(source.id, {
      destination_bank_account_id: destination.id,
      amount: 100,
      date: '2026-10-23',
      reference: 'MP-RET-123',
    }, 'user-1', 'OWNER');

    expect(tx.bank_account_transfers.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ source_bank_account_id: source.id, destination_bank_account_id: destination.id, amount: 100 }),
    }));
    expect(bankMovements.openOperation).toHaveBeenCalledTimes(2);
    expect(bankMovements.openOperation.mock.calls.map(([input]: any[]) => input.operationType)).toEqual(['ACCOUNT_TRANSFER', 'ACCOUNT_TRANSFER']);
    expect(bankMovements.addMovement.mock.calls.map(([input]: any[]) => [input.bankAccountId, input.amount, input.referenceId])).toEqual([
      [source.id, -100, transfer.id],
      [destination.id, 100, transfer.id],
    ]);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('requires access to both accounts for a non-admin user', async () => {
    const { service, prisma } = makeService();
    prisma.bank_account_user_roles = {
      findMany: jest.fn().mockResolvedValue([{ bank_account_id: source.id, role: 'OPERATOR' }]),
    };

    await expect(service.transfer(source.id, {
      destination_bank_account_id: destination.id,
      amount: 100,
      date: '2026-10-23',
    }, 'user-1', 'USER')).rejects.toThrow('Necesitás permisos de operación sobre las cuentas de origen y destino');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
