export type RecurrenceFrequency = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
export type MonthlyMode = 'DAY_OF_MONTH' | 'LAST_DAY' | 'LAST_WEEKDAY';
export interface RecurrenceRule {
  frequency: RecurrenceFrequency;
  interval: number;
  weekdays?: number[];
  monthly_mode?: MonthlyMode;
  starts_at: string | Date;
  due_offset_minutes?: number | null;
  ends_at?: string | Date | null;
  occurrence_limit?: number | null;
}

const ZONE = 'America/Argentina/Buenos_Aires';
const localFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function localParts(value: Date) {
  const parts = Object.fromEntries(localFormatter.formatToParts(value).map(part => [part.type, part.value]));
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour), minute: Number(parts.minute), second: Number(parts.second) };
}

function fromLocal(year: number, month: number, day: number, hour: number, minute: number, second: number) {
  // Buenos Aires currently uses UTC-03:00. Keep conversion centralized so a timezone-rule update has one place to change.
  return new Date(Date.UTC(year, month - 1, day, hour + 3, minute, second));
}

function dateOnly(parts: ReturnType<typeof localParts>) {
  return Date.UTC(parts.year, parts.month - 1, parts.day);
}

function weekStart(value: number) {
  const date = new Date(value);
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() - day + 1);
  return date.getTime();
}

function monthCandidate(year: number, month: number, anchorDay: number, mode: MonthlyMode) {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (mode === 'LAST_DAY') return last;
  if (mode === 'LAST_WEEKDAY') {
    const weekday = new Date(Date.UTC(year, month - 1, last)).getUTCDay();
    return last - (weekday === 0 ? 2 : weekday === 6 ? 1 : 0);
  }
  return Math.min(anchorDay, last);
}

export function validateRecurrenceRule(rule: RecurrenceRule) {
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(rule.frequency)) throw new Error('Elegí una frecuencia válida.');
  if (!Number.isInteger(rule.interval) || rule.interval < 1 || rule.interval > 365) throw new Error('El intervalo debe ser un número entre 1 y 365.');
  if (rule.frequency === 'WEEKLY' && !(rule.weekdays?.length)) throw new Error('Elegí al menos un día de la semana.');
  if (rule.weekdays?.some(day => !Number.isInteger(day) || day < 1 || day > 7)) throw new Error('Los días de semana no son válidos.');
  if (rule.due_offset_minutes != null && (!Number.isInteger(rule.due_offset_minutes) || rule.due_offset_minutes < 0 || rule.due_offset_minutes > 525600)) throw new Error('El desplazamiento del vencimiento no es válido.');
  if (rule.occurrence_limit != null && (!Number.isInteger(rule.occurrence_limit) || rule.occurrence_limit < 1 || rule.occurrence_limit > 10000)) throw new Error('La cantidad de repeticiones debe estar entre 1 y 10000.');
  const start = new Date(rule.starts_at);
  const end = rule.ends_at ? new Date(rule.ends_at) : null;
  if (!Number.isFinite(start.getTime())) throw new Error('La fecha de inicio no es válida.');
  if (end && (!Number.isFinite(end.getTime()) || end < start)) throw new Error('La fecha final debe ser igual o posterior al inicio.');
}

export function nextRecurrenceAt(rule: RecurrenceRule, after: Date, includeAfter = false): Date | null {
  validateRecurrenceRule(rule);
  const start = new Date(rule.starts_at);
  const anchor = localParts(start);
  const afterInstant = after.getTime();
  const afterLocal = localParts(after);
  const minimumDate = Math.max(dateOnly(anchor), dateOnly(afterLocal));
  const target = new Date(minimumDate);
  let candidate: Date | null = null;
  const weekdays = [...new Set(rule.weekdays ?? [])].sort((a, b) => a - b);
  for (let step = 0; step < 366 * 20; step++) {
    const dayDate = new Date(target);
    dayDate.setUTCDate(dayDate.getUTCDate() + step);
    const year = dayDate.getUTCFullYear();
    const month = dayDate.getUTCMonth() + 1;
    const day = dayDate.getUTCDate();
    let matches = false;
    if (rule.frequency === 'DAILY') {
      const days = Math.round((Date.UTC(year, month - 1, day) - dateOnly(anchor)) / 86400000);
      matches = days >= 0 && days % rule.interval === 0;
    } else if (rule.frequency === 'WEEKLY') {
      const weeks = Math.round((weekStart(Date.UTC(year, month - 1, day)) - weekStart(dateOnly(anchor))) / 604800000);
      const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay() || 7;
      matches = weeks >= 0 && Math.floor(weeks / rule.interval) * rule.interval === weeks && weekdays.includes(weekday);
    } else if (rule.frequency === 'MONTHLY') {
      const months = (year - anchor.year) * 12 + month - anchor.month;
      const mode = rule.monthly_mode ?? 'DAY_OF_MONTH';
      matches = months >= 0 && months % rule.interval === 0 && day === monthCandidate(year, month, anchor.day, mode);
    } else {
      const years = year - anchor.year;
      const leapDay = anchor.month === 2 && anchor.day === 29;
      const expectedDay = leapDay ? (new Date(Date.UTC(year, 1, 29)).getUTCMonth() === 1 ? 29 : 28) : anchor.day;
      matches = years >= 0 && years % rule.interval === 0 && month === anchor.month && day === expectedDay;
    }
    if (!matches) continue;
    const occurrence = fromLocal(year, month, day, anchor.hour, anchor.minute, anchor.second);
    if (occurrence < start || (!includeAfter && occurrence <= after)) continue;
    if (rule.ends_at && occurrence > new Date(rule.ends_at)) return null;
    return occurrence;
  }
  return candidate;
}

export function previewRecurrence(rule: RecurrenceRule, count = 4) {
  validateRecurrenceRule(rule);
  if (!Number.isInteger(count) || count < 1 || count > 12) throw new Error('La vista previa admite entre 1 y 12 fechas.');
  const dates: Date[] = [];
  let cursor = new Date(new Date(rule.starts_at).getTime() - 1);
  while (dates.length < count && (!rule.occurrence_limit || dates.length < rule.occurrence_limit)) {
    const next = nextRecurrenceAt(rule, cursor);
    if (!next) break;
    dates.push(next);
    cursor = next;
  }
  if (!dates.length) throw new Error('La regla no genera fechas futuras con la configuración elegida.');
  return dates;
}

export function followingRecurrenceAt(rule: RecurrenceRule, current: Date) {
  return nextRecurrenceAt(rule, current);
}

