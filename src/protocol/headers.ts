/**
 * QwenWork HTTP header builders for:
 * - Gateway REST APIs (X-QwenWork-*)
 * - MaaS Model & Tool APIs (x-mm-* attribution + x-session-id)
 */

import crypto from 'node:crypto';
import type { SitePreset } from '../shared/sites.js';

export const DESKTOP_CLIENT_REQUEST_SOURCE = 'qwenwork_desktop';

const DEVICE_TYPE_BY_PLATFORM: Partial<Record<NodeJS.Platform, string>> = {
  win32: 'windows',
  darwin: 'macos',
  linux: 'linux',
};

export function resolveDeviceType(platform: NodeJS.Platform = process.platform): string {
  return DEVICE_TYPE_BY_PLATFORM[platform] ?? 'unknown';
}

export function buildGatewayClientHeaders(
  site: SitePreset,
  opts: { readonly token?: string; readonly appModeId?: string } = {},
): Record<string, string> {
  return {
    Accept: 'application/json',
    'User-Agent': `qwenwork/${site.appVersion}`,
    'X-QwenWork-Version': site.appVersion,
    'X-QwenWork-Release-Version': site.appReleaseVersion,
    'X-QwenWork-Build': site.appBuild,
    'X-QwenWork-Platform': process.platform,
    'X-QwenWork-Arch': process.arch,
    'X-QwenWork-Channel': 'stable',
    'X-QwenWork-App-Mode': opts.appModeId ?? site.appMode,
    ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
  };
}

export interface MaasRequestHeaderParams {
  readonly token: string;
  readonly sessionId: string;
  readonly requestId?: string;
  readonly traceId?: string;
  readonly requestSetId?: string;
  readonly appModeId?: string;
  readonly taskType?: string;
  readonly accept?: string;
  readonly userAgent?: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
}

export function buildMaasRequestHeaders(params: MaasRequestHeaderParams): Record<string, string> {
  const requestId = params.requestId ?? crypto.randomUUID();
  const traceId = params.traceId ?? crypto.randomUUID().replaceAll('-', '');

  return {
    ...params.extraHeaders,
    Authorization: `Bearer ${params.token}`,
    'Content-Type': 'application/json',
    Accept: params.accept ?? 'text/event-stream',
    'x-session-id': params.sessionId,
    'x-mm-client-request-id': requestId,
    'x-mm-client-trace-id': traceId,
    'x-mm-client-request-source': DESKTOP_CLIENT_REQUEST_SOURCE,
    'x-mm-device-type': resolveDeviceType(),
    ...(params.appModeId ? { 'X-QwenWork-App-Mode': params.appModeId } : {}),
    ...(params.requestSetId ? { 'x-mm-request-set': params.requestSetId } : {}),
    ...(params.taskType ? { 'x-mm-client-request-task-type': params.taskType } : {}),
    ...(params.userAgent ? { 'User-Agent': params.userAgent } : {}),
  };
}
