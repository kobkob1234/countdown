import type { Unsubscribe } from '../state/store';

export interface RepositoryResult<T> {
  data?: T;
  error?: Error;
}

export interface EntityRepository<T extends { id: string }> {
  list(): Promise<RepositoryResult<T[]>>;
  get(id: string): Promise<RepositoryResult<T>>;
  create(value: T): Promise<RepositoryResult<T>>;
  update(id: string, patch: Partial<Omit<T, 'id'>>): Promise<RepositoryResult<T>>;
  remove(id: string): Promise<RepositoryResult<void>>;
  observe(listener: (items: T[]) => void, onError?: (error: Error) => void): Unsubscribe;
}
