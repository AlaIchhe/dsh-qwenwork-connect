/**
 * Declarative local HTTP routes for the browser settings panel & composer quota pill.
 * Delegates request authorization strictly to the DSH host (`webserver/authorize` peer
 * or `ctx.connection.admit`).
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { isQwenError, redactSecrets } from '../protocol/errors.js';
import type { SiteRuntime } from '../runtime/site-runtime.js';
import {
  DATA_POLICY_PATH,
  IDENTITIES_PATH,
  IDENTITIES_SWITCH_PATH,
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
import type { SiteId } from '../shared/sites.js';
import {
  disabledForSite,
  nextRawConfig,
  nextSettingsRawConfig,
  settingsSnapshotOf,
  validateSettingsPatch,
  wouldLeaveNone,
} from './config.js';
import type {
  HostContext,
  LoggerLike,
  OptionalConfigEditorService,
  OptionalConnectionService,
  OptionalPeerScope,
  OptionalWebServer,
} from './dsh-services.js';

const MAX_BODY_BYTES = 8192;
const READ_BODY_TIMEOUT_MS = 10_000;

export interface PluginRoutesDeps {
  readonly rootCtx: HostContext;
  readonly rawConfig: unknown;
  readonly runtimes: ReadonlyMap<SiteId, SiteRuntime>;
  readonly onModelsChanged?: (siteId: SiteId) => void;
  readonly logger?: LoggerLike;
}

type RouteAdmission =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 401 | 403 | 503; readonly body: Record<string, unknown> };

function admitRequest(
  req: IncomingMessage,
  peer: OptionalPeerScope | undefined,
  deps: PluginRoutesDeps,
): RouteAdmission {
  if (peer !== undefined) {
    if (peer.principal?.kind !== undefined && peer.principal.kind !== 'owner') {
      return { ok: false, status: 403, body: { error: 'forbidden' } };
    }
    return { ok: true };
  }

  const connection = deps.rootCtx.get?.<OptionalConnectionService>('connection');
  if (connection !== undefined && typeof connection.admit === 'function') {
    const admission = connection.admit(req);
    if ('rejection' in admission) {
      return {
        ok: false,
        status: admission.rejection,
        body: {
          error:
            admission.rejection === 401
              ? 'unauthorized'
              : admission.rejection === 503
                ? 'authentication-unavailable'
                : 'forbidden',
        },
      };
    }
    if (
      admission.peer.principal?.kind !== undefined &&
      admission.peer.principal.kind !== 'owner'
    ) {
      return { ok: false, status: 403, body: { error: 'forbidden' } };
    }
    return { ok: true };
  }

  return {
    ok: false,
    status: 503,
    body: {
      error: 'host-admission-unavailable',
      hint: 'DSH 宿主未提供请求鉴权上下文，拒绝未授权访问。',
    },
  };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error('request body timeout'));
    }, READ_BODY_TIMEOUT_MS);

    req.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > MAX_BODY_BYTES) {
        clearTimeout(timer);
        req.destroy();
        reject(new Error('request body too large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      clearTimeout(timer);
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') {
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          reject(new Error('body must be a JSON object'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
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

export function createPluginRoutesHandler(
  deps: PluginRoutesDeps,
): (req: IncomingMessage, res: ServerResponse, peer?: OptionalPeerScope) => Promise<void> {
  const editConfig = async (
    change: (current: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> => {
    const editor = deps.rootCtx.get?.<OptionalConfigEditorService>('configEditor');
    const entry = deps.rootCtx.fiber?.entry;
    if (editor === undefined || entry === undefined) {
      throw new Error('DSH configEditor 服务不可用，无法持久化配置。');
    }
    await editor.edit(entry, (current) => change(current));
  };

  return async (req, res, peer) => {
    const admission = admitRequest(req, peer, deps);
    if (!admission.ok) {
      sendJson(res, admission.status, admission.body);
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = pathnameOf(req.url);
    const siteId = siteFromRequestUrl(req.url);
    const runtime = deps.runtimes.get(siteId);

    if (pathname === SETTINGS_PATH) {
      if (method === 'GET') {
        sendJson(res, 200, { ok: true, settings: settingsSnapshotOf(deps.rawConfig) });
        return;
      }
      if (method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const current = settingsSnapshotOf(deps.rawConfig);
          const validated = validateSettingsPatch(body, current);
          if (!validated.ok) {
            sendJson(res, 400, { error: 'invalid-settings', hint: validated.error });
            return;
          }
          let savedRaw: Record<string, unknown> | undefined;
          await editConfig((cur) => {
            savedRaw = nextSettingsRawConfig(cur, validated.patch);
            return savedRaw;
          });
          if (validated.patch.contextWindowTier !== undefined) {
            for (const id of deps.runtimes.keys()) {
              deps.onModelsChanged?.(id);
            }
          }
          sendJson(res, 200, { ok: true, settings: settingsSnapshotOf(savedRaw ?? deps.rawConfig) });
        } catch (error) {
          sendJson(res, 400, { error: 'settings-save-failed', hint: redactSecrets(error, 200) });
        }
        return;
      }
      sendJson(res, 405, { error: 'method-not-allowed' });
      return;
    }

    if (runtime === undefined) {
      sendJson(res, 404, { error: 'site-disabled', siteId });
      return;
    }

    if (pathname === STATUS_PATH && method === 'GET') {
      const force = queryParam(req.url, 'force') === '1';
      const status = await runtime.buildStatusResponse(force);
      sendJson(res, 200, status);
      return;
    }

    if (pathname === LOGIN_START_PATH && method === 'POST') {
      try {
        const started = await runtime.startLogin();
        sendJson(res, 200, started);
      } catch (error) {
        sendJson(res, 500, { error: 'login-start-failed', hint: redactSecrets(error, 200) });
      }
      return;
    }

    if (pathname === LOGIN_STATUS_PATH && method === 'GET') {
      sendJson(res, 200, runtime.getLoginStatus());
      return;
    }

    if (pathname === LOGIN_PAT_PATH && method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const token = typeof body.personalToken === 'string' ? body.personalToken.trim() : '';
        if (token === '') {
          sendJson(res, 400, { error: 'invalid-pat', hint: '请提供有效的 Personal Access Token。' });
          return;
        }
        const credential = await runtime.loginWithPat(token);
        sendJson(res, 200, {
          ok: true,
          siteId,
          account: {
            id: credential.user.id,
            name: credential.user.name,
            organizationId: credential.user.organizationId,
            email: credential.user.email,
          },
        });
      } catch (error) {
        const status = isQwenError(error) && error.code === 'PAT_INVALID' ? 401 : 500;
        sendJson(res, status, { error: 'pat-login-failed', hint: redactSecrets(error, 200) });
      }
      return;
    }

    if (pathname === LOGOUT_PATH && method === 'POST') {
      try {
        const removed = await runtime.logout();
        sendJson(res, 200, { ok: true, removed, siteId });
      } catch (error) {
        sendJson(res, 500, { error: 'logout-failed', hint: redactSecrets(error, 200) });
      }
      return;
    }

    if (pathname === IDENTITIES_PATH && method === 'GET') {
      try {
        const identities = await runtime.listIdentities();
        sendJson(res, 200, { siteId, identities });
      } catch (error) {
        const status = isQwenError(error) && error.code === 'API_UNAUTHORIZED' ? 401 : 500;
        sendJson(res, status, { error: 'identities-failed', hint: redactSecrets(error, 200) });
      }
      return;
    }

    if (pathname === IDENTITIES_SWITCH_PATH && method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const target = body.target === 'c' || body.target === 'biz' ? body.target : undefined;
        if (target === undefined) {
          sendJson(res, 400, { error: 'invalid-target', hint: 'target 必须为 "c" 或 "biz"。' });
          return;
        }
        const teamId = typeof body.teamId === 'string' ? body.teamId.trim() : undefined;
        const orgId = typeof body.orgId === 'string' ? body.orgId.trim() : undefined;
        await runtime.switchIdentity({ target, teamId, orgId });
        sendJson(res, 200, { ok: true, siteId });
      } catch (error) {
        const status = isQwenError(error) && error.code === 'API_UNAUTHORIZED' ? 401 : 400;
        sendJson(res, status, { error: 'identity-switch-failed', hint: redactSecrets(error, 200) });
      }
      return;
    }

    if (pathname === DATA_POLICY_PATH && method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const mode =
          body.mode === 'private' || body.mode === 'shared' ? body.mode : undefined;
        if (mode === undefined) {
          sendJson(res, 400, { error: 'invalid-data-policy', hint: 'mode 必须为 "private" 或 "shared"。' });
          return;
        }
        const dataPolicy = await runtime.updateDataPolicy(mode);
        sendJson(res, 200, { ok: true, siteId, dataPolicy });
      } catch (error) {
        const status = isQwenError(error) && error.code === 'API_UNAUTHORIZED' ? 401 : 400;
        sendJson(res, status, { error: 'data-policy-failed', hint: redactSecrets(error, 200) });
      }
      return;
    }

    if (pathname === MODELS_TOGGLE_PATH && method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const model = typeof body.model === 'string' ? body.model.trim() : '';
        const enabled = typeof body.enabled === 'boolean' ? body.enabled : undefined;
        if (model === '' || enabled === undefined) {
          sendJson(res, 400, { error: 'invalid-toggle', hint: '必须提供 model 与 enabled 字段。' });
          return;
        }
        const disabled = disabledForSite(deps.rawConfig, siteId);
        if (wouldLeaveNone(runtime.allModels(), disabled, model, enabled)) {
          sendJson(res, 400, { error: 'last-model', hint: '至少保留一个启用模型。' });
          return;
        }
        await editConfig((cur) => nextRawConfig(cur, siteId, model, enabled));
        deps.onModelsChanged?.(siteId);
        sendJson(res, 200, { ok: true, siteId, model, enabled });
      } catch (error) {
        sendJson(res, 400, { error: 'toggle-failed', hint: redactSecrets(error, 200) });
      }
      return;
    }

    if (pathname === PING_PATH && method === 'GET') {
      const result = await runtime.ping();
      sendJson(res, result.ok ? 200 : 502, result);
      return;
    }

    sendJson(res, 404, { error: 'not-found', path: pathname });
  };
}

export function registerPluginRoutes(webCtx: HostContext, deps: PluginRoutesDeps): void {
  const webServer = webCtx.get?.<OptionalWebServer>('webServer') ?? webCtx.webServer;
  if (webServer === undefined) return;
  const handler = createPluginRoutesHandler(deps);
  const dispose = webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler,
  });
  webCtx.effect(() => dispose, 'dsh-qwenwork-connect: web routes');
}
