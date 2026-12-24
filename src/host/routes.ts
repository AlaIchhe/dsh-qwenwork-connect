/**
 * Declarative local HTTP routes for the browser settings panel & composer quota pill.
 * Delegates request authorization strictly to DSH WebServer (`webserver/authorize` peer)
 * and requires an authenticated `owner` principal.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { isValidAccountId } from '../protocol/auth/credentials.js';
import { isQwenError, redactSecrets } from '../protocol/errors.js';
import { nextRawConfig } from '../runtime/model-preferences.js';
import type { SiteRuntime } from '../runtime/site-runtime.js';
import {
  ACCOUNTS_ACTIVATE_PATH,
  ACCOUNTS_PATH,
  ACCOUNTS_REMOVE_PATH,
  ACCOUNTS_RENAME_PATH,
  type AccountLoginMode,
  BILLING_TURN_PATH,
  DATA_POLICY_PATH,
  IDENTITIES_PATH,
  IDENTITIES_SWITCH_PATH,
  LOGIN_CANCEL_PATH,
  LOGIN_PAT_PATH,
  LOGIN_START_PATH,
  LOGIN_STATUS_PATH,
  LOGOUT_PATH,
  MODELS_TOGGLE_PATH,
  PING_PATH,
  ROUTE_PREFIX,
  SETTINGS_PATH,
  STATUS_PATH,
  siteFromRequestUrl,
} from '../shared/contracts.js';
import { normalizeSiteId, SITE_CN, type SiteId } from '../shared/sites.js';
import { type BillingLedgerDeps, readTurnBilling } from './billing-ledger.js';
import {
  nextSettingsRawConfig,
  readPluginConfig,
  settingsSnapshotOf,
  validateSettingsPatch,
} from './config.js';
import type {
  HostContext,
  LoggerLike,
  OptionalConfigEditorService,
  OptionalPeerScope,
  OptionalWebServer,
} from './dsh-services.js';

const MAX_BODY_BYTES = 8192;
const READ_BODY_TIMEOUT_MS = 10_000;

/** Throw from the editor callback so an invalid candidate is never committed. */
class InvalidConfigChange extends Error {
  constructor(
    readonly code: 'invalid-settings',
    hint: string,
  ) {
    super(hint);
  }
}

export interface PluginRoutesDeps {
  readonly rootCtx: HostContext;
  readonly rawConfig: unknown;
  readonly runtimes: ReadonlyMap<SiteId, SiteRuntime>;
  readonly onModelsChanged?: (siteId: SiteId) => void;
  readonly billing?: Pick<BillingLedgerDeps, 'turnHistory' | 'billingIds'>;
  readonly logger?: LoggerLike;
}

type HttpMethod = 'GET' | 'POST';

interface RouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly rawUrl: string | undefined;
  readonly siteId: SiteId;
  readonly runtime?: SiteRuntime;
  readonly signal: AbortSignal;
  readonly editConfig: (
    change: (current: Record<string, unknown>) => Record<string, unknown>,
  ) => Promise<void>;
}

interface RouteDefinition {
  readonly path: string;
  readonly requiresSite?: boolean;
  readonly handlers: Partial<Record<HttpMethod, (ctx: RouteContext) => Promise<void> | void>>;
}

function isOwnerPeer(peer: OptionalPeerScope | undefined): boolean {
  return peer?.principal?.kind === 'owner';
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendConfigError(res: ServerResponse, code: string, error: unknown): void {
  if (error instanceof InvalidConfigChange) {
    sendJson(res, 400, { error: error.code, hint: error.message });
  } else {
    sendJson(res, 400, { error: code, hint: redactSecrets(error, 200) });
  }
}

async function readJsonBody(
  req: IncomingMessage,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const succeed = (value: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const onAbort = () => {
      req.destroy();
      fail(new DOMException('request aborted', 'AbortError'));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      req.destroy();
      fail(new Error('request body timeout'));
    }, READ_BODY_TIMEOUT_MS);

    req.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        fail(new Error('request body too large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') {
        succeed({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          fail(new Error('body must be a JSON object'));
          return;
        }
        succeed(parsed as Record<string, unknown>);
      } catch {
        fail(new Error('invalid JSON body'));
      }
    });
    req.on('error', (error) => {
      fail(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

function pathnameOf(rawUrl: string | undefined): string {
  if (typeof rawUrl !== 'string' || rawUrl === '') return '/';
  const q = rawUrl.indexOf('?');
  return q === -1 ? rawUrl : rawUrl.slice(0, q);
}

function queryParam(rawUrl: string | undefined, key: string): string | null {
  if (typeof rawUrl !== 'string') return null;
  const q = rawUrl.indexOf('?');
  if (q === -1) return null;
  try {
    return new URLSearchParams(rawUrl.slice(q + 1)).get(key);
  } catch {
    return null;
  }
}

function optionalAccountId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function parseLoginMode(value: unknown): AccountLoginMode | undefined {
  if (value === undefined) return undefined;
  return value === 'add' || value === 'relogin' ? value : undefined;
}

function buildRouteTable(deps: PluginRoutesDeps): ReadonlyMap<string, RouteDefinition> {
  const routes: readonly RouteDefinition[] = [
    {
      path: SETTINGS_PATH,
      requiresSite: false,
      handlers: {
        GET: ({ res }) => {
          sendJson(res, 200, { ok: true, settings: settingsSnapshotOf(deps.rawConfig) });
        },
        POST: async ({ req, res, signal, editConfig }) => {
          try {
            const body = await readJsonBody(req, signal);
            let contextWindowChanged = false;
            let savedRaw: Record<string, unknown> | undefined;
            await editConfig((cur) => {
              const current = settingsSnapshotOf(cur);
              const validated = validateSettingsPatch(body, current);
              if (!validated.ok) throw new InvalidConfigChange('invalid-settings', validated.error);
              contextWindowChanged =
                validated.patch.contextWindowTier !== undefined &&
                validated.patch.contextWindowTier !== current.contextWindowTier;
              savedRaw = nextSettingsRawConfig(cur, validated.patch);
              return savedRaw;
            });
            if (contextWindowChanged) {
              for (const id of deps.runtimes.keys()) {
                deps.onModelsChanged?.(id);
              }
            }
            sendJson(res, 200, {
              ok: true,
              settings: settingsSnapshotOf(savedRaw ?? deps.rawConfig),
            });
          } catch (error) {
            sendConfigError(res, 'settings-save-failed', error);
          }
        },
      },
    },
    {
      path: STATUS_PATH,
      requiresSite: true,
      handlers: {
        GET: async ({ res, rawUrl, runtime, signal }) => {
          const force = queryParam(rawUrl, 'force') === '1';
          const accountId = optionalAccountId(queryParam(rawUrl, 'accountId'));
          if (accountId !== undefined && !isValidAccountId(accountId)) {
            sendJson(res, 400, { error: 'invalid-account-id', hint: '账号 ID 格式无效。' });
            return;
          }
          const status = await runtime!.buildStatusResponse(force, signal, {
            ...(accountId !== undefined ? { accountId } : {}),
          });
          sendJson(res, 200, status);
        },
      },
    },
    {
      path: ACCOUNTS_PATH,
      requiresSite: true,
      handlers: {
        GET: async ({ res, rawUrl, runtime, signal }) => {
          const force = queryParam(rawUrl, 'force') === '1';
          const result = await runtime!.listAccounts({ force, signal });
          sendJson(res, 200, result);
        },
      },
    },
    {
      path: ACCOUNTS_ACTIVATE_PATH,
      requiresSite: true,
      handlers: {
        POST: async ({ req, res, siteId, runtime, signal }) => {
          try {
            const body = await readJsonBody(req, signal);
            const accountId = optionalAccountId(body.accountId);
            if (!accountId || !isValidAccountId(accountId)) {
              sendJson(res, 400, {
                error: 'invalid-account-id',
                hint: '必须提供有效的 accountId。',
              });
              return;
            }
            const result = await runtime!.activateAccount(accountId);
            sendJson(res, 200, { ok: true, siteId, activeAccountId: result.activeAccountId });
          } catch (error) {
            const status = isQwenError(error) && error.code === 'CREDENTIALS_MISSING' ? 404 : 400;
            sendJson(res, status, {
              error: 'account-activate-failed',
              hint: redactSecrets(error, 200),
            });
          }
        },
      },
    },
    {
      path: ACCOUNTS_RENAME_PATH,
      requiresSite: true,
      handlers: {
        POST: async ({ req, res, siteId, runtime, signal }) => {
          try {
            const body = await readJsonBody(req, signal);
            const accountId = optionalAccountId(body.accountId);
            if (!accountId || !isValidAccountId(accountId)) {
              sendJson(res, 400, {
                error: 'invalid-account-id',
                hint: '必须提供有效的 accountId。',
              });
              return;
            }
            const alias = typeof body.alias === 'string' ? body.alias : undefined;
            const result = await runtime!.renameAccount(accountId, alias);
            sendJson(res, 200, {
              ok: true,
              siteId,
              accountId: result.accountId,
              ...(result.alias !== undefined ? { alias: result.alias } : {}),
            });
          } catch (error) {
            const status = isQwenError(error) && error.code === 'CREDENTIALS_MISSING' ? 404 : 400;
            sendJson(res, status, {
              error: 'account-rename-failed',
              hint: redactSecrets(error, 200),
            });
          }
        },
      },
    },
    {
      path: ACCOUNTS_REMOVE_PATH,
      requiresSite: true,
      handlers: {
        POST: async ({ req, res, siteId, runtime, signal }) => {
          try {
            const body = await readJsonBody(req, signal);
            const accountId = optionalAccountId(body.accountId);
            if (!accountId || !isValidAccountId(accountId)) {
              sendJson(res, 400, {
                error: 'invalid-account-id',
                hint: '必须提供有效的 accountId。',
              });
              return;
            }
            const result = await runtime!.removeAccount(accountId);
            sendJson(res, 200, {
              ok: true,
              siteId,
              removed: result.removed,
              removedId: result.removedId,
              activeAccountId: result.activeAccountId,
            });
          } catch (error) {
            sendJson(res, 400, {
              error: 'account-remove-failed',
              hint: redactSecrets(error, 200),
            });
          }
        },
      },
    },
    {
      path: BILLING_TURN_PATH,
      requiresSite: false,
      handlers: {
        GET: async ({ res, rawUrl }) => {
          if (deps.billing === undefined) {
            sendJson(res, 503, { error: 'billing-unavailable', hint: '按轮账单未启用。' });
            return;
          }
          if (!readPluginConfig(deps.rawConfig).billing.perTurn) {
            sendJson(res, 200, {
              ok: true,
              siteId: SITE_CN,
              sessionId: queryParam(rawUrl, 'sessionId') ?? '',
              turn: Number(queryParam(rawUrl, 'turn')),
              mergeMode: readPluginConfig(deps.rawConfig).billing.mergeMode,
              match: 'none',
              credits: 0,
              transactions: 0,
              subtaskCount: 0,
              settling: false,
              session: { credits: 0, rows: 0 },
              fetchedAt: Date.now(),
              error: { code: 'NOT_BILLED', message: '每轮积分显示已关闭。', retryable: false },
            });
            return;
          }
          const rawSite = queryParam(rawUrl, 'site');
          const startedAtMs = Number(queryParam(rawUrl, 'startedAt') ?? Number.NaN);
          const endedAtMs = Number(queryParam(rawUrl, 'endedAt') ?? Number.NaN);
          const payload = await readTurnBilling(
            {
              runtimes: deps.runtimes,
              turnHistory: deps.billing.turnHistory,
              billingIds: deps.billing.billingIds,
              logger: deps.logger,
            },
            {
              ...(rawSite === null ? {} : { siteId: normalizeSiteId(rawSite, SITE_CN) }),
              sessionId: queryParam(rawUrl, 'sessionId') ?? '',
              turn: Number(queryParam(rawUrl, 'turn')),
              ...(Number.isFinite(startedAtMs) ? { startedAtMs } : {}),
              ...(Number.isFinite(endedAtMs) ? { endedAtMs } : {}),
              force: queryParam(rawUrl, 'force') === '1',
            },
          );
          sendJson(res, 200, payload);
        },
      },
    },
    {
      path: LOGIN_START_PATH,
      requiresSite: true,
      handlers: {
        POST: async ({ req, res, runtime, signal }) => {
          try {
            const body = await readJsonBody(req, signal);
            if (body.mode !== undefined && parseLoginMode(body.mode) === undefined) {
              sendJson(res, 400, {
                error: 'invalid-login-mode',
                hint: 'mode 必须为 "add" 或 "relogin"。',
              });
              return;
            }
            const mode = parseLoginMode(body.mode);
            const accountId = optionalAccountId(body.accountId);
            if (accountId !== undefined && !isValidAccountId(accountId)) {
              sendJson(res, 400, { error: 'invalid-account-id', hint: '账号 ID 格式无效。' });
              return;
            }
            const alias = typeof body.alias === 'string' ? body.alias : undefined;
            const started = await runtime!.startLogin({
              ...(mode !== undefined ? { mode } : {}),
              ...(accountId !== undefined ? { accountId } : {}),
              ...(alias !== undefined ? { alias } : {}),
            });
            sendJson(res, 200, started);
          } catch (error) {
            const status =
              isQwenError(error) &&
              (error.code === 'API_ERROR' || error.code === 'CREDENTIALS_MISSING')
                ? 400
                : 500;
            sendJson(res, status, { error: 'login-start-failed', hint: redactSecrets(error, 200) });
          }
        },
      },
    },
    {
      path: LOGIN_STATUS_PATH,
      requiresSite: true,
      handlers: {
        GET: ({ res, runtime }) => {
          sendJson(res, 200, runtime!.getLoginStatus());
        },
      },
    },
    {
      path: LOGIN_CANCEL_PATH,
      requiresSite: true,
      handlers: {
        POST: ({ res, siteId, runtime }) => {
          runtime!.cancelLogin();
          sendJson(res, 200, { ok: true, siteId, login: runtime!.getLoginStatus() });
        },
      },
    },
    {
      path: LOGIN_PAT_PATH,
      requiresSite: true,
      handlers: {
        POST: async ({ req, res, siteId, runtime, signal }) => {
          try {
            const body = await readJsonBody(req, signal);
            const token = typeof body.personalToken === 'string' ? body.personalToken.trim() : '';
            if (token === '') {
              sendJson(res, 400, {
                error: 'invalid-pat',
                hint: '请提供有效的 Personal Access Token。',
              });
              return;
            }
            if (body.mode !== undefined && parseLoginMode(body.mode) === undefined) {
              sendJson(res, 400, {
                error: 'invalid-login-mode',
                hint: 'mode 必须为 "add" 或 "relogin"。',
              });
              return;
            }
            const mode = parseLoginMode(body.mode);
            const accountId = optionalAccountId(body.accountId);
            if (accountId !== undefined && !isValidAccountId(accountId)) {
              sendJson(res, 400, { error: 'invalid-account-id', hint: '账号 ID 格式无效。' });
              return;
            }
            const alias = typeof body.alias === 'string' ? body.alias : undefined;
            const credential = await runtime!.loginWithPat(token, {
              ...(mode !== undefined ? { mode } : {}),
              ...(accountId !== undefined ? { accountId } : {}),
              ...(alias !== undefined ? { alias } : {}),
              signal,
            });
            const resolvedAccountId =
              mode === 'relogin'
                ? (accountId ?? runtime!.activeAccountId())
                : runtime!.activeAccountId();
            sendJson(res, 200, {
              ok: true,
              siteId,
              ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
              account: {
                id: credential.user.id,
                name: credential.user.name,
                organizationId: credential.user.organizationId,
                email: credential.user.email,
              },
            });
          } catch (error) {
            const status =
              isQwenError(error) && error.code === 'PAT_INVALID'
                ? 401
                : isQwenError(error) &&
                    (error.code === 'API_ERROR' || error.code === 'CREDENTIALS_MISSING')
                  ? 400
                  : 500;
            sendJson(res, status, { error: 'pat-login-failed', hint: redactSecrets(error, 200) });
          }
        },
      },
    },
    {
      path: LOGOUT_PATH,
      requiresSite: true,
      handlers: {
        POST: async ({ req, res, siteId, runtime, signal }) => {
          try {
            const body = await readJsonBody(req, signal);
            const accountId = optionalAccountId(body.accountId);
            if (accountId !== undefined && !isValidAccountId(accountId)) {
              sendJson(res, 400, { error: 'invalid-account-id', hint: '账号 ID 格式无效。' });
              return;
            }
            const result = await runtime!.removeAccount(accountId);
            sendJson(res, 200, {
              ok: true,
              removed: result.removed,
              removedId: result.removedId,
              activeAccountId: result.activeAccountId,
              siteId,
            });
          } catch (error) {
            sendJson(res, 500, { error: 'logout-failed', hint: redactSecrets(error, 200) });
          }
        },
      },
    },
    {
      path: IDENTITIES_PATH,
      requiresSite: true,
      handlers: {
        GET: async ({ res, rawUrl, siteId, runtime, signal }) => {
          try {
            const accountId = optionalAccountId(queryParam(rawUrl, 'accountId'));
            if (accountId !== undefined && !isValidAccountId(accountId)) {
              sendJson(res, 400, { error: 'invalid-account-id', hint: '账号 ID 格式无效。' });
              return;
            }
            const identities = await runtime!.listIdentities(signal, accountId);
            const activeAccountId = accountId ?? runtime!.activeAccountId() ?? undefined;
            sendJson(res, 200, {
              siteId,
              ...(activeAccountId !== undefined ? { accountId: activeAccountId } : {}),
              identities,
            });
          } catch (error) {
            const status = isQwenError(error) && error.code === 'API_UNAUTHORIZED' ? 401 : 500;
            sendJson(res, status, {
              error: 'identities-failed',
              hint: redactSecrets(error, 200),
            });
          }
        },
      },
    },
    {
      path: IDENTITIES_SWITCH_PATH,
      requiresSite: true,
      handlers: {
        POST: async ({ req, res, siteId, runtime, signal }) => {
          try {
            const body = await readJsonBody(req, signal);
            const target = body.target === 'c' || body.target === 'biz' ? body.target : undefined;
            if (target === undefined) {
              sendJson(res, 400, { error: 'invalid-target', hint: 'target 必须为 "c" 或 "biz"。' });
              return;
            }
            const accountId = optionalAccountId(body.accountId);
            if (accountId !== undefined && !isValidAccountId(accountId)) {
              sendJson(res, 400, { error: 'invalid-account-id', hint: '账号 ID 格式无效。' });
              return;
            }
            const teamId = typeof body.teamId === 'string' ? body.teamId.trim() : undefined;
            const orgId = typeof body.orgId === 'string' ? body.orgId.trim() : undefined;
            await runtime!.switchIdentity({ target, teamId, orgId }, signal, accountId);
            sendJson(res, 200, {
              ok: true,
              siteId,
              ...(accountId !== undefined ? { accountId } : {}),
            });
          } catch (error) {
            const status = isQwenError(error) && error.code === 'API_UNAUTHORIZED' ? 401 : 400;
            sendJson(res, status, {
              error: 'identity-switch-failed',
              hint: redactSecrets(error, 200),
            });
          }
        },
      },
    },
    {
      path: DATA_POLICY_PATH,
      requiresSite: true,
      handlers: {
        POST: async ({ req, res, siteId, runtime, signal }) => {
          try {
            const body = await readJsonBody(req, signal);
            const mode = body.mode === 'private' || body.mode === 'shared' ? body.mode : undefined;
            if (mode === undefined) {
              sendJson(res, 400, {
                error: 'invalid-data-policy',
                hint: 'mode 必须为 "private" 或 "shared"。',
              });
              return;
            }
            const accountId = optionalAccountId(body.accountId);
            if (accountId !== undefined && !isValidAccountId(accountId)) {
              sendJson(res, 400, { error: 'invalid-account-id', hint: '账号 ID 格式无效。' });
              return;
            }
            const dataPolicy = await runtime!.updateDataPolicy(mode, signal, accountId);
            sendJson(res, 200, { ok: true, siteId, accountId, dataPolicy });
          } catch (error) {
            const status = isQwenError(error) && error.code === 'API_UNAUTHORIZED' ? 401 : 400;
            sendJson(res, status, {
              error: 'data-policy-failed',
              hint: redactSecrets(error, 200),
            });
          }
        },
      },
    },
    {
      path: MODELS_TOGGLE_PATH,
      requiresSite: true,
      handlers: {
        POST: async ({ req, res, siteId, signal, editConfig }) => {
          try {
            const body = await readJsonBody(req, signal);
            const model = typeof body.model === 'string' ? body.model.trim() : '';
            const enabled = typeof body.enabled === 'boolean' ? body.enabled : undefined;
            if (model === '' || enabled === undefined) {
              sendJson(res, 400, {
                error: 'invalid-toggle',
                hint: '必须提供 model 与 enabled 字段。',
              });
              return;
            }
            await editConfig((cur) => nextRawConfig(cur, siteId, model, enabled));
            deps.onModelsChanged?.(siteId);
            sendJson(res, 200, { ok: true, siteId, model, enabled });
          } catch (error) {
            sendConfigError(res, 'toggle-failed', error);
          }
        },
      },
    },
    {
      path: PING_PATH,
      requiresSite: true,
      handlers: {
        GET: async ({ res, rawUrl, runtime, signal }) => {
          const accountId = optionalAccountId(queryParam(rawUrl, 'accountId'));
          if (accountId !== undefined && !isValidAccountId(accountId)) {
            sendJson(res, 400, { error: 'invalid-account-id', hint: '账号 ID 格式无效。' });
            return;
          }
          const result = await runtime!.ping(signal, accountId);
          sendJson(res, result.ok ? 200 : 502, result);
        },
      },
    },
  ];

  return new Map(routes.map((route) => [route.path, route]));
}

export function createPluginRoutesHandler(
  deps: PluginRoutesDeps,
): (req: IncomingMessage, res: ServerResponse, peer?: OptionalPeerScope) => Promise<void> {
  const routeTable = buildRouteTable(deps);

  const editConfig = async (
    change: (current: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> => {
    const editor = deps.rootCtx.get<OptionalConfigEditorService>('configEditor');
    const entry = deps.rootCtx.fiber?.entry;
    if (editor === undefined || entry === undefined) {
      throw new Error('DSH configEditor 服务不可用，无法持久化配置。');
    }
    await editor.edit(entry, change);
  };

  return async (req, res, peer) => {
    if (!isOwnerPeer(peer)) {
      sendJson(res, 403, { error: 'forbidden' });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase() as HttpMethod;
    const pathname = pathnameOf(req.url);
    const route = routeTable.get(pathname);
    if (route === undefined) {
      sendJson(res, 404, { error: 'not-found', path: pathname });
      return;
    }

    const handler = route.handlers[method];
    if (handler === undefined) {
      if (!res.writableEnded && !res.destroyed) {
        const allow = Object.keys(route.handlers).join(', ');
        res.writeHead(405, {
          allow,
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify({ error: 'method-not-allowed' }));
      }
      return;
    }

    const siteId = siteFromRequestUrl(req.url);
    const runtime = deps.runtimes.get(siteId);
    if (route.requiresSite !== false && runtime === undefined) {
      sendJson(res, 404, { error: 'site-disabled', siteId });
      return;
    }

    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onClose);

    try {
      await handler({
        req,
        res,
        rawUrl: req.url,
        siteId,
        runtime,
        signal: controller.signal,
        editConfig,
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      deps.logger?.warn?.('dsh-qwenwork-connect: route handler failed', pathname, error);
      sendJson(res, 500, { error: 'internal-error', hint: redactSecrets(error, 200) });
    } finally {
      res.off('close', onClose);
    }
  };
}

export function registerPluginRoutes(webCtx: HostContext, deps: PluginRoutesDeps): void {
  const webServer = webCtx.get<OptionalWebServer>('webServer') ?? webCtx.webServer;
  if (webServer === undefined) return;
  const handler = createPluginRoutesHandler(deps);
  const dispose = webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler,
  });
  webCtx.effect(() => dispose, 'dsh-qwenwork-connect: web routes');
}
