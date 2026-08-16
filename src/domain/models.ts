import { z } from 'zod';

const isoInstant = z.string().datetime({ offset: true });
const id = z.string().min(1).max(128);

export const userProfileSchema = z.object({
  id,
  displayName: z.string().min(1).max(80),
  schemaVersion: z.literal(1).default(1)
});

export const sharedEventSchema = z.object({
  id,
  name: z.string().min(1).max(240),
  date: isoInstant,
  notes: z.string().max(10_000).optional(),
  reminder: z.number().int().min(0).max(10_080).nullable().optional(),
  recurrence: z.unknown().optional(),
  createdAt: z.number().int().nonnegative().optional(),
  updatedAt: z.number().int().nonnegative().optional(),
  revision: z.number().int().nonnegative().default(0),
  schemaVersion: z.literal(1).default(1)
}).passthrough();

export const taskSchema = z.object({
  id,
  title: z.string().min(1).max(500),
  dueDate: isoInstant.optional(),
  completed: z.boolean().default(false),
  reminders: z.array(z.number().int().min(1).max(10_080)).max(3).optional(),
  subject: z.string().max(128).optional(),
  createdAt: z.number().int().nonnegative().optional(),
  updatedAt: z.number().int().nonnegative().optional(),
  revision: z.number().int().nonnegative().default(0),
  schemaVersion: z.literal(1).default(1)
}).passthrough();

export const plannerBlockSchema = z.object({
  id,
  title: z.string().min(1).max(500),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  timeZone: z.literal('Asia/Jerusalem').default('Asia/Jerusalem'),
  duration: z.number().int().min(5).max(1_440),
  completed: z.boolean().default(false),
  revision: z.number().int().nonnegative().default(0),
  createdAt: isoInstant,
  updatedAt: isoInstant,
  mutationId: id.optional(),
  schemaVersion: z.literal(2).default(2)
}).passthrough();

export const deviceSubscriptionSchema = z.object({
  id,
  sub: z.object({
    endpoint: z.string().url(),
    keys: z.object({ p256dh: z.string().min(1), auth: z.string().min(1) })
  }).passthrough(),
  userAgent: z.string().max(1_000),
  enabled: z.boolean().default(true),
  createdAt: z.number().int().nonnegative(),
  lastSeenAt: z.number().int().nonnegative(),
  schemaVersion: z.literal(1).default(1)
});

export type UserProfile = z.infer<typeof userProfileSchema>;
export type SharedEvent = z.infer<typeof sharedEventSchema>;
export type Task = z.infer<typeof taskSchema>;
export type PlannerBlock = z.infer<typeof plannerBlockSchema>;
export type DeviceSubscription = z.infer<typeof deviceSubscriptionSchema>;

export interface Subject {
  id: string;
  name: string;
  ownerId: string;
  memberIds: string[];
  color?: string;
  schemaVersion: 1;
}

export interface ExamChip {
  id: string;
  title: string;
  completed: boolean;
  color?: string;
  colorClass?: string;
  order: number;
}

export interface ExamDay {
  date: string;
  examDay: boolean;
  passed: boolean;
  countdownEnabled: boolean;
  title: string;
  bannerColor?: string;
  tileColor?: string;
  chips: ExamChip[];
}

export interface ExamPlan {
  id: 'current';
  title: string;
  months: Array<{ id: string; title: string }>;
  days: Record<string, ExamDay>;
  goals: Record<string, string>;
  legend: Array<{ id: string; name: string; color: string }>;
  visibleMonthCount: number;
  currentMonthOffset: number;
  schemaVersion: 2;
  revision: number;
  createdAt: string;
  updatedAt: string;
  mutationId: string;
}

export type DeliveryStatus = 'pending' | 'sending' | 'sent' | 'retryable' | 'expired' | 'invalid-subscription';

export interface ReminderOccurrence {
  id: string;
  kind: 'event' | 'task' | 'shared-task' | 'planner';
  userId: string;
  entityId: string;
  occurrenceAt: string;
  reminderMinutes: number;
}

export interface DeliveryAttempt {
  occurrenceId: string;
  deviceId: string;
  status: DeliveryStatus;
  attemptCount: number;
  updatedAt: number;
  statusCode?: number;
}

export interface PendingMutation<T = unknown> {
  mutationId: string;
  entityType: string;
  entityId: string;
  operation: 'create' | 'update' | 'remove';
  payload?: T;
  createdAt: number;
  attemptCount: number;
}
