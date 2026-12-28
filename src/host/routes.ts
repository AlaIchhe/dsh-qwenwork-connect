/**
 * Declarative local HTTP routes for the browser settings panel & composer quota pill.
 * Delegates request authorization strictly to DSH WebServer (`webserver/authorize` peer)
 * and requires an authenticated `owner` principal.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol';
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
import type { LoggerLike } from '../shared/logger.js';
import { normalizeSiteId, SITE_CN, type SiteId } from '../shared/sites.js';
import { type BillingLedgerDeps, readTurnBilling } from './billing-ledger.js';
import {
  nextSettingsRawConfig,
  readPluginConfig,
  settingsSnapshotOf,
  validateSettingsPatch,
} from './config.js';
import type { HostContext } from './dsh-services.js';

const MAX_BODY_BYTES = 8192;
const READ_BODY_TIMEOUT_MS = 10_000;
const RESPONSE_SENT = Symbol('response-sent');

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

type Handler = (ctx: RouteContext) => Promise<void> | void;
type ErrorResponder = (res: ServerResponse, error: unknown) => void;
type BodyHandler = (ctx: RouteContext, body: Record<string, unknown>) => Promise<void> | void;

interface RouteDefinition {
  readonly path: string;
  readonly requiresSite?: boolean;
  readonly handlers: Partial<Record<HttpMethod, Handler>>;
}

function isOwnerPeer(peer: PeerScope | undefined): boolean {
  return peer?.principal?.kind === 'owner';
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...headers,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function badRequest(res: ServerResponse, error: string, hint: string): void {
  sendJson(res, 400, { error, hint });
}

function reject(res: ServerResponse, error: string, hint: string): never {
  badRequest(res, error, hint);
  throw RESPONSE_SENT;
}

function sendFailure(res: ServerResponse, status: number, error: string, cause: unknown): void {
  sendJson(res, status, { error, hint: redactSecrets(cause, 200) });
}

function ok(res: ServerResponse, siteId: SiteId, extra: Record<string, unknown>): void {
  sendJson(res, 200, { ok: true, siteId, ...extra });
}

const credentialMissing = (error: unknown): boolean =>
  isQwenError(error) && error.code === 'CREDENTIALS_MISSING';
const credentialStatus = (error: unknown): number => (credentialMissing(error) ? 404 : 400);
const unauthorized = (error: unknown): boolean =>
  isQwenError(error) && error.code === 'API_UNAUTHORIZED';
const loginErrorStatus = (error: unknown): number =>
  isQwenError(error) && (error.code === 'API_ERROR' || error.code === 'CREDENTIALS_MISSING')
    ? 400
    : 500;
const patLoginStatus = (error: unknown): number =>
  isQwenError(error) && error.code === 'PAT_INVALID' ? 401 : loginErrorStatus(error);

function withBody(handler: BodyHandler, onError: ErrorResponder): Handler {
  return async (ctx) => {
    try {
      await handler(ctx, await readJsonBody(ctx.req, ctx.signal));
    } catch (error) {
      if (error !== RESPONSE_SENT) onError(ctx.res, error);
    }
  };
}

function sendConfigError(res: ServerResponse, code: string, error: unknown): void {
  if (error instanceof InvalidConfigChange) badRequest(res, error.code, error.message);
  else badRequest(res, code, redactSecrets(error, 200));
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
    if (signal?.aborted) return onAbort();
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
      if (text === '') return succeed({});
      try {
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          return fail(new Error('body must be a JSON object'));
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

function requiredAccountId(res: ServerResponse, value: unknown): string {
  const accountId = optionalAccountId(value);
  if (!accountId || !isValidAccountId(accountId)) {
    reject(res, 'invalid-account-id', '必须提供有效的 accountId。');
  }
  return accountId;
}

function optionalAccountIdChecked(res: ServerResponse, value: unknown): string | undefined {
  const accountId = optionalAccountId(value);
  if (accountId !== undefined && !isValidAccountId(accountId)) {
    reject(res, 'invalid-account-id', '账号 ID 格式无效。');
  }
  return accountId;
}

function parseLoginMode(value: unknown): AccountLoginMode | undefined {
  return value === 'add' || value === 'relogin' ? value : undefined;
}

interface LoginArgs {
  readonly mode?: AccountLoginMode;
  readonly accountId?: string;
  readonly alias?: string;
}

function loginArgsOf(res: ServerResponse, body: Record<string, unknown>): LoginArgs {
  const mode = parseLoginMode(body.mode);
  if (body.mode !== undefined && mode === undefined) {
    reject(res, 'invalid-login-mode', 'mode 必须为 "add" 或 "relogin"。');
  }
  const accountId = optionalAccountIdChecked(res, body.accountId);
  const alias = typeof body.alias === 'string' ? body.alias : undefined;
  return {
    ...(mode !== undefined ? { mode } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    ...(alias !== undefined ? { alias } : {}),
  };
}

function route(
  path: string,
  handlers: Partial<Record<HttpMethod, Handler>>,
  requiresSite = true,
): RouteDefinition {
  return { path, requiresSite, handlers };
}

function getRoute(path: string, handler: Handler, requiresSite = true): RouteDefinition {
  return route(path, { GET: handler }, requiresSite);
}

function postRoute(path: string, handler: Handler, requiresSite = true): RouteDefinition {
  return route(path, { POST: handler }, requiresSite);
}

function postBodyRoute(
  path: string,
  handler: BodyHandler,
  onError: ErrorResponder,
  requiresSite = true,
): RouteDefinition {
  return route(path, { POST: withBody(handler, onError) }, requiresSite);
}

function buildRouteTable(deps: PluginRoutesDeps): ReadonlyMap<string, RouteDefinition> {
  const routes: readonly RouteDefinition[] = [
    route(
      SETTINGS_PATH,
      {
        GET: ({ res }) => {
          sendJson(res, 200, { ok: true, settings: settingsSnapshotOf(deps.rawConfig) });
        },
        POST: withBody(
          async ({ res, editConfig }, body) => {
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
              for (const id of deps.runtimes.keys()) deps.onModelsChanged?.(id);
            }
            sendJson(res, 200, {
              ok: true,
              settings: settingsSnapshotOf(savedRaw ?? deps.rawConfig),
            });
          },
          (res, error) => sendConfigError(res, 'settings-save-failed', error),
        ),
      },
      false,
    ),
    getRoute(STATUS_PATH, async ({ res, rawUrl, runtime, signal }) => {
      const force = queryParam(rawUrl, 'force') === '1';
      const accountId = optionalAccountIdChecked(res, queryParam(rawUrl, 'accountId'));
      const status = await runtime!.buildStatusResponse(force, signal, {
        ...(accountId !== undefined ? { accountId } : {}),
      });
      sendJson(res, 200, status);
    }),
    getRoute(ACCOUNTS_PATH, async ({ res, rawUrl, runtime, signal }) => {
      const force = queryParam(rawUrl, 'force') === '1';
      const result = await runtime!.listAccounts({ force, signal });
      sendJson(res, 200, result);
    }),
    postBodyRoute(
      ACCOUNTS_ACTIVATE_PATH,
      async ({ res, siteId, runtime }, body) => {
        const accountId = requiredAccountId(res, body.accountId);
        const result = await runtime!.activateAccount(accountId);
        sendJson(res, 200, { ok: true, siteId, activeAccountId: result.activeAccountId });
      },
      (res, error) => sendFailure(res, credentialStatus(error), 'account-activate-failed', error),
    ),
    postBodyRoute(
      ACCOUNTS_RENAME_PATH,
      async ({ res, siteId, runtime }, body) => {
        const accountId = requiredAccountId(res, body.accountId);
        const alias = typeof body.alias === 'string' ? body.alias : undefined;
        const result = await runtime!.renameAccount(accountId, alias);
        ok(res, siteId, {
          accountId: result.accountId,
          ...(result.alias !== undefined ? { alias: result.alias } : {}),
        });
      },
      (res, error) => sendFailure(res, credentialStatus(error), 'account-rename-failed', error),
    ),
    postBodyRoute(
      ACCOUNTS_REMOVE_PATH,
      async ({ res, siteId, runtime }, body) => {
        const accountId = requiredAccountId(res, body.accountId);
        const result = await runtime!.removeAccount(accountId);
        ok(res, siteId, {
          removed: result.removed,
          removedId: result.removedId,
          activeAccountId: result.activeAccountId,
        });
      },
      (res, error) => sendFailure(res, 400, 'account-remove-failed', error),
    ),
    getRoute(
      BILLING_TURN_PATH,
      async ({ res, rawUrl }) => {
        if (deps.billing === undefined)
          return sendJson(res, 503, { error: 'billing-unavailable', hint: '按轮账单未启用。' });
        const { billing } = readPluginConfig(deps.rawConfig);
        const sessionId = queryParam(rawUrl, 'sessionId') ?? '';
        const turn = Number(queryParam(rawUrl, 'turn'));
        if (!billing.perTurn) {
          sendJson(res, 200, {
            ok: true,
            siteId: SITE_CN,
            sessionId,
            turn,
            mergeMode: billing.mergeMode,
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
            sessionId,
            turn,
            ...(Number.isFinite(startedAtMs) ? { startedAtMs } : {}),
            ...(Number.isFinite(endedAtMs) ? { endedAtMs } : {}),
            force: queryParam(rawUrl, 'force') === '1',
          },
        );
        sendJson(res, 200, payload);
      },
      false,
    ),
    postBodyRoute(
      LOGIN_START_PATH,
      async ({ res, runtime }, body) => {
        const args = loginArgsOf(res, body);
        sendJson(res, 200, await runtime!.startLogin(args));
      },
      (res, error) => sendFailure(res, loginErrorStatus(error), 'login-start-failed', error),
    ),
    getRoute(LOGIN_STATUS_PATH, ({ res, runtime }) =>
      sendJson(res, 200, runtime!.getLoginStatus()),
    ),
    postRoute(LOGIN_CANCEL_PATH, ({ res, siteId, runtime }) => {
      runtime!.cancelLogin();
      sendJson(res, 200, { ok: true, siteId, login: runtime!.getLoginStatus() });
    }),
    postBodyRoute(
      LOGIN_PAT_PATH,
      async ({ res, siteId, runtime, signal }, body) => {
        const token = typeof body.personalToken === 'string' ? body.personalToken.trim() : '';
        if (token === '') reject(res, 'invalid-pat', '请提供有效的 Personal Access Token。');
        const args = loginArgsOf(res, body);
        const credential = await runtime!.loginWithPat(token, { ...args, signal });
        const resolvedAccountId =
          args.mode === 'relogin'
            ? (args.accountId ?? runtime!.activeAccountId())
            : runtime!.activeAccountId();
        ok(res, siteId, {
          ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
          account: {
            id: credential.user.id,
            name: credential.user.name,
            organizationId: credential.user.organizationId,
            email: credential.user.email,
          },
        });
      },
      (res, error) => sendFailure(res, patLoginStatus(error), 'pat-login-failed', error),
    ),
    postBodyRoute(
      LOGOUT_PATH,
      async ({ res, siteId, runtime }, body) => {
        const accountId = optionalAccountIdChecked(res, body.accountId);
        const result = await runtime!.removeAccount(accountId);
        sendJson(res, 200, {
          ok: true,
          removed: result.removed,
          removedId: result.removedId,
          activeAccountId: result.activeAccountId,
          siteId,
        });
      },
      (res, error) => sendFailure(res, 500, 'logout-failed', error),
    ),
    getRoute(IDENTITIES_PATH, async ({ res, rawUrl, siteId, runtime, signal }) => {
      try {
        const accountId = optionalAccountIdChecked(res, queryParam(rawUrl, 'accountId'));
        const identities = await runtime!.listIdentities(signal, accountId);
        const activeAccountId = accountId ?? runtime!.activeAccountId() ?? undefined;
        sendJson(res, 200, {
          siteId,
          ...(activeAccountId !== undefined ? { accountId: activeAccountId } : {}),
          identities,
        });
      } catch (error) {
        if (error !== RESPONSE_SENT)
          sendFailure(res, unauthorized(error) ? 401 : 500, 'identities-failed', error);
      }
    }),
    postBodyRoute(
      IDENTITIES_SWITCH_PATH,
      async ({ res, siteId, runtime, signal }, body) => {
        const target = body.target === 'c' || body.target === 'biz' ? body.target : undefined;
        if (target === undefined) reject(res, 'invalid-target', 'target 必须为 "c" 或 "biz"。');
        const accountId = optionalAccountIdChecked(res, body.accountId);
        const teamId = typeof body.teamId === 'string' ? body.teamId.trim() : undefined;
        const orgId = typeof body.orgId === 'string' ? body.orgId.trim() : undefined;
        await runtime!.switchIdentity({ target, teamId, orgId }, signal, accountId);
        ok(res, siteId, { ...(accountId !== undefined ? { accountId } : {}) });
      },
      (res, error) =>
        sendFailure(res, unauthorized(error) ? 401 : 400, 'identity-switch-failed', error),
    ),
    postBodyRoute(
      DATA_POLICY_PATH,
      async ({ res, siteId, runtime, signal }, body) => {
        const mode = body.mode === 'private' || body.mode === 'shared' ? body.mode : undefined;
        if (mode === undefined)
          reject(res, 'invalid-data-policy', 'mode 必须为 "private" 或 "shared"。');
        const accountId = optionalAccountIdChecked(res, body.accountId);
        const dataPolicy = await runtime!.updateDataPolicy(mode, signal, accountId);
        sendJson(res, 200, { ok: true, siteId, accountId, dataPolicy });
      },
      (res, error) =>
        sendFailure(res, unauthorized(error) ? 401 : 400, 'data-policy-failed', error),
    ),
    postBodyRoute(
      MODELS_TOGGLE_PATH,
      async ({ res, siteId, editConfig }, body) => {
        const model = typeof body.model === 'string' ? body.model.trim() : '';
        const enabled = typeof body.enabled === 'boolean' ? body.enabled : undefined;
        if (model === '' || enabled === undefined)
          reject(res, 'invalid-toggle', '必须提供 model 与 enabled 字段。');
        await editConfig((cur) => nextRawConfig(cur, siteId, model, enabled));
        deps.onModelsChanged?.(siteId);
        sendJson(res, 200, { ok: true, siteId, model, enabled });
      },
      (res, error) => sendConfigError(res, 'toggle-failed', error),
    ),
    getRoute(PING_PATH, async ({ res, rawUrl, runtime, signal }) => {
      const accountId = optionalAccountIdChecked(res, queryParam(rawUrl, 'accountId'));
      const result = await runtime!.ping(signal, accountId);
      sendJson(res, result.ok ? 200 : 502, result);
    }),
  ];

  return new Map(routes.map((entry) => [entry.path, entry]));
}

export function createPluginRoutesHandler(
  deps: PluginRoutesDeps,
): (req: IncomingMessage, res: ServerResponse, peer?: PeerScope) => Promise<void> {
  const routeTable = buildRouteTable(deps);

  const editConfig = async (
    change: (current: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> => {
    const editor = deps.rootCtx.get('configEditor');
    const entry = deps.rootCtx.fiber?.entry;
    if (editor === undefined || entry === undefined) {
      throw new Error('DSH configEditor 服务不可用，无法持久化配置。');
    }
    await editor.edit(entry, change);
  };

  return async (req, res, peer) => {
    if (!isOwnerPeer(peer)) return sendJson(res, 403, { error: 'forbidden' });

    const method = (req.method ?? 'GET').toUpperCase() as HttpMethod;
    const pathname = pathnameOf(req.url);
    const route = routeTable.get(pathname);
    if (route === undefined) return sendJson(res, 404, { error: 'not-found', path: pathname });

    const handler = route.handlers[method];
    if (handler === undefined)
      return sendJson(
        res,
        405,
        { error: 'method-not-allowed' },
        { allow: Object.keys(route.handlers).join(', ') },
      );

    const siteId = siteFromRequestUrl(req.url);
    const runtime = deps.runtimes.get(siteId);
    if (route.requiresSite !== false && runtime === undefined)
      return sendJson(res, 404, { error: 'site-disabled', siteId });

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
      if (controller.signal.aborted || error === RESPONSE_SENT) return;
      deps.logger?.warn?.('dsh-qwenwork-connect: route handler failed', pathname, error);
      sendJson(res, 500, { error: 'internal-error', hint: redactSecrets(error, 200) });
    } finally {
      res.off('close', onClose);
    }
  };
}

export function registerPluginRoutes(webCtx: HostContext, deps: PluginRoutesDeps): void {
  const handler = createPluginRoutesHandler(deps);
  const dispose = webCtx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler,
  });
  webCtx.effect(() => dispose, 'dsh-qwenwork-connect: web routes');
}
