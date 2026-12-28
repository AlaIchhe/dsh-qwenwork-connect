/**
 * DSH-native CredentialStore backed by `ctx.credentials` (`@deepseek-ai/dsh-credentials`).
 * Uses `FileCredentialStore` only when the host profile omits the `credentials` service.
 */

import type {
  CredentialKey,
  CredentialProvider,
  CredentialRecord,
  GrantRecord,
} from '@deepseek-ai/dsh-credentials';
import {
  activeAccountOf,
  type CredentialVaultStore,
  FileCredentialStore,
  normalizeSiteVault,
  type SiteCredentialVault,
  type StoredCredential,
  singleCredentialVault,
  upsertAccountInVault,
} from '../protocol/auth/credentials.js';
import { PLUGIN_CORDIS_NAME } from '../shared/contracts.js';
import type { SiteId } from '../shared/sites.js';

type CredentialRecordClient = Pick<
  CredentialProvider,
  'readRecord' | 'modifyRecord' | 'deleteRecord'
>;

/**
 * Both segments match `@deepseek-ai/dsh-credentials`'s lowercase hyphenated
 * `CredentialKey` grammar; kept type-only so the optional peer is not runtime-imported.
 */
function recordKeyForSite(siteId: SiteId): CredentialKey {
  return `${PLUGIN_CORDIS_NAME}/${siteId}` as CredentialKey;
}

export class DshCredentialStore implements CredentialVaultStore {
  private readonly getDshCredentials: () => CredentialRecordClient | undefined;
  private readonly standaloneStore: FileCredentialStore;

  constructor(
    getDshCredentials: () => CredentialRecordClient | undefined,
    standaloneStore = new FileCredentialStore(),
  ) {
    this.getDshCredentials = getDshCredentials;
    this.standaloneStore = standaloneStore;
  }

  async readVault(siteId: SiteId): Promise<SiteCredentialVault | undefined> {
    const svc = this.getDshCredentials();
    if (svc === undefined) {
      return this.standaloneStore.readVault(siteId);
    }
    const record = await svc.readRecord(recordKeyForSite(siteId));
    if (record !== undefined && record.kind === 'grant' && record.payload !== undefined) {
      const vault = normalizeSiteVault(record.payload, siteId);
      return vault.accounts.length > 0 ? vault : undefined;
    }
    return undefined;
  }

  async writeVault(siteId: SiteId, vault: SiteCredentialVault): Promise<void> {
    const svc = this.getDshCredentials();
    if (svc === undefined) {
      await this.standaloneStore.writeVault(siteId, vault);
      return;
    }
    const key = recordKeyForSite(siteId);
    if (vault.accounts.length === 0) {
      await svc.deleteRecord(key);
      return;
    }
    await svc.modifyRecord(
      key,
      async (): Promise<GrantRecord> => ({
        kind: 'grant',
        payload: vault,
      }),
    );
  }

  async updateVault(
    siteId: SiteId,
    mutate: (current: SiteCredentialVault | undefined) => Promise<SiteCredentialVault | undefined>,
  ): Promise<SiteCredentialVault | undefined> {
    const svc = this.getDshCredentials();
    if (svc === undefined) {
      return this.standaloneStore.updateVault(siteId, mutate);
    }
    const key = recordKeyForSite(siteId);
    let result: SiteCredentialVault | undefined;
    let shouldDelete = false;
    await svc.modifyRecord(
      key,
      async (existing: CredentialRecord | undefined): Promise<GrantRecord | undefined> => {
        const current =
          existing !== undefined && existing.kind === 'grant' && existing.payload !== undefined
            ? normalizeSiteVault(existing.payload, siteId)
            : undefined;
        const normalizedCurrent =
          current !== undefined && current.accounts.length > 0 ? current : undefined;
        const next = await mutate(normalizedCurrent);
        if (next === undefined) {
          result = normalizedCurrent;
          return undefined;
        }
        if (next.accounts.length === 0) {
          shouldDelete = true;
          result = undefined;
          return undefined;
        }
        result = next;
        return { kind: 'grant', payload: next };
      },
    );
    if (shouldDelete) {
      await svc.deleteRecord(key);
    }
    return result;
  }

  async read(siteId: SiteId): Promise<StoredCredential | undefined> {
    const vault = await this.readVault(siteId);
    return activeAccountOf(vault)?.credential;
  }

  async write(siteId: SiteId, credential: StoredCredential): Promise<void> {
    await this.updateVault(siteId, async (current) => {
      if (!current || current.accounts.length === 0) {
        return singleCredentialVault(siteId, credential);
      }
      return upsertAccountInVault(current, siteId, credential, {
        mode: 'add',
        activate: true,
      }).vault;
    });
  }

  async update(
    siteId: SiteId,
    mutate: (current: StoredCredential | undefined) => Promise<StoredCredential | undefined>,
  ): Promise<StoredCredential | undefined> {
    const updated = await this.updateVault(siteId, async (current) => {
      const active = activeAccountOf(current);
      const next = await mutate(active?.credential);
      if (next === undefined) return undefined;
      if (!current || !active) {
        return singleCredentialVault(siteId, next);
      }
      return {
        ...current,
        accounts: current.accounts.map((entry) =>
          entry.id === active.id ? { ...entry, credential: next } : entry,
        ),
      };
    });
    return activeAccountOf(updated)?.credential;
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
