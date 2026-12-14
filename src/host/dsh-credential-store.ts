/**
 * DSH-native CredentialStore backed by `ctx.credentials` (`@deepseek-ai/dsh-credentials`).
 * Uses `FileCredentialStore` only when the host profile omits the `credentials` service.
 */

import {
  type CredentialStore,
  FileCredentialStore,
  normalizeCredential,
  type StoredCredential,
} from '../protocol/auth/credentials.js';
import { PLUGIN_CORDIS_NAME } from '../shared/contracts.js';
import type { SiteId } from '../shared/sites.js';
import type {
  OptionalCredentialRecord,
  OptionalCredentialsService,
  OptionalGrantRecord,
} from './dsh-services.js';

function recordKeyForSite(siteId: SiteId): string {
  return `${PLUGIN_CORDIS_NAME}/${siteId}`;
}

export class DshCredentialStore implements CredentialStore {
  private readonly getDshCredentials: () => OptionalCredentialsService | undefined;
  private readonly standaloneStore: FileCredentialStore;

  constructor(
    getDshCredentials: () => OptionalCredentialsService | undefined,
    standaloneStore = new FileCredentialStore(),
  ) {
    this.getDshCredentials = getDshCredentials;
    this.standaloneStore = standaloneStore;
  }

  async read(siteId: SiteId): Promise<StoredCredential | undefined> {
    const svc = this.getDshCredentials();
    if (svc === undefined) {
      return this.standaloneStore.read(siteId);
    }
    const record = await svc.readRecord(recordKeyForSite(siteId));
    if (record !== undefined && record.kind === 'grant' && record.payload !== undefined) {
      return normalizeCredential(record.payload, siteId);
    }
    return undefined;
  }

  async write(siteId: SiteId, credential: StoredCredential): Promise<void> {
    const svc = this.getDshCredentials();
    if (svc === undefined) {
      await this.standaloneStore.write(siteId, credential);
      return;
    }
    await svc.modifyRecord(
      recordKeyForSite(siteId),
      async (): Promise<OptionalGrantRecord> => ({
        kind: 'grant',
        payload: credential,
      }),
    );
  }

  async update(
    siteId: SiteId,
    mutate: (current: StoredCredential | undefined) => Promise<StoredCredential | undefined>,
  ): Promise<StoredCredential | undefined> {
    const svc = this.getDshCredentials();
    if (svc === undefined) {
      return this.standaloneStore.update(siteId, mutate);
    }
    const key = recordKeyForSite(siteId);
    let result: StoredCredential | undefined;
    await svc.modifyRecord(
      key,
      async (
        existing: OptionalCredentialRecord | undefined,
      ): Promise<OptionalGrantRecord | undefined> => {
        const current =
          existing !== undefined && existing.kind === 'grant' && existing.payload !== undefined
            ? normalizeCredential(existing.payload, siteId)
            : undefined;
        const next = await mutate(current);
        if (next === undefined) {
          result = current;
          return undefined;
        }
        result = next;
        return { kind: 'grant', payload: next };
      },
    );
    return result;
  }

  async clear(siteId: SiteId): Promise<boolean> {
    const svc = this.getDshCredentials();
    if (svc === undefined) {
      return this.standaloneStore.clear(siteId);
    }
    const key = recordKeyForSite(siteId);
    const had = (await svc.readRecord(key)) !== undefined;
    await svc.deleteRecord(key);
    return had;
  }
}
