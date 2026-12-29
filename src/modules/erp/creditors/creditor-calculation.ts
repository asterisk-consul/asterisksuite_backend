import { BadRequestException } from '@nestjs/common';

export const money = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
export const ACTIVE_PAYMENT = ['CONFIRMED', 'PAID'];
export type Allocation = { installment_id: string; capital: number; interest: number };

export function convertCreditorAmount(amount: number, fromCurrency: string, toCurrency: string, exchangeRate?: number | null) {
  const from = fromCurrency.toUpperCase();
  const to = toCurrency.toUpperCase();
  if (from === to) return money(amount);
  if (![from, to].every(currency => ['ARS', 'USD'].includes(currency))) {
    throw new BadRequestException(`No hay conversión configurada entre ${from} y ${to}`);
  }
  const rate = Number(exchangeRate);
  if (!Number.isFinite(rate) || rate <= 0) throw new BadRequestException('Ingresá una cotización ARS por USD válida para la fecha del movimiento');
  if (from === 'USD' && to === 'ARS') return money(amount * rate);
  return money(amount / rate);
}

export function dateOnly(value: string | Date): Date {
  const date = new Date(`${typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(date.getTime())) throw new BadRequestException('Fecha inválida');
  return date;
}

export function splitMoney(amount: number, count: number): number[] {
  const cents = Math.round(amount * 100);
  const base = Math.floor(cents / count);
  return Array.from({ length: count }, (_, index) => (base + (index < cents - base * count ? 1 : 0)) / 100);
}

export function schedule(input: { capital_amount: number; installments: number; first_due_date: string; interval_months: number; interest_mode: string; interest_value: number; interest_frequency?: string; start_date?: string }) {
  const first = dateOnly(input.first_due_date);
  const firstPeriodMonths = input.start_date
    ? Math.max(0, (first.getUTCFullYear() - dateOnly(input.start_date).getUTCFullYear()) * 12 + first.getUTCMonth() - dateOnly(input.start_date).getUTCMonth())
    : input.interval_months;
  const frequencyMonths = input.interest_frequency === 'ANNUAL' ? 12 : input.interest_frequency === 'BIMONTHLY' ? 2 : 1;
  const capitals = splitMoney(input.capital_amount, input.installments);
  const fixed = splitMoney(input.interest_mode === 'FIXED' ? input.interest_value : 0, input.installments);
  let balance = money(input.capital_amount);
  return capitals.map((capital, index) => {
    const due = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + index * input.interval_months, 1));
    const lastDay = new Date(Date.UTC(due.getUTCFullYear(), due.getUTCMonth() + 1, 0)).getUTCDate();
    due.setUTCDate(Math.min(first.getUTCDate(), lastDay));
    const base = input.interest_mode === 'ORIGINAL_CAPITAL' ? input.capital_amount : balance;
    const periodMonths = index === 0 ? firstPeriodMonths : input.interval_months;
    const interest = ['ORIGINAL_CAPITAL', 'OUTSTANDING_CAPITAL'].includes(input.interest_mode)
      ? money(base * input.interest_value / 100 * periodMonths / frequencyMonths) : fixed[index];
    balance = money(balance - capital);
    return { number: index + 1, due_date: due, capital_amount: capital, interest_amount: interest, total: money(capital + interest), capital_remaining: balance };
  });
}

/** Los estados del pago son la fuente del saldo: anularlo libera sus aplicaciones. */
export function loanBalance(loan: any, excludedPaymentId?: string) {
  if (loan.payment_links?.length > 1000) throw new BadRequestException('El préstamo superó el límite de movimientos');
  const paid = new Map<string, { capital: number; interest: number }>();
  const openingSettlements = loan.simulation_settings?.opening_settlements ?? [];
  for (const settlement of openingSettlements) for (const allocation of (settlement.allocations ?? []) as Allocation[]) {
    const current = paid.get(allocation.installment_id) ?? { capital: 0, interest: 0 };
    paid.set(allocation.installment_id, { capital: money(current.capital + Number(allocation.capital)), interest: money(current.interest + Number(allocation.interest)) });
  }
  for (const link of loan.payment_links ?? []) {
    if (link.purpose !== 'REPAYMENT' || link.payment_id === excludedPaymentId || link.payment.deleted_at || !ACTIVE_PAYMENT.includes(link.payment.status)) continue;
    for (const allocation of link.allocations as Allocation[]) {
      const current = paid.get(allocation.installment_id) ?? { capital: 0, interest: 0 };
      paid.set(allocation.installment_id, { capital: money(current.capital + allocation.capital), interest: money(current.interest + allocation.interest) });
    }
  }
  const installments = loan.installments.map((row: any) => {
    const applied = paid.get(row.id) ?? { capital: 0, interest: 0 };
    return { ...row, capital_amount: Number(row.capital_amount), interest_amount: Number(row.interest_amount), capital_paid: applied.capital, interest_paid: applied.interest,
      capital_pending: money(Number(row.capital_amount) - applied.capital), interest_pending: money(Number(row.interest_amount) - applied.interest),
      pending: money(Number(row.capital_amount) + Number(row.interest_amount) - applied.capital - applied.interest) };
  });
  const capital = money(installments.reduce((sum: number, row: any) => sum + row.capital_pending, 0));
  const interest = money(installments.reduce((sum: number, row: any) => sum + row.interest_pending, 0));
  const funded = loan.origin === 'EXISTING_DEBT' || loan.payment_links.some((link: any) => link.purpose === 'DISBURSEMENT' && !link.payment.deleted_at && ACTIVE_PAYMENT.includes(link.payment.status));
  return { ...loan, installments, capital_pending: capital, interest_pending: interest, total_pending: money(capital + interest), funded,
    display_status: loan.status !== 'ACTIVE' ? loan.status : !funded ? 'FUNDING_PENDING' : capital + interest === 0 ? 'SETTLED' : 'ACTIVE' };
}

export function validateAllocations(loan: any, allocations: Allocation[], amount: number) {
  if (!allocations.length || allocations.length > 360 || new Set(allocations.map(row => row.installment_id)).size !== allocations.length) throw new BadRequestException('Elegí cuotas sin repetir');
  let total = 0;
  for (const row of allocations) {
    const installment = loan.installments.find((item: any) => item.id === row.installment_id);
    if (!installment || !Number.isFinite(row.capital) || !Number.isFinite(row.interest) || row.capital < 0 || row.interest < 0 || row.capital + row.interest <= 0
      || money(row.capital) !== row.capital || money(row.interest) !== row.interest
      || row.capital > installment.capital_pending + 0.001 || row.interest > installment.interest_pending + 0.001) throw new BadRequestException('La aplicación excede el capital o interés pendiente de una cuota');
    total = money(total + row.capital + row.interest);
  }
  if (Math.abs(total - amount) > 0.001) throw new BadRequestException('El pago debe coincidir exactamente con el capital e intereses aplicados');
}

export const loanInclude = {
  party: { select: { id: true, name: true } },
  installments: { orderBy: { number: 'asc' as const } },
  payment_links: { take: 1001, include: { payment: { select: { id: true, number: true, status: true, deleted_at: true, date: true, amount: true, currency_code: true, payment_method: true } } } },
};

/** Se ejecuta dentro de la misma transacción que confirma y mueve los fondos. */
export async function assertCreditorPaymentConfirmation(tx: any, payment: any) {
  const link = await tx.creditor_loan_payments.findUnique({ where: { payment_id: payment.id } });
  if (!link) return;
  await tx.$queryRaw`SELECT id FROM tenant.creditor_loans WHERE id = ${link.loan_id}::uuid FOR UPDATE`;
  const fresh = await tx.payments.findUnique({ where: { id: payment.id } });
  if (!fresh || fresh.deleted_at || fresh.status !== 'DRAFT') throw new BadRequestException('Este movimiento ya se procesó');
  const loan = await tx.creditor_loans.findUnique({ where: { id: link.loan_id }, include: loanInclude });
  if (!loan || loan.status !== 'ACTIVE') throw new BadRequestException('El préstamo no está activo');
  const state = loanBalance(loan, payment.id);
  if ((payment.party_id && payment.party_id !== loan.party_id)
    || (payment.party_type && payment.party_type !== 'CREDITOR')
    || payment.payment_mode !== 'NORMAL') {
    throw new BadRequestException('El tercero o el modo del movimiento no coinciden con el préstamo');
  }
  // Vincula el acreedor al pago sin generar un saldo de cuenta corriente comercial.
  if (!payment.party_id || payment.party_type !== 'CREDITOR') {
    await tx.payments.update({
      where: { id: payment.id },
      data: { party_id: loan.party_id, party_type: 'CREDITOR' },
    });
    payment.party_id = loan.party_id;
    payment.party_type = 'CREDITOR';
  }
  const allocations = link.allocations as Allocation[];
  const amountInLoanCurrency = link.purpose === 'REPAYMENT'
    ? money(allocations.reduce((sum, row) => sum + Number(row.capital) + Number(row.interest), 0))
    : money(Number(loan.capital_amount));
  const expectedPaymentAmount = convertCreditorAmount(amountInLoanCurrency, loan.currency_code, payment.currency_code, payment.exchange_rate);
  if (Math.abs(expectedPaymentAmount - Number(payment.amount)) > 0.01) throw new BadRequestException('El importe del movimiento no coincide con la aplicación al préstamo y su cotización');
  if (link.purpose === 'REPAYMENT') {
    if (!state.funded || payment.type !== 'PAYMENT') throw new BadRequestException('Primero registrá el ingreso del préstamo');
    validateAllocations(state, allocations, amountInLoanCurrency);
  } else if (link.purpose !== 'DISBURSEMENT' || loan.origin !== 'NEW_FUNDS' || state.funded || payment.type !== 'COLLECTION') {
    throw new BadRequestException('El ingreso ya fue registrado o no coincide con el capital del préstamo');
  }
  const fund = payment.payment_method === 'BANK_TRANSFER'
    ? await tx.bank_accounts.findFirst({ where: { id: payment.bank_account_id ?? '', active: true, deleted_at: null } })
    : await tx.cash_boxes.findFirst({ where: { id: payment.cash_box_id ?? '', active: true, deleted_at: null } });
  if (!fund || fund.currency_code !== payment.currency_code) throw new BadRequestException('El fondo seleccionado dejó de estar disponible o cambió de moneda');
}
