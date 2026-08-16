import { beforeEach, describe, expect, it, vi } from 'vitest';

const core = require('../api/_shared/reminder-core.js');

function createDatabase() {
  const values = new Map<string, unknown>();
  const ref = (path = '') => ({
    async transaction(updater: (value: unknown) => unknown) {
      const next = updater(values.get(path));
      if (next === undefined) return { committed: false, snapshot: { val: () => values.get(path) } };
      values.set(path, next);
      return { committed: true, snapshot: { val: () => next } };
    },
    async once() { return { val: () => values.get(path) }; },
    async set(value: unknown) { values.set(path, value); },
    async update(patch: Record<string, unknown>) {
      const current = (values.get(path) || {}) as Record<string, unknown>;
      values.set(path, { ...current, ...patch });
    },
    async remove() { values.delete(path); }
  });
  return { ref, values };
}

describe('per-device delivery reliability', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('retries a failed device without duplicating a successful device', async () => {
    const database = createDatabase();
    const attempts = new Map<string, number>();
    const webpush = {
      sendNotification: vi.fn(async (subscription: { endpoint: string }) => {
        const count = (attempts.get(subscription.endpoint) || 0) + 1;
        attempts.set(subscription.endpoint, count);
        if (subscription.endpoint === 'device-b' && count <= 3) {
          const error = new Error('temporary') as Error & { statusCode: number };
          error.statusCode = 503;
          throw error;
        }
      })
    };
    core.initCore({ db: database, webpush, appUrl: 'https://example.test/app/' });
    const subscriptions = [
      { subKey: 'a', sub: { endpoint: 'device-a', keys: { p256dh: 'x', auth: 'y' } } },
      { subKey: 'b', sub: { endpoint: 'device-b', keys: { p256dh: 'x', auth: 'y' } } }
    ];

    const first = await core._test.sendNotificationToUser('user', subscriptions, { title: 'x' }, 'occurrence');
    expect(first.sent).toBe(1);
    expect(first.failed).toBe(1);

    const second = await core._test.sendNotificationToUser('user', subscriptions, { title: 'x' }, 'occurrence');
    expect(second.sent).toBe(1);
    expect(attempts.get('device-a')).toBe(1);
    expect(attempts.get('device-b')).toBe(4);
  });

  it('caps the catch-up window at fifteen minutes', () => {
    expect(core._test.windowMs).toBeLessThanOrEqual(15 * 60 * 1000);
    const due = Date.now() + 60_000;
    expect(core._test.shouldTrigger(due - 60_000 + core._test.windowMs + 1, due, 1)).toBe(false);
  });

  it('keeps the every-minute scheduler inside the Vercel Hobby memory envelope', () => {
    const invocationsPerThirtyDays = 60 * 24 * 30;
    const hobbyMemoryGbHours = 360;
    const projectedMaximumGbHours = invocationsPerThirtyDays
      * (core._test.maxRunBudgetMs / 1000)
      * 2
      / 3600;

    expect(core._test.maxRunBudgetMs).toBeLessThanOrEqual(7500);
    expect(projectedMaximumGbHours).toBeLessThanOrEqual(hobbyMemoryGbHours * 0.5);
    expect(core._test.maxConfiguredUsers).toBe(2);
    expect(core._test.maxSubscriptionsPerUser).toBeLessThanOrEqual(5);

    const projectedFirebaseBytes = invocationsPerThirtyDays * core._test.maxReminderReadBytes;
    expect(projectedFirebaseBytes).toBeLessThan(6 * 1024 * 1024 * 1024);
  });

  it('reuses an opaque action token for the same occurrence without crossing users', () => {
    const context = {
      type: 'task',
      taskId: 'task-1',
      occurrence: '2026-08-16T10:00:00.000Z',
      baseDedupeKey: 'task|one|task-1|2026-08-16T10:00:00.000Z|10'
    };
    const first = core._test.buildActionToken('test-secret', 'one', context);
    const repeated = core._test.buildActionToken('test-secret', 'one', context);
    const otherUser = core._test.buildActionToken('test-secret', 'two', context);

    expect(first).toBe(repeated);
    expect(first).not.toBe(otherUser);
    expect(first).not.toContain('task-1');
  });
});
