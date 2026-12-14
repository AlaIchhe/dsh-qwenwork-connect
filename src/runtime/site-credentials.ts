/** Site-scoped credential refresh and account identity enrichment. */
import {
  type AccountIdentitySnapshot,
  fetchAccountIdentity,
} from '../protocol/account/account-api.js';
import {
  type CredentialStore,
  computeRefreshSkewMs,
  getOrCreateMachineId,
  isTokenExpired,
  resolveGatewayOrigin,
  type StoredCredential,
} from '../protocol/auth/credentials.js';
import {
  fetchAuthIdentities,
  type SwitchIdentityTarget,
  switchAuthIdentity,
} from '../protocol/auth/identities.js';
import { exchangePersonalAccessToken } from '../protocol/auth/pat-exchange.js';
import { refreshDeviceToken } from '../protocol/auth/token-refresh.js';
import { QwenError, QwenErrorCode, redactSecrets } from '../protocol/errors.js';
import type { FetchLike } from '../protocol/request.js';
import type { IdentityItem } from '../shared/contracts.js';
import type { LoggerLike } from '../shared/logger.js';
import { type SiteId, siteOf } from '../shared/sites.js';
import type { SiteTransport } from './transport.js';

const PROACTIVE_REFRESH_RETRY_COOLDOWN_MS = 5 * 60 * 1000;

export class SiteCredentials {
  private refreshInflight: Promise<StoredCredential> | null = null;
  private proactiveRefreshCooldownUntil = 0;
  readonly site;

  constructor(
    readonly siteId: SiteId,
    readonly store: CredentialStore,
    private readonly transport: SiteTransport,
    private readonly requestTimeoutMs?: number,
    private readonly logger?: LoggerLike,
  ) {
    this.site = siteOf(siteId);
  }

  reset(): void {
    this.refreshInflight = null;
    this.proactiveRefreshCooldownUntil = 0;
  }

  fetchAt(endpoint: string): FetchLike {
    return this.transport.forEndpoint(endpoint);
  }

  gateway(cred: StoredCredential) {
    const endpoint = resolveGatewayOrigin(cred, this.siteId);
    return {
      siteId: this.siteId,
      endpoint,
      token: cred.token,
      fetchImpl: this.transport.forEndpoint(endpoint),
      timeoutMs: this.requestTimeoutMs,
    };
  }

  private auth(credential: StoredCredential) {
    const endpoint = resolveGatewayOrigin(credential, this.siteId);
    return {
      siteId: this.siteId,
      endpoint,
      credential,
      fetchImpl: this.transport.forEndpoint(endpoint),
      timeoutMs: this.requestTimeoutMs,
    };
  }

  async hasCredential(): Promise<boolean> {
    try {
      const cred = await this.store.read(this.siteId);
      return cred !== undefined && cred.token !== '';
    } catch {
      return false;
    }
  }

  async getValidCredential(
    opts: { forceRefresh?: boolean; now?: number } = {},
  ): Promise<StoredCredential> {
    const current = await this.store.read(this.siteId);
    if (current === undefined) {
      throw new QwenError(
        QwenErrorCode.CREDENTIALS_MISSING,
        `未找到 ${this.site.label} 登录凭据。`,
      );
    }

    const now = opts.now ?? Date.now();
    const skewMs = computeRefreshSkewMs(current);
    if (!opts.forceRefresh && !isTokenExpired(current, skewMs, now)) {
      return current;
    }
    if (
      !opts.forceRefresh &&
      !isTokenExpired(current, 60_000, now) &&
      now < this.proactiveRefreshCooldownUntil
    ) {
      return current;
    }

    if (this.refreshInflight !== null) {
      return this.refreshInflight;
    }

    const run = this.refreshSerialized(now, opts.forceRefresh === true)
      .then((updated) => {
        if (this.refreshInflight === run) this.proactiveRefreshCooldownUntil = 0;
        return updated;
      })
      .catch((error) => {
        if (
          this.refreshInflight === run &&
          !opts.forceRefresh &&
          !isTokenExpired(current, 60_000, now) &&
          error instanceof QwenError &&
          (error.code === QwenErrorCode.REFRESH_NETWORK ||
            error.code === QwenErrorCode.REFRESH_REJECTED)
        ) {
          this.proactiveRefreshCooldownUntil = now + PROACTIVE_REFRESH_RETRY_COOLDOWN_MS;
          this.logger?.warn?.(
            `dsh-qwenwork-connect: 提前续期失败（${this.siteId}，将暂用尚在有效期内的当前凭据并稍后重试）：${redactSecrets(error)}`,
          );
          return current;
        }
        throw error;
      });
    this.refreshInflight = run;
    const clear = () => {
      if (this.refreshInflight === run) this.refreshInflight = null;
    };
    run.then(clear, clear);
    return run;
  }

  async listIdentities(signal?: AbortSignal): Promise<IdentityItem[]> {
    const cred = await this.getValidCredential();
    return fetchAuthIdentities({ ...this.auth(cred), signal });
  }

  async switchIdentity(
    target: SwitchIdentityTarget,
    signal?: AbortSignal,
  ): Promise<StoredCredential> {
    const cred = await this.getValidCredential();
    return switchAuthIdentity({ ...this.auth(cred), target, signal });
  }

  async exchangePat(personalToken: string, machineIdPath?: string, signal?: AbortSignal) {
    const machineId = await getOrCreateMachineId(machineIdPath);
    signal?.throwIfAborted();
    return exchangePersonalAccessToken({
      siteId: this.siteId,
      personalToken,
      machineId,
      fetchImpl: this.transport.forEndpoint(this.site.gateway),
      timeoutMs: this.requestTimeoutMs,
      signal,
    });
  }

  private async resolveMissingTeamId(
    credential: StoredCredential,
    signal?: AbortSignal,
  ): Promise<AccountIdentitySnapshot | null> {
    try {
      const identity = await fetchAccountIdentity({ ...this.gateway(credential), signal });
      if (identity.teamId !== null || !identity.isBiz) {
        return identity;
      }
    } catch {
      /* fallback to identities directory below */
    }

    try {
      const identities = await fetchAuthIdentities({ ...this.auth(credential), signal });
      const matched =
        identities.find((item) => item.current && item.teamId !== null) ??
        identities.find(
          (item) =>
            item.target === 'biz' &&
            item.teamId !== null &&
            (credential.user.organizationId === null ||
              item.orgId === credential.user.organizationId) &&
            (credential.user.id === null || item.userId === credential.user.id),
        );
      if (matched !== undefined) {
        return {
          isBiz: matched.target === 'biz',
          organizationId: matched.orgId,
          teamId: matched.teamId,
        };
      }
    } catch {
      /* non-fatal; buildRefreshRequestBody will safely omit target/team_id */
    }
    return null;
  }

  async persistAccountIdentity(
    expectedToken: string,
    identity: AccountIdentitySnapshot,
  ): Promise<StoredCredential | undefined> {
    return this.store.update(this.siteId, async (stored) => {
      if (stored === undefined || stored.token !== expectedToken) return undefined;
      const nextTarget = identity.isBiz ? 'biz' : 'c';
      const nextOrgId = identity.organizationId ?? stored.user.organizationId;
      const nextTeamId = identity.teamId ?? stored.user.teamId;
      if (
        stored.accountTarget === nextTarget &&
        stored.user.organizationId === nextOrgId &&
        stored.user.teamId === nextTeamId
      ) {
        return undefined;
      }
      return {
        ...stored,
        accountTarget: nextTarget,
        user: {
          ...stored.user,
          organizationId: nextOrgId,
          teamId: nextTeamId,
        },
      };
    });
  }

  async backfillCredentialIdentity(
    credential: StoredCredential,
    signal?: AbortSignal,
  ): Promise<StoredCredential> {
    if (credential.accountTarget !== 'biz' || credential.user.teamId !== null) {
      return credential;
    }
    const resolved = await this.resolveMissingTeamId(credential, signal);
    if (resolved === null) return credential;
    const persisted = await this.persistAccountIdentity(credential.token, resolved).catch(
      () => undefined,
    );
    return persisted ?? credential;
  }

  private async refreshSerialized(now: number, force: boolean): Promise<StoredCredential> {
    const updated = await this.store.update(this.siteId, async (current) => {
      if (current === undefined) {
        throw new QwenError(
          QwenErrorCode.CREDENTIALS_MISSING,
          `未找到 ${this.site.label} 登录凭据。`,
        );
      }
      if (!force && !isTokenExpired(current, computeRefreshSkewMs(current), now)) {
        return undefined;
      }
      if (!current.refreshToken) {
        throw new QwenError(
          QwenErrorCode.TOKEN_EXPIRED_NO_REFRESH,
          '登录已过期且凭据中缺少 refresh token。',
        );
      }

      let effective = current;
      if (
        effective.accountTarget === 'biz' &&
        !effective.user.teamId &&
        !isTokenExpired(effective, 5_000, now)
      ) {
        const resolved = await this.resolveMissingTeamId(effective);
        if (resolved !== null) {
          effective = {
            ...effective,
            accountTarget: resolved.isBiz ? 'biz' : 'c',
            user: {
              ...effective.user,
              organizationId: resolved.organizationId ?? effective.user.organizationId,
              teamId: resolved.teamId ?? effective.user.teamId,
            },
          };
        }
      }

      const refreshed = await refreshDeviceToken({
        ...this.auth(effective),
        now,
      });
      const rotatedRefresh =
        refreshed.refreshToken !== null && refreshed.refreshToken !== effective.refreshToken;
      const nextRefreshExpiresAt =
        refreshed.refreshTokenExpiresAt !== null
          ? refreshed.refreshTokenExpiresAt
          : rotatedRefresh
            ? null
            : effective.refreshTokenExpiresAt;
      return {
        ...effective,
        token: refreshed.token,
        refreshToken: refreshed.refreshToken ?? effective.refreshToken,
        expiresAt: refreshed.expiresAt,
        refreshTokenExpiresAt: nextRefreshExpiresAt,
      };
    });

    if (updated === undefined) {
      throw new QwenError(
        QwenErrorCode.CREDENTIALS_MISSING,
        `未找到 ${this.site.label} 登录凭据。`,
      );
    }
    return updated;
  }
}
