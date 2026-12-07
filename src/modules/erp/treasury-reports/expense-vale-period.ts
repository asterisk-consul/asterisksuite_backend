import type { Prisma } from '../../../generated/prisma/client';

/** Match the effective date displayed by the report: paid_at ?? date.
 * UTC boundaries agree with the report's ISO monthly grouping, independently
 * of the server timezone. The upper bound includes the entire requested day.
 */
export function expenseValePeriod(filters: {
  date_from?: string;
  date_to?: string;
}): Prisma.hr_valesWhereInput {
  if (!filters.date_from && !filters.date_to) return {};

  const range: { gte?: Date; lt?: Date } = {};
  if (filters.date_from) range.gte = new Date(filters.date_from);
  if (filters.date_to) {
    range.lt = new Date(filters.date_to);
    range.lt.setUTCDate(range.lt.getUTCDate() + 1);
  }
  return {
    OR: [
      { paid_at: { not: null, ...range } },
      { paid_at: null, date: range },
    ],
  };
}
