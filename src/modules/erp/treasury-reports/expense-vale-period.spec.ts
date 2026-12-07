import { expenseValePeriod } from './expense-vale-period';

describe('expense vale reporting period', () => {
  it('filters payment date first and only falls back to issuance for unpaid vales', () => {
    expect(expenseValePeriod({ date_from: '2026-10-01', date_to: '2026-10-31' })).toEqual({
      OR: [
        { paid_at: { not: null, gte: new Date('2026-10-01T00:00:00Z'), lt: new Date('2026-11-01T00:00:00Z') } },
        { paid_at: null, date: { gte: new Date('2026-10-01T00:00:00Z'), lt: new Date('2026-11-01T00:00:00Z') } },
      ],
    });
  });

  it.each([
    ['2026-10-31T23:59:59.999Z', true],
    ['2026-11-01T00:00:00Z', false],
    ['2026-11-02T12:00:00Z', false],
    ['2026-11-11T12:00:00Z', false],
    ['2026-09-30T23:59:59.999Z', false],
    ['2026-10-01T00:00:00Z', true],
  ])('October payment boundary %s is included: %s', (timestamp, expected) => {
    const where = expenseValePeriod({ date_from: '2026-10-01', date_to: '2026-10-31' });
    const range = where.OR![0].paid_at as { gte: Date; lt: Date };
    const paidAt = new Date(timestamp);
    expect(paidAt >= range.gte && paidAt < range.lt).toBe(expected);
  });

  it('supports open periods and no date filter', () => {
    expect(expenseValePeriod({})).toEqual({});
    expect(expenseValePeriod({ date_from: '2026-10-01' }).OR![0]).toEqual({
      paid_at: { not: null, gte: new Date('2026-10-01T00:00:00Z') },
    });
    expect(expenseValePeriod({ date_to: '2026-12-31' }).OR![0]).toEqual({
      paid_at: { not: null, lt: new Date('2027-01-01T00:00:00Z') },
    });
  });
});
