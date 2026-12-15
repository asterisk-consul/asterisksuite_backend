type OpeningSession = { id: string; opened_at: Date; opening_balance: unknown };
type OpeningMovement = {
  session_id: string | null;
  currency_code: string;
  created_at: Date;
  balance_before: unknown;
  balance_after: unknown;
};

const cents = (value: unknown) => Math.round(Number(value ?? 0) * 100);

// Una caja antigua puede tener apertura de sesión sin un movimiento de saldo
// inicial. La apertura más antigua sirve de base, descontando los movimientos
// que ya estaban registrados antes de abrir esa sesión.
export function getCashBoxOpeningSeed(
  firstSession: OpeningSession | undefined,
  movements: OpeningMovement[],
  currency: string,
) {
  if (!firstSession) return 0;
  const openedAt = firstSession.opened_at.getTime();
  let priorCents = 0;
  for (const movement of movements) {
    if (movement.currency_code !== currency || movement.session_id === firstSession.id) continue;
    if (movement.created_at.getTime() <= openedAt) {
      priorCents += cents(movement.balance_after) - cents(movement.balance_before);
    }
  }
  return (cents(firstSession.opening_balance) - priorCents) / 100;
}
