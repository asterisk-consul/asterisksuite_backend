/** Hooks internos: participan en la transaccion que confirma el movimiento. */
export interface ConfirmationHooks {
  before?: (tx: any) => Promise<void>;
  after?: (tx: any) => Promise<void>;
}
