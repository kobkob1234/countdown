import { describe, expect, it } from 'vitest';
import { allDayDate, wallTimeToInstant } from '../src/domain/time';

describe('Asia/Jerusalem wall times', () => {
  it('uses winter and summer offsets across Israel DST', () => {
    expect(wallTimeToInstant('2026-01-15', '12:00').toISOString()).toBe('2026-01-15T10:00:00.000Z');
    expect(wallTimeToInstant('2026-07-15', '12:00').toISOString()).toBe('2026-07-15T09:00:00.000Z');
  });

  it('keeps all-day values date-only and rejects overflow dates', () => {
    expect(allDayDate('2024-02-29')).toBe('2024-02-29');
    expect(allDayDate('2025-02-29')).toBeNull();
  });
});
