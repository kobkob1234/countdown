import type { PendingMutation } from '../domain/models';

const DATABASE_NAME = 'countdown-data-v2';
const STORE_NAME = 'mutation-outbox';

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
    request.onsuccess = () => resolve(request.result);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME, { keyPath: 'mutationId' });
      }
    };
  });
}

async function transaction<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const database = await openDatabase();
  try {
    const tx = database.transaction(STORE_NAME, mode);
    const request = operation(tx.objectStore(STORE_NAME));
    return await new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
    });
  } finally {
    database.close();
  }
}

export function createMutation<T>(
  mutation: Omit<PendingMutation<T>, 'mutationId' | 'createdAt' | 'attemptCount'>
): PendingMutation<T> {
  return {
    ...mutation,
    mutationId: crypto.randomUUID(),
    createdAt: Date.now(),
    attemptCount: 0
  };
}

export async function enqueueMutation<T>(mutation: PendingMutation<T>): Promise<void> {
  await transaction('readwrite', (store) => store.put(mutation));
  window.dispatchEvent(new CustomEvent('countdown:outbox-change', { detail: { pending: true } }));
}

export async function listMutations(): Promise<PendingMutation[]> {
  return transaction('readonly', (store) => store.getAll());
}

export async function removeMutation(mutationId: string): Promise<void> {
  await transaction('readwrite', (store) => store.delete(mutationId));
}

export async function replayOutbox(
  apply: (mutation: PendingMutation) => Promise<void>,
  maxMutations = 100
): Promise<{ applied: number; remaining: number }> {
  const queued = (await listMutations())
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(0, maxMutations);
  let applied = 0;
  for (const mutation of queued) {
    try {
      await apply(mutation);
      await removeMutation(mutation.mutationId);
      applied += 1;
    } catch {
      await transaction('readwrite', (store) => store.put({
        ...mutation,
        attemptCount: mutation.attemptCount + 1
      }));
      break;
    }
  }
  const remaining = (await listMutations()).length;
  window.dispatchEvent(new CustomEvent('countdown:outbox-change', { detail: { pending: remaining > 0 } }));
  return { applied, remaining };
}
