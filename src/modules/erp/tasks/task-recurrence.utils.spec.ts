import { previewRecurrence } from './task-recurrence.utils';

describe('task recurrence calendar', () => {
  it('uses the selected weekdays in every second week', () => {
    const dates = previewRecurrence({ frequency: 'WEEKLY', interval: 2, weekdays: [1, 5], starts_at: '2027-01-04T12:00:00.000Z' });
    expect(dates.map(date => date.toISOString())).toEqual([
      '2027-01-04T12:00:00.000Z', '2027-01-08T12:00:00.000Z',
      '2027-01-18T12:00:00.000Z', '2027-01-22T12:00:00.000Z',
    ]);
  });

  it('keeps a monthly day and clamps it to the last date when needed', () => {
    const dates = previewRecurrence({ frequency: 'MONTHLY', interval: 1, starts_at: '2027-01-31T12:00:00.000Z' });
    expect(dates.map(date => date.toISOString())).toEqual([
      '2027-01-31T12:00:00.000Z', '2027-02-28T12:00:00.000Z',
      '2027-03-31T12:00:00.000Z', '2027-04-30T12:00:00.000Z',
    ]);
  });

  it('uses the last weekday of the month', () => {
    const dates = previewRecurrence({ frequency: 'MONTHLY', interval: 1, monthly_mode: 'LAST_WEEKDAY', starts_at: '2027-01-29T12:00:00.000Z' });
    expect(dates.map(date => date.toISOString())).toEqual([
      '2027-01-29T12:00:00.000Z', '2027-02-26T12:00:00.000Z',
      '2027-03-31T12:00:00.000Z', '2027-04-30T12:00:00.000Z',
    ]);
  });

  it('returns to February 29 in leap years', () => {
    const dates = previewRecurrence({ frequency: 'YEARLY', interval: 1, starts_at: '2024-02-29T12:00:00.000Z' });
    expect(dates.map(date => date.toISOString())).toEqual([
      '2024-02-29T12:00:00.000Z', '2025-02-28T12:00:00.000Z',
      '2026-02-28T12:00:00.000Z', '2027-02-28T12:00:00.000Z',
    ]);
  });
});
