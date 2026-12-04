/**
 * Unified local HTTP routes for the browser settings card & composer readout.
 * Uses a single WebServer prefix mount (`/plugins/dsh-qwenwork-connect`),
 * delegates trust & auth admission directly to the DSH host (`WebServer`
 * `webserver/authorize` peer on DSH >= 0.2.3, or `ctx.connection.admit()` on
 * DSH <= 0.2.2-rc.5), and keeps a minimal loopback + legacy `trustedHosts`
 * fallback only when running on a bare WebServer without `client-connection`.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { redactSecrets } from '../core/errors.js';
import {
  LOGIN_START_PATH,
  LOGIN_STATUS_PATH,
  LOGOUT_PATH,
  MODELS_TOGGLE_PATH,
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
  readPluginConfig,
  settingsSnapshotOf,
  validateSettingsPatch,
  wouldLeaveNone,
} from './config.js';
import type {
  HostContext,
  LoggerLike,
  OptionalConnectionService,
  OptionalPeerScope,
  OptionalWebServer,
} from './dsh-services.js';
import type { SiteRuntime } from './site-runtime.js';

const MAX_BODY_BYTES = 4096;
const READ_BODY_TIMEOUT_MS = 10_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function isTrustedRequest(
  req: Pick<IncomingMessage, 'headers'>,
  trustedHosts: readonly string[],
): boolean {
  const extra = new Set(trustedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean));
  return isHostAllowed(req.headers.host, extra) && isOriginAllowed(req.headers.origin, extra);
}

function hostnameOfHost(host: string): string {
  let hostname = host.trim().toLowerCase();
  if (hostname.startsWith('[')) {
    const end = hostname.indexOf(']');
    return end === -1 ? hostname : hostname.slice(0, end + 1);
  }
  const colon = hostname.lastIndexOf(':');
  if (
    colon !== -1 &&
    !hostname.slice(0, colon).includes(':') &&
    /^\d+$/.test(hostname.slice(colon + 1))
  ) {
    hostname = hostname.slice(0, colon);
  }
  return hostname;
}

function isHostAllowed(host: string | undefined, extra: ReadonlySet<string>): boolean {
  if (host === undefined || host.trim() === '') return false;
  const raw = host.trim().toLowerCase();
  const hostname = hostnameOfHost(raw);
  return LOOPBACK_HOSTS.has(hostname) || extra.has(raw) || extra.has(hostname);
}

function isOriginAllowed(origin: string | undefined, extra: ReadonlySet<string>): boolean {
  if (origin === undefined || origin.trim() === '') return true;
  try {
    const parsed = new URL(origin);
    const hostname = parsed.hostname.toLowerCase();
    const host = parsed.host.toLowerCase();
    return (
      LOOPBACK_HOSTS.has(hostname) ||
      hostname === '::1' ||
      extra.has(host) ||
      extra.has(hostname)
    );
  } catch {
    return false;
  }
}

function isOwnerPeer(peer: OptionalPeerScope): boolean {
  return peer.principal?.kind === undefined || peer.principal.kind === 'owner';
}

type RouteAdmission =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: 401 | 403 | 503;
      readonly body: Record<string, unknown>;
    };

function untrustedHostBody(host: string | undefined, hint: string): Record<string, unknown> {
  return {
    error: 'request-not-trusted',
    ...(host ? { host } : {}),
    hint,
  };
}

function admitPluginRequest(
  req: IncomingMessage,
  peer: OptionalPeerScope | undefined,
  deps: PluginRoutesDeps,
): RouteAdmission {
  // 1. DSH >= 0.2.3: WebServer already enforced `webserver/authorize` (host
  //    --trusted-host + Origin/Sec-Fetch-Site + authentication) and passed us
  //    the admitted Peer. Trust it directly; only guard against non-owner Peers.
  if (peer !== undefined) {
    if (!isOwnerPeer(peer)) {
      return { ok: false, status: 403, body: { error: 'forbidden' } };
    }
    return { ok: true };
  }

  // 2. DSH <= 0.2.2-rc.5: WebServer dispatches routes without `webserver/authorize`,
  //    so delegate directly to the host's `connection.admit()` (reusing the exact
  //    same --trusted-host + Origin + browser-auth fence as `/api`).
  const connection = deps.rootCtx.get?.<OptionalConnectionService>('connection');
  if (connection !== undefined && typeof connection.admit === 'function') {
    const admission = connection.admit(req);
    if ('rejection' in admission) {
      if (admission.rejection === 401) {
        return { ok: false, status: 401, body: { error: 'unauthorized' } };
      }
      if (admission.rejection === 503) {
        return { ok: false, status: 503, body: { error: 'authentication-unavailable' } };
      }
      return {
        ok: false,
        status: 403,
        body: untrustedHostBody(
          req.headers.host,
          '当前访问主机不在 DSH 宿主可信列表中，请在启动 DSH 时添加 --trusted-host <主机名>（或在 client-connection.trustedHosts 中配置）',
        ),
      };
    }
    if (!isOwnerPeer(admission.peer)) {
      return { ok: false, status: 403, body: { error: 'forbidden' } };
    }
    return { ok: true };
  }

  // 3. Standalone / bare WebServer fallback (neither `peer` nor `connection`):
  //    keep loopback + bind-host + legacy `config.trustedHosts` protection.
  const cfg = readPluginConfig(deps.rawConfig);
  const webHost = deps.rootCtx.get?.<OptionalWebServer>('webServer')?.host;
  const fallbackHosts = webHost ? [...cfg.trustedHosts, webHost] : cfg.trustedHosts;
  if (!isTrustedRequest(req, fallbackHosts)) {
    return {
      ok: false,
      status: 403,
      body: untrustedHostBody(
        req.headers.host,
        '当前访问主机未被放行，请通过 DSH 启动参数 --trusted-host <主机名>（或在独立模式下于插件配置 trustedHosts 中）允许该地址',
      ),
    };
  }
  return { ok: true };
}

export interface PluginRoutesDeps {
  readonly rootCtx: HostContext;
  readonly rawConfig: unknown;
  readonly runtimes: ReadonlyMap<SiteId, SiteRuntime>;
  readonly onModelsChanged?: (siteId: SiteId) => void;
  readonly logger?: LoggerLike;
}

export function createPluginRoutesHandler(
  deps: PluginRoutesDeps,
): (req: IncomingMessage, res: ServerResponse, peer?: OptionalPeerScope) => Promise<void> {
  return async (req, res, peer) => {
    const admission = admitPluginRequest(req, peer, deps);
    if (!admission.ok) {
      sendJson(res, admission.status, admission.body);
      return;
    }

    const rawUrl = req.url ?? '';
    const pathname = rawUrl.split('?')[0] ?? '';

    try {
      if (pathname === SETTINGS_PATH) {
        if (req.method === 'GET') {
          sendJson(res, 200, {
            ok: true,
            settings: settingsSnapshotOf(readPluginConfig(deps.rawConfig)),
          });
          return;
        }
        if (req.method === 'POST') {
          await handleSettingsUpdate(req, res, deps);
          return;
        }
        sendJson(res, 405, { error: 'GET or POST only' });
        return;
      }

      const siteId = siteFromRequestUrl(rawUrl);
      const runtime = deps.runtimes.get(siteId);
      if (runtime === undefined) {
        sendJson(res, 404, { error: `site "${siteId}" is not enabled` });
        return;
      }

      if (pathname === STATUS_PATH) {
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'method not allowed' });
          return;
        }
        const force = /[?&]force=1(?:&|$)/.test(rawUrl);
        sendJson(res, 200, await runtime.buildStatusResponse(force));
        return;
      }

      if (pathname === LOGIN_STATUS_PATH) {
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'method not allowed' });
          return;
        }
        sendJson(res, 200, runtime.getLoginStatus());
        return;
      }

      if (pathname === LOGIN_START_PATH) {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'POST only' });
          return;
        }
        sendJson(res, 200, await runtime.startLogin());
        return;
      }

      if (pathname === LOGOUT_PATH) {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'POST only' });
          return;
        }
        const { removed } = await runtime.logout();
        sendJson(res, 200, {
          ok: true,
          removed,
          siteId: runtime.siteId,
          siteLabel: runtime.site.label,
        });
        return;
      }

      if (pathname === MODELS_TOGGLE_PATH) {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'POST only' });
          return;
        }
        await handleModelsToggle(req, res, deps, runtime);
        return;
      }

      sendJson(res, 404, { error: 'not found' });
    } catch (error) {
      deps.logger?.warn?.('dsh-qwenwork-connect: route handler failed', redactSecrets(error));
      sendJson(res, 500, { error: redactSecrets(error, 300) });
    }
  };
}

async function handleModelsToggle(
  req: IncomingMessage,
  res: ServerResponse,
  deps: PluginRoutesDeps,
  runtime: SiteRuntime,
): Promise<void> {
  let payload: Record<string, unknown>;
  try {
    const raw = await readBody(req, MAX_BODY_BYTES);
    const parsed: unknown = raw === '' ? {} : JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      sendJson(res, 400, { error: '请求体必须是 JSON 对象' });
      return;
    }
    payload = parsed as Record<string, unknown>;
  } catch (error) {
    const status = (error as { status?: number })?.status ?? 400;
    sendJson(res, status, {
      error: status === 400 ? '请求体不是合法 JSON' : redactSecrets(error, 200),
    });
    return;
  }

  const modelKey = typeof payload.model === 'string' ? payload.model.trim() : '';
  if (modelKey === '' || typeof payload.enabled !== 'boolean') {
    sendJson(res, 400, { error: '需要 { model: string, enabled: boolean }' });
    return;
  }
  const enabled = payload.enabled;

  if (!runtime.hasCatalogLoaded()) {
    await runtime.refreshCatalog(false);
  }
  const catalog = runtime.allModels();
  if (!catalog.some((m) => m.id === modelKey)) {
    sendJson(res, 400, {
      error: `${runtime.site.label} 当前目录里没有模型 "${modelKey}"`,
    });
    return;
  }

  const disabled = disabledForSite(deps.rawConfig, runtime.siteId);
  if (wouldLeaveNone(catalog, disabled, modelKey, enabled)) {
    sendJson(res, 409, { error: `至少要为 ${runtime.site.label} 保留一个可用模型` });
    return;
  }

  if (disabled.includes(modelKey) === !enabled) {
    sendJson(res, 200, {
      ok: true,
      unchanged: true,
      siteId: runtime.siteId,
      model: modelKey,
      enabled,
    });
    return;
  }

  const editor = deps.rootCtx.get?.('configEditor') as
    | { edit?: (entry: unknown, change: (cur: Record<string, unknown>) => Record<string, unknown>) => Promise<void> }
    | undefined;
  const entry = deps.rootCtx.fiber?.entry;
  if (editor === undefined || typeof editor.edit !== 'function' || entry === undefined) {
    sendJson(res, 503, { error: '当前环境没有配置编辑器，无法保存模型开关' });
    return;
  }

  try {
    await editor.edit(entry, (current) => nextRawConfig(current, runtime.siteId, modelKey, enabled));
  } catch (error) {
    const message = redactSecrets(error, 300);
    deps.logger?.warn?.(
      `dsh-qwenwork-connect: 保存模型开关失败（${runtime.site.label} ${modelKey}）`,
      message,
    );
    sendJson(res, 500, { error: message });
    return;
  }

  try {
    deps.onModelsChanged?.(runtime.siteId);
  } catch (error) {
    deps.logger?.warn?.('dsh-qwenwork-connect: 模型目录刷新事件失败', error);
  }

  deps.logger?.info?.(
    `dsh-qwenwork-connect: 模型${enabled ? '启用' : '停用'}（${runtime.site.label}）${modelKey}`,
  );
  sendJson(res, 200, {
    ok: true,
    siteId: runtime.siteId,
    model: modelKey,
    enabled,
  });
}

async function handleSettingsUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  deps: PluginRoutesDeps,
): Promise<void> {
  let payload: unknown;
  try {
    const raw = await readBody(req, MAX_BODY_BYTES);
    payload = raw === '' ? {} : JSON.parse(raw);
  } catch (error) {
    const status = (error as { status?: number })?.status ?? 400;
    sendJson(res, status, {
      error: status === 400 ? '请求体不是合法 JSON' : redactSecrets(error, 200),
    });
    return;
  }

  const validation = validateSettingsPatch(payload);
  if (!validation.ok) {
    sendJson(res, 400, { error: validation.error });
    return;
  }

  const editor = deps.rootCtx.get?.('configEditor') as
    | { edit?: (entry: unknown, change: (cur: Record<string, unknown>) => Record<string, unknown>) => Promise<void> }
    | undefined;
  const entry = deps.rootCtx.fiber?.entry;
  if (editor === undefined || typeof editor.edit !== 'function' || entry === undefined) {
    sendJson(res, 503, { error: '当前环境没有配置编辑器，无法保存参数设置' });
    return;
  }

  let savedRaw: Record<string, unknown> | null = null;
  try {
    await editor.edit(entry, (current) => {
      savedRaw = nextSettingsRawConfig(current, validation.patch);
      return savedRaw;
    });
  } catch (error) {
    const message = redactSecrets(error, 300);
    deps.logger?.warn?.('dsh-qwenwork-connect: 保存参数设置失败', message);
    sendJson(res, 500, { error: message });
    return;
  }

  const nextSettings = settingsSnapshotOf(readPluginConfig(savedRaw ?? deps.rawConfig));
  deps.logger?.info?.(
    `dsh-qwenwork-connect: 参数设置已更新（maxOutputTokens=${nextSettings.maxOutputTokens}, stallGuard=${nextSettings.stallGuardEnabled}/${nextSettings.stallGuardMaxContinues}）`,
  );
  sendJson(res, 200, {
    ok: true,
    settings: nextSettings,
  });
}

export function registerPluginRoutes(webCtx: HostContext, deps: PluginRoutesDeps): () => void {
  const handler = createPluginRoutesHandler(deps);
  const mount = () => {
    const dispose = webCtx.webServer?.register({
      kind: 'prefix',
      path: ROUTE_PREFIX,
      handler,
    });
    return () => {
      try {
        dispose?.();
      } catch {
        /* ignore double-dispose */
      }
    };
  };

  if (typeof webCtx.effect === 'function') {
    return webCtx.effect(mount, 'dsh-qwenwork-connect: web routes');
  }
  return mount();
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function readBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs = READ_BODY_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    };
    const doneResolve = (value: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const doneReject = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const timer = setTimeout(() => {
      doneReject(Object.assign(new Error('request body read timed out'), { status: 408 }));
      req.destroy();
    }, timeoutMs);

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) {
        doneReject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => doneResolve(Buffer.concat(chunks).toString('utf8'));
    const onError = (err: Error) => doneReject(err);
    const onAborted = () =>
      doneReject(Object.assign(new Error('request body aborted'), { status: 400 }));
    const onClose = () => {
      if (!settled && !req.complete) {
        doneReject(Object.assign(new Error('request stream closed prematurely'), { status: 400 }));
      }
    };

    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('aborted', onAborted);
    req.once('close', onClose);
  });
}
