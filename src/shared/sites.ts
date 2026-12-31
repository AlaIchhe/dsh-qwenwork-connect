/**
 * Single source of truth for QwenWork site presets.
 * Shared across host, protocol, runtime, CLI, and browser client bundles.
 */

export const SITE_CN = 'cn' as const;
export const SITE_INTL = 'intl' as const;
export const SITE_IDS = [SITE_CN, SITE_INTL] as const;

export type SiteId = (typeof SITE_IDS)[number];
export type AppPlatform = 'win32' | 'darwin' | 'linux';

export const DEFAULT_CONTEXT_WINDOW = 1_000_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 131_072;
export const HARD_MAX_OUTPUT_TOKENS = 393_216;

export interface SitePreset {
  readonly id: SiteId;
  readonly label: string;
  readonly provider: string;
  readonly gateway: string;
  /** Site origin serving web-parity account APIs (`/user/billings/*`). */
  readonly billing: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly appVersion: string;
  readonly appReleaseVersion: string;
  readonly appBuild: string;
  readonly appMode: string;
  readonly appPlatform: AppPlatform;
  readonly appArch: string;
  readonly credentialFile: string;
  readonly envCredentialFile: string;
}

const cnApp = {
  appVersion: '2.10.2',
  appBuild: '26123102',
  appReleaseVersion: '2.10.2-26123102',
  appMode: 'standard',
  // Paired with the official Windows release metadata above; never leak host process.platform/arch.
  appPlatform: 'win32',
  appArch: 'x64',
} as const;

const intlApp = {
  appVersion: '2.1.0',
  appBuild: '26120204',
  appReleaseVersion: '2.1.0-26120204',
  appMode: 'standard',
  appPlatform: 'win32',
  appArch: 'x64',
} as const;

export const SITES: Readonly<Record<SiteId, SitePreset>> = Object.freeze({
  [SITE_CN]: Object.freeze({
    id: SITE_CN,
    label: 'QwenWork',
    provider: 'qwenwork',
    gateway: 'https://gateway.qwenwork.cn',
    billing: 'https://qwenwork.cn',
    clientId: 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb',
    redirectUri: 'qwenwork-cn://',
    ...cnApp,
    credentialFile: 'qwenwork-desktop.json',
    envCredentialFile: 'QWENWORK_CREDENTIAL_FILE',
  }),
  [SITE_INTL]: Object.freeze({
    id: SITE_INTL,
    label: 'QwenWork Global',
    provider: 'qwenwork-intl',
    gateway: 'https://gateway.qwenwork.ai',
    billing: 'https://qwenwork.ai',
    clientId: 'cc65e5fc-05bd-4f5d-a4e8-0df19aa3d75a',
    redirectUri: 'qwenwork://',
    ...intlApp,
    credentialFile: 'qwenwork-global.json',
    envCredentialFile: 'QWENWORK_INTL_CREDENTIAL_FILE',
  }),
});

const SITE_ALIASES: Readonly<Record<string, SiteId>> = Object.freeze(
  Object.fromEntries([
    ...['cn', 'china', 'qwenwork', 'qwenwork-cn'].map((alias) => [alias, SITE_CN] as const),
    ...['intl', 'global', 'ai', 'international', 'qwenwork-intl', 'qwenwork-global'].map(
      (alias) => [alias, SITE_INTL] as const,
    ),
  ]),
);

export function parseSiteId(value: unknown): SiteId | undefined {
  if (typeof value !== 'string') return undefined;
  const raw = value.trim().toLowerCase();
  return Object.hasOwn(SITE_ALIASES, raw) ? SITE_ALIASES[raw] : undefined;
}

export function normalizeSiteId(value: unknown, fallback: SiteId = SITE_CN): SiteId {
  return parseSiteId(value) ?? fallback;
}

export function isKnownSite(value: unknown): boolean {
  return parseSiteId(value) !== undefined;
}

export function siteOf(siteId: SiteId): SitePreset {
  return SITES[siteId];
}

export function siteIdOfProvider(provider: unknown): SiteId | undefined {
  if (typeof provider !== 'string') return undefined;
  return SITE_IDS.find((id) => SITES[id].provider === provider);
}
