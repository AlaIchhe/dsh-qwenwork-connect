/**
 * Credential domain model, JWT parsing, identity scope key derivation,
 * and FileCredentialStore.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { type SiteId, siteOf } from '../../shared/sites.js';
import { QwenError, QwenErrorCode } from '../errors.js';
import { asNonEmptyString, normalizeTimestampIso, numericTimestampMs } from '../http.js';

export const CREDENTIAL_SCHEMA_VERSION = 3;
export const CREDENTIAL_VAULT_SCHEMA_VERSION = 4;

const ACCOUNT_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const MAX_ACCOUNT_ALIAS_CODE_POINTS = 60;

export type AccountTarget = 'c' | 'biz';

export interface CredentialUser {
  readonly id: string | null;
  readonly name: string | null;
  readonly username: string | null;
  readonly email: string | null;
  readonly organizationId: string | null;
  readonly teamId: string | null;
  readonly dataPolicyAgreed: boolean;
}

export interface StoredCredential {
  readonly schemaVersion: number;
  readonly siteId: SiteId;
  readonly token: string;
  readonly refreshToken: string;
  readonly expiresAt: string | null;
  readonly refreshTokenExpiresAt: string | null;
  readonly loginDeviceId: string;
  readonly loginMethod: 'device-flow' | 'pat' | 'identity-switch';
  readonly accountTarget: AccountTarget;
  readonly gatewayOrigin?: string;
  readonly user: CredentialUser;
}

export interface StoredAccountEntry {
  readonly id: string;
  readonly alias?: string;
  readonly createdAt: number;
  readonly credential: StoredCredential;
}

export interface SiteCredentialVault {
  readonly schemaVersion: typeof CREDENTIAL_VAULT_SCHEMA_VERSION;
  readonly siteId: SiteId;
  readonly activeAccountId: string | null;
  readonly accounts: readonly StoredAccountEntry[];
}

export interface CredentialStore {
  read(siteId: SiteId): Promise<StoredCredential | undefined>;
  write(siteId: SiteId, credential: StoredCredential): Promise<void>;
  update(
    siteId: SiteId,
    mutate: (current: StoredCredential | undefined) => Promise<StoredCredential | undefined>,
  ): Promise<StoredCredential | undefined>;
  clear(siteId: SiteId): Promise<boolean>;
}

export interface CredentialVaultStore extends CredentialStore {
  readVault(siteId: SiteId): Promise<SiteCredentialVault | undefined>;
  writeVault(siteId: SiteId, vault: SiteCredentialVault): Promise<void>;
  updateVault(
    siteId: SiteId,
    mutate: (current: SiteCredentialVault | undefined) => Promise<SiteCredentialVault | undefined>,
  ): Promise<SiteCredentialVault | undefined>;
}

export function isValidAccountId(value: unknown): value is string {
  return typeof value === 'string' && ACCOUNT_ID_PATTERN.test(value);
}

export function generateAccountId(): string {
  return `acc-${crypto.randomBytes(4).toString('hex')}`;
}

export function legacyAccountIdFor(siteId: SiteId, credential: StoredCredential): string {
  const anchor = credential.user.id ?? credential.token.slice(0, 16);
  const hash = crypto
    .createHash('sha256')
    .update(`legacy-v3:${siteId}:${anchor}`)
    .digest('hex')
    .slice(0, 8);
  return `acc-${hash}`;
}

export function normalizeAccountAlias(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const withoutControl = Array.from(value, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code <= 0x1f || code === 0x7f ? ' ' : ch;
  }).join('');
  const cleaned = withoutControl.replace(/\s+/g, ' ').trim();
  if (cleaned === '') return undefined;
  return Array.from(cleaned).slice(0, MAX_ACCOUNT_ALIAS_CODE_POINTS).join('');
}

export function isCredentialVaultStore(store: CredentialStore): store is CredentialVaultStore {
  const candidate = store as Partial<CredentialVaultStore>;
  return (
    typeof candidate.readVault === 'function' &&
    typeof candidate.writeVault === 'function' &&
    typeof candidate.updateVault === 'function'
  );
}

export function activeAccountOf(
  vault: SiteCredentialVault | undefined,
): StoredAccountEntry | undefined {
  if (!vault || vault.accounts.length === 0) return undefined;
  if (vault.activeAccountId !== null) {
    const matched = vault.accounts.find((entry) => entry.id === vault.activeAccountId);
    if (matched) return matched;
  }
  return vault.accounts[0];
}

export function findAccountInVault(
  vault: SiteCredentialVault | undefined,
  selector?: string,
): StoredAccountEntry | undefined {
  if (!vault || vault.accounts.length === 0) return undefined;
  const trimmed = selector?.trim();
  if (!trimmed) return activeAccountOf(vault);
  const byId = vault.accounts.find((entry) => entry.id === trimmed);
  if (byId) return byId;
  const lowered = trimmed.toLowerCase();
  return vault.accounts.find((entry) => entry.alias?.toLowerCase() === lowered);
}

export function matchAccountByIdentity(
  accounts: readonly StoredAccountEntry[],
  credential: StoredCredential,
  siteId: SiteId,
): StoredAccountEntry | undefined {
  const userId = credential.user.id;
  if (userId === null) return undefined;
  const origin = resolveGatewayOrigin(credential, siteId);
  return accounts.find(
    (entry) =>
      entry.credential.user.id === userId &&
      resolveGatewayOrigin(entry.credential, siteId) === origin,
  );
}

export function singleCredentialVault(
  siteId: SiteId,
  credential: StoredCredential,
  opts: { readonly id?: string; readonly alias?: string; readonly createdAt?: number } = {},
): SiteCredentialVault {
  const id =
    opts.id && isValidAccountId(opts.id) ? opts.id : legacyAccountIdFor(siteId, credential);
  const alias = normalizeAccountAlias(opts.alias);
  return {
    schemaVersion: CREDENTIAL_VAULT_SCHEMA_VERSION,
    siteId,
    activeAccountId: id,
    accounts: [
      {
        id,
        ...(alias !== undefined ? { alias } : {}),
        createdAt: opts.createdAt ?? Date.now(),
        credential,
      },
    ],
  };
}

export function normalizeSiteVault(raw: unknown, siteId: SiteId): SiteCredentialVault {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '凭据内容不是合法对象。');
  }
  const rec = raw as Record<string, unknown>;
  const isVaultShape =
    rec.schemaVersion === CREDENTIAL_VAULT_SCHEMA_VERSION || Array.isArray(rec.accounts);
  if (!isVaultShape) {
    const legacy = normalizeCredential(raw, siteId);
    return singleCredentialVault(siteId, legacy, { createdAt: 0 });
  }
  if (!Array.isArray(rec.accounts)) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '多账号凭据缺少 accounts 数组。');
  }

  const seen = new Set<string>();
  const accounts: StoredAccountEntry[] = [];
  for (const row of rec.accounts) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '多账号凭据包含非法条目。');
    }
    const item = row as Record<string, unknown>;
    const credential = normalizeCredential(item.credential, siteId);
    const id = isValidAccountId(item.id) ? item.id : legacyAccountIdFor(siteId, credential);
    if (seen.has(id)) continue;
    seen.add(id);
    const alias = normalizeAccountAlias(item.alias);
    const createdAt =
      typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : 0;
    accounts.push({
      id,
      ...(alias !== undefined ? { alias } : {}),
      createdAt,
      credential,
    });
  }

  const rawActive = typeof rec.activeAccountId === 'string' ? rec.activeAccountId : null;
  const activeAccountId =
    rawActive !== null && accounts.some((entry) => entry.id === rawActive)
      ? rawActive
      : (accounts[0]?.id ?? null);

  return {
    schemaVersion: CREDENTIAL_VAULT_SCHEMA_VERSION,
    siteId,
    activeAccountId,
    accounts,
  };
}

export function upsertAccountInVault(
  current: SiteCredentialVault | undefined,
  siteId: SiteId,
  credential: StoredCredential,
  opts: {
    readonly mode?: 'add' | 'relogin';
    readonly targetAccountId?: string;
    readonly alias?: string;
    readonly activate?: boolean;
    readonly now?: number;
  } = {},
): { readonly vault: SiteCredentialVault; readonly entry: StoredAccountEntry } {
  const mode = opts.mode ?? 'add';
  const now = opts.now ?? Date.now();
  const existing = current?.accounts ?? [];
  const nextAlias = normalizeAccountAlias(opts.alias);

  let target: StoredAccountEntry | undefined;
  if (mode === 'relogin') {
    if (!opts.targetAccountId || !isValidAccountId(opts.targetAccountId)) {
      throw new QwenError(QwenErrorCode.API_ERROR, '重新登录必须指定有效的目标账号 ID。');
    }
    target = existing.find((entry) => entry.id === opts.targetAccountId);
    if (!target) {
      throw new QwenError(QwenErrorCode.CREDENTIALS_MISSING, '目标账号不存在或已被移除。');
    }
    // Browser authorization may silently pick a different signed-in user. Never
    // replace a saved identity (or another account) on an unverified relogin.
    if (!matchAccountByIdentity([target], credential, siteId)) {
      throw new QwenError(
        QwenErrorCode.API_ERROR,
        '无法确认授权账号与目标账号一致，未更改凭据。请使用原账号重新登录，或选择添加账号。',
      );
    }
  } else {
    target = matchAccountByIdentity(existing, credential, siteId);
  }

  const accounts: StoredAccountEntry[] = [];
  let savedEntry: StoredAccountEntry;

  if (target) {
    const resolvedAlias = nextAlias ?? target.alias;
    savedEntry = {
      id: target.id,
      ...(resolvedAlias !== undefined ? { alias: resolvedAlias } : {}),
      createdAt: target.createdAt || now,
      credential,
    };
    for (const row of existing) {
      accounts.push(row.id === target.id ? savedEntry : row);
    }
  } else {
    let id = generateAccountId();
    while (existing.some((row) => row.id === id)) {
      id = generateAccountId();
    }
    savedEntry = {
      id,
      ...(nextAlias !== undefined ? { alias: nextAlias } : {}),
      createdAt: now,
      credential,
    };
    accounts.push(...existing, savedEntry);
  }

  const currentActive =
    current?.activeAccountId && accounts.some((row) => row.id === current.activeAccountId)
      ? current.activeAccountId
      : null;
  const shouldActivate = opts.activate ?? (mode === 'add' || currentActive === null);
  const activeAccountId = shouldActivate ? savedEntry.id : (currentActive ?? savedEntry.id);

  return {
    vault: {
      schemaVersion: CREDENTIAL_VAULT_SCHEMA_VERSION,
      siteId,
      activeAccountId,
      accounts,
    },
    entry: savedEntry,
  };
}

export function activateAccountInVault(
  current: SiteCredentialVault | undefined,
  accountId: string,
): SiteCredentialVault {
  if (!current?.accounts.some((entry) => entry.id === accountId)) {
    throw new QwenError(QwenErrorCode.CREDENTIALS_MISSING, '目标账号不存在或已被移除。');
  }
  return {
    ...current,
    activeAccountId: accountId,
  };
}

export function renameAccountInVault(
  current: SiteCredentialVault | undefined,
  accountId: string,
  alias: string | undefined,
): { readonly vault: SiteCredentialVault; readonly entry: StoredAccountEntry } {
  if (!current?.accounts.some((entry) => entry.id === accountId)) {
    throw new QwenError(QwenErrorCode.CREDENTIALS_MISSING, '目标账号不存在或已被移除。');
  }
  const normalized = normalizeAccountAlias(alias);
  let updated: StoredAccountEntry | undefined;
  const accounts = current.accounts.map((entry) => {
    if (entry.id !== accountId) return entry;
    updated = {
      id: entry.id,
      ...(normalized !== undefined ? { alias: normalized } : {}),
      createdAt: entry.createdAt,
      credential: entry.credential,
    };
    return updated;
  });
  return {
    vault: { ...current, accounts },
    entry: updated!,
  };
}

export function removeAccountInVault(
  current: SiteCredentialVault | undefined,
  accountId?: string,
): {
  readonly vault: SiteCredentialVault | undefined;
  readonly removedId: string | null;
  readonly removed: boolean;
} {
  if (!current || current.accounts.length === 0) {
    return { vault: current, removedId: null, removed: false };
  }
  const targetId = accountId ?? activeAccountOf(current)?.id ?? null;
  if (!targetId || !current.accounts.some((entry) => entry.id === targetId)) {
    return { vault: current, removedId: null, removed: false };
  }
  const remaining = current.accounts.filter((entry) => entry.id !== targetId);
  if (remaining.length === 0) {
    return {
      vault: {
        schemaVersion: CREDENTIAL_VAULT_SCHEMA_VERSION,
        siteId: current.siteId,
        activeAccountId: null,
        accounts: [],
      },
      removedId: targetId,
      removed: true,
    };
  }
  const nextActive =
    current.activeAccountId !== null &&
    current.activeAccountId !== targetId &&
    remaining.some((entry) => entry.id === current.activeAccountId)
      ? current.activeAccountId
      : remaining[0]!.id;
  return {
    vault: {
      ...current,
      activeAccountId: nextActive,
      accounts: remaining,
    },
    removedId: targetId,
    removed: true,
  };
}

export function asCredentialVaultStore(store: CredentialStore): CredentialVaultStore {
  if (isCredentialVaultStore(store)) return store;
  return {
    read: (siteId) => store.read(siteId),
    write: (siteId, credential) => store.write(siteId, credential),
    update: (siteId, mutate) => store.update(siteId, mutate),
    clear: (siteId) => store.clear(siteId),
    async readVault(siteId) {
      const cred = await store.read(siteId);
      return cred ? singleCredentialVault(siteId, cred, { createdAt: 0 }) : undefined;
    },
    async writeVault(siteId, vault) {
      const active = activeAccountOf(vault);
      if (!active) {
        await store.clear(siteId);
        return;
      }
      await store.write(siteId, active.credential);
    },
    async updateVault(siteId, mutate) {
      let nextVault: SiteCredentialVault | undefined;
      let cleared = false;
      const updated = await store.update(siteId, async (current) => {
        const currentVault = current
          ? singleCredentialVault(siteId, current, { createdAt: 0 })
          : undefined;
        const mutated = await mutate(currentVault);
        if (mutated === undefined) {
          nextVault = currentVault;
          return undefined;
        }
        nextVault = mutated;
        const active = activeAccountOf(mutated);
        if (!active) {
          cleared = true;
          return undefined;
        }
        return active.credential;
      });
      if (cleared) {
        await store.clear(siteId);
        return nextVault;
      }
      if (nextVault !== undefined) return nextVault;
      return updated ? singleCredentialVault(siteId, updated, { createdAt: 0 }) : undefined;
    },
  };
}

const DEFAULT_MIN_REFRESH_SKEW_MS = 60_000;
const MAX_PROACTIVE_REFRESH_SKEW_MS = 48 * 60 * 60 * 1000;
const PROACTIVE_REFRESH_FRACTION = 0.3;

export function resolveSiteCredentialPath(
  siteId: SiteId,
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
): string {
  if (typeof explicit === 'string' && explicit !== '') return explicit;
  const site = siteOf(siteId);
  const fromEnv = env[site.envCredentialFile];
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim();
  return path.join(homeDir, '.dsh', site.credentialFile);
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmpPath, content, { mode: 0o600 });
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

export async function getOrCreateMachineId(
  filePath = path.join(os.homedir(), '.dsh', 'qwenwork-machine-id'),
): Promise<string> {
  try {
    const existing = (await fs.readFile(filePath, 'utf8')).trim();
    if (existing.length > 0) return existing;
  } catch (error) {
    if (!isEnoent(error)) throw error;
  }
  const id = crypto.randomUUID();
  await writeFileAtomic(filePath, id);
  return id;
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  if (typeof token !== 'string' || token === '') return null;
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function resolveGatewayOrigin(credential: StoredCredential, siteId: SiteId): string {
  if (typeof credential.gatewayOrigin === 'string' && credential.gatewayOrigin.trim() !== '') {
    return credential.gatewayOrigin.trim().replace(/\/+$/, '');
  }
  const claims = decodeJwtPayload(credential.token);
  const iss = asNonEmptyString(claims?.iss);
  if (iss !== null) {
    try {
      const parsed = new URL(iss);
      if (parsed.protocol === 'https:') {
        return parsed.origin;
      }
    } catch {
      /* non-URL iss claim */
    }
  }
  return siteOf(siteId).gateway;
}

/**
 * QwenWork identity scope key:
 * `v2:[authority, kind, userId, orgId]`
 */
export function deriveIdentityScopeKey(
  credential: StoredCredential,
  gatewayOrigin: string,
): string {
  return `v2:${JSON.stringify([
    gatewayOrigin,
    credential.accountTarget,
    credential.user.id ?? '',
    credential.user.organizationId ?? '',
  ])}`;
}

export function isTokenExpired(
  credential: Pick<StoredCredential, 'expiresAt'>,
  skewMs = DEFAULT_MIN_REFRESH_SKEW_MS,
  now = Date.now(),
): boolean {
  if (!credential.expiresAt) return false;
  const ts = Date.parse(credential.expiresAt);
  if (Number.isNaN(ts)) return false;
  return ts - skewMs <= now;
}

export function computeRefreshSkewMs(
  credential: Pick<StoredCredential, 'expiresAt'> & { readonly token?: string },
  minSkewMs = DEFAULT_MIN_REFRESH_SKEW_MS,
): number {
  const claims = typeof credential.token === 'string' ? decodeJwtPayload(credential.token) : null;
  const iatMs = numericTimestampMs(claims?.iat);
  const expMs =
    numericTimestampMs(claims?.exp) ??
    (credential.expiresAt ? Date.parse(credential.expiresAt) : Number.NaN);
  if (iatMs === null || !Number.isFinite(expMs) || expMs <= iatMs) {
    return minSkewMs;
  }
  const lifetimeMs = expMs - iatMs;
  const proactiveMs = Math.floor(lifetimeMs * PROACTIVE_REFRESH_FRACTION);
  return Math.max(minSkewMs, Math.min(MAX_PROACTIVE_REFRESH_SKEW_MS, proactiveMs));
}

export function normalizeCredential(raw: unknown, siteId: SiteId): StoredCredential {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '凭据内容不是合法对象。');
  }
  const rec = raw as Record<string, unknown>;
  const token = asNonEmptyString(rec.token);
  if (token === null) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '凭据缺少 token 字段。');
  }

  const refreshToken = typeof rec.refreshToken === 'string' ? rec.refreshToken : '';
  const claims = decodeJwtPayload(token) ?? {};
  const rawUser =
    typeof rec.user === 'object' && rec.user !== null && !Array.isArray(rec.user)
      ? (rec.user as Record<string, unknown>)
      : {};

  const organizationId =
    asNonEmptyString(rawUser.organizationId) ??
    asNonEmptyString(rawUser.organization_id) ??
    asNonEmptyString(claims.biz_org_id) ??
    asNonEmptyString(claims.org_id) ??
    null;

  const teamId =
    asNonEmptyString(rawUser.teamId) ??
    asNonEmptyString(rawUser.team_id) ??
    asNonEmptyString(claims.team_id) ??
    null;

  const explicitTarget =
    rec.accountTarget === 'biz' || rec.accountTarget === 'c' ? rec.accountTarget : undefined;
  const accountTarget: AccountTarget =
    explicitTarget ?? (organizationId !== null || teamId !== null ? 'biz' : 'c');

  const rawMethod = rec.loginMethod;
  const loginMethod: StoredCredential['loginMethod'] =
    rawMethod === 'pat' || rawMethod === 'identity-switch' ? rawMethod : 'device-flow';

  const gatewayOrigin = asNonEmptyString(rec.gatewayOrigin) ?? undefined;

  return {
    schemaVersion: CREDENTIAL_SCHEMA_VERSION,
    siteId,
    token,
    refreshToken,
    expiresAt: normalizeTimestampIso(rec.expiresAt ?? claims.exp),
    refreshTokenExpiresAt: normalizeTimestampIso(rec.refreshTokenExpiresAt),
    loginDeviceId: asNonEmptyString(rec.loginDeviceId) ?? '',
    loginMethod,
    accountTarget,
    ...(gatewayOrigin !== undefined ? { gatewayOrigin } : {}),
    user: {
      id:
        asNonEmptyString(rawUser.id) ??
        asNonEmptyString(claims.user_id) ??
        asNonEmptyString(claims.sub) ??
        null,
      name: asNonEmptyString(rawUser.name) ?? asNonEmptyString(claims.username) ?? null,
      username: asNonEmptyString(rawUser.username) ?? asNonEmptyString(claims.username) ?? null,
      email: asNonEmptyString(rawUser.email) ?? asNonEmptyString(claims.email) ?? null,
      organizationId,
      teamId,
      dataPolicyAgreed: rawUser.dataPolicyAgreed !== false,
    },
  };
}

export interface FileCredentialStoreOptions {
  readonly pathForSite?: (siteId: SiteId) => string;
}

export class FileCredentialStore implements CredentialVaultStore {
  private readonly pathForSite: (siteId: SiteId) => string;
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(options: FileCredentialStoreOptions = {}) {
    this.pathForSite = options.pathForSite ?? ((siteId) => resolveSiteCredentialPath(siteId));
  }

  async readVault(siteId: SiteId): Promise<SiteCredentialVault | undefined> {
    const filePath = this.pathForSite(siteId);
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      if (isEnoent(error)) return undefined;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '本机凭据文件不是合法 JSON。', {
        cause: error,
      });
    }
    const vault = normalizeSiteVault(parsed, siteId);
    return vault.accounts.length > 0 ? vault : undefined;
  }

  async writeVault(siteId: SiteId, vault: SiteCredentialVault): Promise<void> {
    await this.runSerialized(siteId, async () => {
      const filePath = this.pathForSite(siteId);
      if (vault.accounts.length === 0) {
        try {
          await fs.unlink(filePath);
        } catch (error) {
          if (!isEnoent(error)) throw error;
        }
        return;
      }
      await writeFileAtomic(filePath, `${JSON.stringify(vault, null, 2)}\n`);
    });
  }

  async updateVault(
    siteId: SiteId,
    mutate: (current: SiteCredentialVault | undefined) => Promise<SiteCredentialVault | undefined>,
  ): Promise<SiteCredentialVault | undefined> {
    return this.runSerialized(siteId, async () => {
      const current = await this.readVault(siteId);
      const next = await mutate(current);
      if (next === undefined) return current;
      const filePath = this.pathForSite(siteId);
      if (next.accounts.length === 0) {
        try {
          await fs.unlink(filePath);
        } catch (error) {
          if (!isEnoent(error)) throw error;
        }
        return undefined;
      }
      await writeFileAtomic(filePath, `${JSON.stringify(next, null, 2)}\n`);
      return next;
    });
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
    return this.runSerialized(siteId, async () => {
      const filePath = this.pathForSite(siteId);
      try {
        await fs.unlink(filePath);
        return true;
      } catch (error) {
        if (isEnoent(error)) return false;
        throw error;
      }
    });
  }

  private runSerialized<T>(siteId: SiteId, task: () => Promise<T>): Promise<T> {
    const key = this.pathForSite(siteId);
    const prev = this.queues.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(task);
    this.queues.set(key, run);
    const cleanup = () => {
      if (this.queues.get(key) === run) this.queues.delete(key);
    };
    // The original promise carries the rejection to the caller, not a detached finally().
    void run.then(cleanup, cleanup);
    return run;
  }
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}
