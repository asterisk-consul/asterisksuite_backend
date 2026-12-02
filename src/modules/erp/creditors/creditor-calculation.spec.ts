import { assertCreditorPaymentConfirmation, loanBalance, schedule, splitMoney, validateAllocations } from './creditor-calculation';

const baseLoan = () => ({ status: 'ACTIVE', origin: 'EXISTING_DEBT', capital_amount: 100, currency_code: 'ARS', installments: [{ id: 'i1', number: 1, capital_amount: 100, interest_amount: 20 }], payment_links: [] as any[] });
const link = (status: string, deleted_at: Date | null = null) => ({ payment_id: 'p1', purpose: 'REPAYMENT', allocations: [{ installment_id: 'i1', capital: 40, interest: 10 }], payment: { status, deleted_at } });

describe('Financiación de acreedores', () => {
  it('distribuye centavos sin alterar el capital ni el interés pactado', () => {
    expect(splitMoney(100, 3)).toEqual([33.34, 33.33, 33.33]);
    const rows = schedule({ capital_amount: 100, installments: 3, first_due_date: '2026-01-31', interval_months: 1, interest_mode: 'FIXED', interest_value: 10 });
    expect(rows.map(row => row.due_date.toISOString().slice(0, 10))).toEqual(['2026-01-31', '2026-02-28', '2026-03-31']);
    expect(rows.reduce((sum, row) => sum + row.capital_amount, 0)).toBe(100);
    expect(rows.map(row => row.interest_amount)).toEqual([3.34, 3.33, 3.33]);
  });
  it('calcula tasa mensual sobre capital pendiente sin capitalizar intereses', () => {
    const rows = schedule({ capital_amount: 300, installments: 3, first_due_date: '2026-01-01', interval_months: 2, interest_mode: 'OUTSTANDING_CAPITAL', interest_value: 5 });
    expect(rows.map(row => row.interest_amount)).toEqual([30, 20, 10]);
  });
  it.each(['DRAFT', 'CANCELLED', 'REVERSED'])('un pago %s no descuenta capital ni intereses', status => {
    expect(loanBalance({ ...baseLoan(), payment_links: [link(status)] }).total_pending).toBe(120);
  });
  it('un pago parcial conserva cada componente y al anularlo libera exactamente su aplicación', () => {
    const loan = { ...baseLoan(), payment_links: [link('PAID')] };
    const before = loanBalance(loan);
    expect([before.capital_pending, before.interest_pending, before.total_pending]).toEqual([60, 10, 70]);
    loan.payment_links[0].payment.status = 'CANCELLED';
    expect(loanBalance(loan).total_pending).toBe(120);
  });
  it('agregar intereses conserva los pagos previos y los registros eliminados no consumen saldo', () => {
    const loan = baseLoan();
    loan.installments[0].interest_amount = 35;
    loan.payment_links = [link('PAID'), link('PAID', new Date())];
    const state = loanBalance(loan);
    expect([state.capital_pending, state.interest_pending]).toEqual([60, 25]);
  });
  it('no permite imputar de más en un componente, repetir cuotas ni usar cuotas ajenas', () => {
    const state = loanBalance(baseLoan());
    expect(() => validateAllocations(state, [{ installment_id: 'i1', capital: 101, interest: 0 }], 101)).toThrow();
    expect(() => validateAllocations(state, [{ installment_id: 'i1', capital: 0, interest: 21 }], 21)).toThrow();
    expect(() => validateAllocations(state, [{ installment_id: 'otro', capital: 10, interest: 0 }], 10)).toThrow();
    expect(() => validateAllocations(state, [link('PAID').allocations[0], link('PAID').allocations[0]], 100)).toThrow();
    expect(() => validateAllocations(state, [{ installment_id: 'i1', capital: 40, interest: 10 }], 49.99)).toThrow();
  });
  it('un préstamo nuevo requiere el ingreso confirmado antes de poder devolverlo', () => {
    const loan = { ...baseLoan(), origin: 'NEW_FUNDS' };
    expect(loanBalance(loan).funded).toBe(false);
    loan.payment_links = [{ purpose: 'DISBURSEMENT', payment_id: 'income', payment: { status: 'CONFIRMED' }, allocations: [] }];
    expect(loanBalance(loan).funded).toBe(true);
    loan.payment_links[0].payment.status = 'CANCELLED';
    expect(loanBalance(loan).display_status).toBe('FUNDING_PENDING');
  });
  it('la confirmación vuelve a consultar el estado bajo bloqueo y rechaza una segunda confirmación', async () => {
    const tx = { creditor_loan_payments: { findUnique: jest.fn().mockResolvedValue({ loan_id: 'loan', purpose: 'REPAYMENT', allocations: link('PAID').allocations }) },
      $queryRaw: jest.fn().mockResolvedValue([]), payments: { findUnique: jest.fn().mockResolvedValue({ status: 'CONFIRMED' }) }, creditor_loans: { findUnique: jest.fn() } };
    await expect(assertCreditorPaymentConfirmation(tx, { id: 'p1' })).rejects.toThrow('ya se procesó');
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(tx.creditor_loans.findUnique).not.toHaveBeenCalled();
  });
  it('un pago concurrente que ya consumió el saldo impide confirmar una segunda aplicación', async () => {
    const loan = { ...baseLoan(), payment_links: [{ ...link('PAID'), allocations: [{ installment_id: 'i1', capital: 90, interest: 20 }] }] };
    const payment = { id: 'p2', type: 'PAYMENT', payment_mode: 'NORMAL', status: 'DRAFT', amount: 50, currency_code: 'ARS' };
    const tx = { creditor_loan_payments: { findUnique: jest.fn().mockResolvedValue({ loan_id: 'loan', purpose: 'REPAYMENT', allocations: [{ installment_id: 'i1', capital: 50, interest: 0 }] }) }, $queryRaw: jest.fn().mockResolvedValue([]), payments: { findUnique: jest.fn().mockResolvedValue(payment) }, creditor_loans: { findUnique: jest.fn().mockResolvedValue(loan) } };
    await expect(assertCreditorPaymentConfirmation(tx, payment)).rejects.toThrow('excede');
  });
  it('un pago válido comprueba que el fondo siga activo y en la moneda del préstamo', async () => {
    const payment = { id: 'p2', type: 'PAYMENT', payment_mode: 'NORMAL', status: 'DRAFT', amount: 50, currency_code: 'ARS', payment_method: 'BANK_TRANSFER', bank_account_id: 'bank' };
    const tx = { creditor_loan_payments: { findUnique: jest.fn().mockResolvedValue({ loan_id: 'loan', purpose: 'REPAYMENT', allocations: link('PAID').allocations }) },
      $queryRaw: jest.fn().mockResolvedValue([]), payments: { findUnique: jest.fn().mockResolvedValue(payment) },
      creditor_loans: { findUnique: jest.fn().mockResolvedValue(baseLoan()) }, bank_accounts: { findFirst: jest.fn().mockResolvedValue(null) } };
    await expect(assertCreditorPaymentConfirmation(tx, payment)).rejects.toThrow('dejó de estar disponible');
    tx.bank_accounts.findFirst.mockResolvedValue({ currency_code: 'ARS' });
    await expect(assertCreditorPaymentConfirmation(tx, payment)).resolves.toBeUndefined();
  });
});
