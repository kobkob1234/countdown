import type { ReminderOccurrence } from './models';

export const MAX_REMINDER_MINUTES = 10_080;
export const MAX_REMINDERS = 3;
export const MAX_CATCH_UP_MS = 15 * 60 * 1_000;

export function normalizeReminderMinutes(values: unknown, legacy?: unknown): number[] {
  const source = Array.isArray(values) ? [...values] : [];
  if (legacy !== undefined && legacy !== null && legacy !== '') source.push(legacy);
  const normalized = new Set<number>();
  for (const value of source) {
    const minutes = Number.parseInt(String(value), 10);
    if (Number.isFinite(minutes) && minutes >= 1 && minutes <= MAX_REMINDER_MINUTES) {
      normalized.add(minutes);
    }
  }
  return [...normalized].sort((a, b) => a - b).slice(0, MAX_REMINDERS);
}

export function clampMonth(date: Date, months: number): Date {
  const result = new Date(date);
  const originalDay = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(originalDay, lastDay));
  return result;
}

export function buildOccurrenceId(input: Omit<ReminderOccurrence, 'id'>): string {
  return [input.kind, input.userId, input.entityId, input.occurrenceAt, input.reminderMinutes]
    .map((part) => encodeURIComponent(String(part)))
    .join('|');
}

export function shouldDeliver(nowMs: number, targetMs: number, reminderMinutes: number, catchUpMs = MAX_CATCH_UP_MS): boolean {
  if (!Number.isFinite(nowMs) || !Number.isFinite(targetMs)) return false;
  if (!Number.isInteger(reminderMinutes) || reminderMinutes < 1 || reminderMinutes > MAX_REMINDER_MINUTES) return false;
  const triggerAt = targetMs - reminderMinutes * 60_000;
  return nowMs >= triggerAt && nowMs < triggerAt + Math.min(Math.max(catchUpMs, 60_000), MAX_CATCH_UP_MS);
}
