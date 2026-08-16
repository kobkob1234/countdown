import { describe, expect, it } from 'vitest';
import { buildOccurrenceId, clampMonth, normalizeReminderMinutes, shouldDeliver } from '../src/domain/reminders';

describe('normalizeReminderMinutes', () => {
  it('deduplicates, sorts, validates and caps reminders', () => {
    expect(normalizeReminderMinutes([60, '5', 60, -1, 20_000, 15], '10')).toEqual([5, 10, 15]);
  });
});

describe('clampMonth', () => {
  it('clamps January 31 to the last day of February', () => {
    expect(clampMonth(new Date('2024-01-31T10:00:00.000Z'), 1).toISOString()).toBe('2024-02-29T10:00:00.000Z');
    expect(clampMonth(new Date('2025-01-31T10:00:00.000Z'), 1).toISOString()).toBe('2025-02-28T10:00:00.000Z');
  });
});

describe('delivery window', () => {
  it('accepts a due reminder inside the 15 minute catch-up window', () => {
    const target = Date.parse('2026-08-15T12:30:00.000Z');
    const trigger = target - 10 * 60_000;
    expect(shouldDeliver(trigger + 119_000, target, 10)).toBe(true);
    expect(shouldDeliver(trigger + 16 * 60_000, target, 10)).toBe(false);
  });
});

describe('occurrence identifiers', () => {
  it('are stable and user scoped', () => {
    const base = { kind: 'task' as const, entityId: 'task/1', occurrenceAt: '2026-08-15T12:30:00.000Z', reminderMinutes: 10 };
    expect(buildOccurrenceId({ ...base, userId: 'one' })).toBe(buildOccurrenceId({ ...base, userId: 'one' }));
    expect(buildOccurrenceId({ ...base, userId: 'one' })).not.toBe(buildOccurrenceId({ ...base, userId: 'two' }));
  });
});
