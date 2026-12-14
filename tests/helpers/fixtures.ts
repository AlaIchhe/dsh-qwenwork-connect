import type { CredentialStore, StoredCredential } from 'dsh-qwenwork-connect/core';

export function fakeJwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(payload)}.sig`;
}

export interface MemoryCredentialStore extends CredentialStore {
  readonly value: StoredCredential | undefined;
}

/** Single-site substitute. As in both real stores, undefined from mutate is a no-op. */
export function createMemoryStore(initial?: StoredCredential): MemoryCredentialStore {
  let current = initial;
  return {
    get value() {
      return current;
    },
    async read() {
      return current;
    },
    async write(_site, next) {
      current = next;
    },
    async update(_site, mutate) {
      const next = await mutate(current);
      if (next !== undefined) current = next;
      return current;
    },
    async clear() {
      const had = current !== undefined;
      current = undefined;
      return had;
    },
  };
}
