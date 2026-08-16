import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestContext,
  type RulesTestEnvironment
} from '@firebase/rules-unit-testing';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';

const PROJECT_ID = 'demo-counter-anti';
const ALICE = 'alice';
const BOB = 'bob';
const OUTSIDER = 'mallory';

let environment: RulesTestEnvironment;
type RulesDatabase = ReturnType<RulesTestContext['database']>;

function profileDatabase(userId: string): RulesDatabase {
  return environment.authenticatedContext(userId, { profile: true }).database();
}

async function seed(path: string, value: unknown) {
  await environment.withSecurityRulesDisabled(async (context) => {
    await context.database().ref(path).set(value);
  });
}

beforeAll(async () => {
  const rules = await readFile(resolve(process.cwd(), 'database.rules.json'), 'utf8');
  environment = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    database: { host: '127.0.0.1', port: 9000, rules }
  });
});

beforeEach(async () => {
  await environment.clearDatabase();
});

afterAll(async () => {
  await environment.cleanup();
});

describe('shared events', () => {
  it('allows both authenticated profiles and rejects anonymous access', async () => {
    await assertSucceeds(profileDatabase(ALICE).ref('events/event-1').set({
      name: 'אירוע משותף',
      date: '2026-08-20T10:00:00.000Z'
    }));
    await assertSucceeds(profileDatabase(BOB).ref('events/event-1').once('value'));
    await assertFails(environment.unauthenticatedContext().database().ref('events/event-1').once('value'));
  });
});

describe('private profile data', () => {
  it('allows an owner and blocks the other profile', async () => {
    const task = { title: 'משימה פרטית', completed: false, schemaVersion: 1 };
    await assertSucceeds(profileDatabase(ALICE).ref(`users/${ALICE}/tasks/task-1`).set(task));
    await assertSucceeds(profileDatabase(ALICE).ref(`users/${ALICE}/tasks/task-1`).once('value'));
    await assertFails(profileDatabase(BOB).ref(`users/${ALICE}/tasks/task-1`).once('value'));
    await assertFails(profileDatabase(BOB).ref(`users/${ALICE}/tasks/task-2`).set(task));
  });

  it('allows individual planner records but not another user’s planner', async () => {
    const block = {
      id: 'block-1',
      title: 'למידה',
      date: '2026-08-20',
      start: '10:00',
      duration: 60,
      timeZone: 'Asia/Jerusalem',
      schemaVersion: 2
    };
    await assertSucceeds(profileDatabase(ALICE).ref(`users/${ALICE}/plannerBlocks/block-1`).set(block));
    await assertFails(profileDatabase(BOB).ref(`users/${ALICE}/plannerBlocks`).once('value'));
  });
});

describe('shared subjects', () => {
  beforeEach(async () => {
    await seed('sharedSubjects/course-1', {
      owner: ALICE,
      members: { [ALICE]: true, [BOB]: true },
      name: 'קורס משותף',
      tasks: {}
    });
  });

  it('allows members to read and edit tasks but only the owner to manage membership', async () => {
    await assertSucceeds(profileDatabase(BOB).ref('sharedSubjects/course-1').once('value'));
    await assertFails(profileDatabase(OUTSIDER).ref('sharedSubjects/course-1').once('value'));
    await assertSucceeds(profileDatabase(BOB).ref('sharedSubjects/course-1/tasks/task-1').set({
      title: 'תרגיל משותף', completed: false
    }));
    await assertFails(profileDatabase(BOB).ref('sharedSubjects/course-1/members/mallory').set(true));
    await assertSucceeds(profileDatabase(ALICE).ref('sharedSubjects/course-1/members/mallory').set(true));
  });

  it('supports an atomic private-to-shared move and rejects a cross-profile source delete', async () => {
    await seed(`users/${ALICE}/tasks/task-1`, { title: 'להעביר', completed: false });
    const aliceDatabase = profileDatabase(ALICE);
    await assertSucceeds(aliceDatabase.ref().update({
      [`users/${ALICE}/tasks/task-1`]: null,
      'sharedSubjects/course-1/tasks/task-1': { title: 'להעביר', completed: false }
    }));

    await seed(`users/${ALICE}/tasks/task-2`, { title: 'פרטי', completed: false });
    await assertFails(profileDatabase(BOB).ref().update({
      [`users/${ALICE}/tasks/task-2`]: null,
      'sharedSubjects/course-1/tasks/task-2': { title: 'פרטי', completed: false }
    }));
  });
});

describe('server-owned operational paths', () => {
  it('rejects notification queues, delivery attempts, tokens and heartbeat writes', async () => {
    const aliceDatabase = profileDatabase(ALICE);
    await assertFails(aliceDatabase.ref(`users/${ALICE}/deliveryAttempts/x`).set({ status: 'sent' }));
    await assertFails(aliceDatabase.ref(`users/${ALICE}/notificationActionTokens/x`).set({ status: 'pending' }));
    await assertFails(aliceDatabase.ref(`users/${ALICE}/snoozeQueue/x`).set({ status: 'pending' }));
    await assertFails(aliceDatabase.ref('operations/reminders/latest').set({ status: 'ok' }));
  });
});
