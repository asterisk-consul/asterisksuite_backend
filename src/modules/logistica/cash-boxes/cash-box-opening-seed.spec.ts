import { getCashBoxOpeningSeed } from './cash-box-opening-seed';

const first = { id: 'previous', opened_at: new Date('2026-10-15T13:25:08Z'), opening_balance: 171150 };
const movement = (session_id: string | null, before: number, after: number, created = '2026-10-15T13:25:23Z') => ({
  session_id, currency_code: 'ARS', created_at: new Date(created), balance_before: before, balance_after: after,
});

describe('Saldo inicial al recalcular caja', () => {
  it('conserva la apertura de una caja antigua sin movimiento inicial', () => {
    const seed = getCashBoxOpeningSeed(first, [movement('previous', 729900, 558750)], 'ARS');
    expect(seed).toBe(171150);
    expect(seed - 171150 + 2159800).toBe(2159800);
  });

  it('no duplica un saldo inicial registrado antes de abrir la sesión', () => {
    const initial = movement(null, 0, 171150, '2026-10-15T13:25:08Z');
    expect(getCashBoxOpeningSeed(first, [initial, movement('previous', 171150, 0)], 'ARS')).toBe(0);
  });

  it('descuenta movimientos anteriores a la apertura y respeta moneda y sesión', () => {
    const prior = movement(null, 0, 50000, '2026-10-14T12:00:00Z');
    expect(getCashBoxOpeningSeed(first, [prior, movement('previous', 0, 100)], 'ARS')).toBe(121150);
    expect(getCashBoxOpeningSeed(undefined, [prior], 'ARS')).toBe(0);
    expect(getCashBoxOpeningSeed(first, [{ ...prior, currency_code: 'USD' }], 'ARS')).toBe(171150);
  });
});
