import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeCredential, parseIdentitiesPayload } from 'dsh-qwenwork-connect/core';
import { build } from 'esbuild';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';

// Bundle client React components in memory while sharing the single host React instance.
const reactResolved = {
  react: import.meta.resolve('react'),
  'react/jsx-runtime': import.meta.resolve('react/jsx-runtime'),
  'react/jsx-dev-runtime': import.meta.resolve('react/jsx-dev-runtime'),
  'react-dom': import.meta.resolve('react-dom'),
  'react-dom/client': import.meta.resolve('react-dom/client'),
} as const;

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../src/', import.meta.url)),
    contents: `
      export { PluginCard } from './client/components/PluginCard';
      export { SettingsSection, useGlobalSettings } from './client/components/SettingsSection';
      export { ComposerCredits } from './client/components/ComposerCredits';
      export { TurnBillingBadge } from './client/components/TurnBilling';
      export {
        invalidateBilling,
        readBillingPerTurn,
        setBillingPerTurn,
      } from './client/billing-store';
      export { fetchSiteStatus } from './client/store';
      export { ModelsSection } from './client/components/ModelsSection';
      export { QuotaBar } from './client/components/QuotaBar';
      export { IdentitiesSection } from './client/components/IdentitiesSection';
      export { apply as applyClientPlugin } from './client/index';
      export { buildUiMessages, en, zh } from './client/i18n';
      export { UiProvider } from 'dsh-provider-ui';
      export * from './shared/contracts';
    `,
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  plugins: [
    {
      name: 'share-host-react',
      setup(pluginBuild) {
        pluginBuild.onResolve(
          { filter: /^react(\/jsx-runtime|\/jsx-dev-runtime)?$|^react-dom(\/client)?$/ },
          (args) => ({
            path: reactResolved[args.path as keyof typeof reactResolved],
            external: true,
          }),
        );
      },
    },
  ],
});

const uiModUrl = `data:text/javascript;base64,${Buffer.from(outputFiles[0]!.contents).toString('base64')}`;
// biome-ignore lint/suspicious/noExplicitAny: dynamic in-memory esbuild module
const uiMod = (await import(uiModUrl)) as Record<string, any>;

const {
  PluginCard,
  SettingsSection,
  useGlobalSettings,
  ComposerCredits,
  TurnBillingBadge,
  readBillingPerTurn,
  invalidateBilling,
  setBillingPerTurn,
  fetchSiteStatus,
  ModelsSection,
  QuotaBar,
  IdentitiesSection,
  applyClientPlugin,
  buildUiMessages,
  UiProvider,
  en,
  ACCOUNTS_ACTIVATE_PATH,
  ACCOUNTS_REMOVE_PATH,
  ACCOUNTS_RENAME_PATH,
  DATA_POLICY_PATH,
  IDENTITIES_PATH,
  IDENTITIES_SWITCH_PATH,
  LOGIN_CANCEL_PATH,
  LOGIN_PAT_PATH,
  LOGIN_START_PATH,
  MODELS_TOGGLE_PATH,
  PING_PATH,
  SETTINGS_PATH,
  STATUS_PATH,
  BILLING_TURN_PATH,
} = uiMod;

const translateEn = (key: string, params?: Record<string, string | number>): string => {
  let text = String(en[key] ?? key);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
};

function setupDom(t: test.TestContext) {
  const win = new Window({ url: 'https://dsh.local/' });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    MouseEvent: globalThis.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Event: win.Event,
    MouseEvent: win.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);

  t.after(async () => {
    await act(async () => {
      root.unmount();
    });
    await win.happyDOM.close();
    Object.assign(globalThis, prev);
  });

  return { win, container, root };
}

test('PluginCard renders signed-out PAT login flow and switches sites cleanly', async (t) => {
  const { container, root } = setupDom(t);
  const requests: Array<{ url: string; method: string; body?: unknown }> = [];

  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url: u, method, body });

    if (u.startsWith(STATUS_PATH)) {
      const siteId = u.includes('site=intl') ? 'intl' : 'cn';
      return Response.json({
        siteId,
        siteLabel: siteId === 'intl' ? 'Global' : 'China',
        status: 'signed-out',
        models: [],
      });
    }
    if (u.startsWith(LOGIN_PAT_PATH)) {
      return Response.json({ ok: true, siteId: 'cn', user: { name: 'Bot' } });
    }
    if (u.startsWith(PING_PATH)) {
      return Response.json({ ok: true, gatewayLatencyMs: 12, maasSessionReady: true });
    }
    return Response.json({});
  });

  await act(async () => {
    root.render(React.createElement(PluginCard, { t: translateEn }));
  });

  assert.match(container.textContent ?? '', /QwenWork/);
  assert.match(container.textContent ?? '', /Browser Sign-in/);
  assert.match(container.textContent ?? '', /PAT Sign-in/);
  // Header has title + site switcher only (no filler subtitle); no Card wrapper; all 3 tabs have icons.
  assert.equal(container.querySelector('.dp2-settings-description'), null);
  assert.ok(container.querySelector('.dp2-settings-header-actions'));
  assert.equal(container.querySelector('.dp2-card'), null);
  assert.equal(container.querySelectorAll('.dp2-settings-tab-icon svg').length, 3);
  assert.doesNotMatch(container.textContent ?? '', /Connectivity probe|MaaS/);

  // Switch to Global (.ai) site tab
  const intlTab = Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes('Global (.ai)'),
  );
  assert.ok(intlTab, 'expected Global (.ai) site selector button');
  await act(async () => {
    intlTab.click();
  });
  assert.ok(
    requests.some((r) => r.url.includes(`${STATUS_PATH}?site=intl`)),
    'expected site switch to request intl status',
  );
});

function SettingsHarness(props: {
  readonly onPolicyUpdate: () => void;
  readonly onSettingsUpdate: () => void;
}) {
  const [policy, setPolicy] = React.useState({
    mode: 'private' as 'private' | 'shared',
    modifiable: true,
    userType: 'personal' as const,
  });
  const [confirmed, setConfirmed] = React.useState({
    maxOutputTokens: 0,
    contextWindowTier: 0,
    stallGuardEnabled: true,
    stallGuardMaxContinues: 2,
    headerTimeoutSec: 300,
    firstContentTimeoutSec: 90,
    idleTimeoutSec: 600,
    imageMaxTotalMiB: 12,
    imageMaxPerImageMiB: 4,
    imageMaxCount: 10,
    imageMaxPixels: 0,
    vpcCaCertPath: '',
    vpcInsecureTls: false,
    debugTraceEnabled: false,
    debugTraceLogPath: '',
    billingSyncSessionTitle: false,
    billingMergeMode: 'turn' as 'turn' | 'window' | 'none',
    billingMergeWindowMin: 15,
    billingPerTurn: true,
  });
  const settings = useGlobalSettings(
    confirmed,
    (next: typeof confirmed) => {
      props.onSettingsUpdate();
      setConfirmed(next);
    },
    translateEn,
  );

  return React.createElement(
    UiProvider,
    { messages: buildUiMessages(translateEn) },
    React.createElement(SettingsSection, {
      siteId: 'cn',
      signedIn: true,
      dataPolicy: policy,
      confirmedSettings: confirmed,
      settings,
      onDataPolicyChanged: (next: typeof policy) => {
        props.onPolicyUpdate();
        setPolicy(next);
      },
      t: translateEn,
    }),
  );
}

test('SettingsSection applies dataPolicy and global preferences optimistically with inline rollback and retry', async (t) => {
  const { container, root } = setupDom(t);
  const pending: Array<{
    url: string;
    body: unknown;
    respond: (response: Response) => void;
  }> = [];

  t.mock.method(globalThis, 'fetch', (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    return new Promise<Response>((resolve) => {
      pending.push({ url: u, body, respond: resolve });
    });
  });

  let policyUpdates = 0;
  let settingsUpdates = 0;

  await act(async () => {
    root.render(
      React.createElement(SettingsHarness, {
        onPolicyUpdate: () => {
          policyUpdates += 1;
        },
        onSettingsUpdate: () => {
          settingsUpdates += 1;
        },
      }),
    );
  });

  // Optimistic mode renders no DirtyBar / Save settings button
  assert.equal(container.querySelector('.dp2-dirty-bar'), null);
  assert.equal(container.querySelector('.dp2-chip'), null);
  assert.equal(container.querySelector('.dp2-settings-row-note'), null);

  // 1) Toggle Account Privacy switch: flips immediately, rolls back on error with inline retry
  const privacySwitch = container.querySelector(
    'button[role="switch"][aria-label="Share conversations"]',
  ) as HTMLButtonElement | null;
  assert.ok(privacySwitch, 'expected privacy switch');
  assert.equal(privacySwitch.getAttribute('aria-checked'), 'false');
  await act(async () => {
    privacySwitch.click();
  });
  assert.equal(privacySwitch.getAttribute('aria-checked'), 'true');
  const privacyRow = privacySwitch.closest('.dp2-settings-row');
  assert.equal(privacyRow?.getAttribute('data-busy'), 'true');
  assert.equal(pending.length, 1);
  assert.deepEqual(
    { url: pending[0]?.url, body: pending[0]?.body },
    { url: DATA_POLICY_PATH, body: { mode: 'shared' } },
  );

  // Reject first privacy write -> rolls back & renders inline alert + retry
  await act(async () => {
    pending[0]?.respond(Response.json({ error: 'policy-denied' }, { status: 500 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(policyUpdates, 0);
  assert.equal(privacySwitch.getAttribute('aria-checked'), 'false');
  assert.equal(privacyRow?.getAttribute('data-error'), 'true');
  assert.match(privacyRow?.querySelector('[role="alert"]')?.textContent ?? '', /policy-denied/);

  const privacyRetry = privacyRow?.querySelector(
    '.dp2-settings-row-retry',
  ) as HTMLButtonElement | null;
  assert.ok(privacyRetry, 'expected inline retry button on failed privacy row');
  await act(async () => {
    privacyRetry.click();
  });
  assert.equal(privacySwitch.getAttribute('aria-checked'), 'true');
  assert.equal(pending.length, 2);
  await act(async () => {
    pending[1]?.respond(
      Response.json({
        ok: true,
        siteId: 'cn',
        dataPolicy: { mode: 'shared', modifiable: true, userType: 'personal' },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(policyUpdates, 1);
  assert.equal(privacySwitch.getAttribute('aria-checked'), 'true');
  assert.equal(privacyRow?.getAttribute('data-error'), null);

  // 2) Click 400K context window tier and flip stall-guard concurrently: both apply immediately
  const tier400k = Array.from(
    container.querySelectorAll('[role="radiogroup"] button[role="radio"]'),
  ).find((b) => b.textContent?.trim() === '400K') as HTMLButtonElement | undefined;
  const stallSwitch = container.querySelector(
    'button[role="switch"][aria-label="Auto-continue on stall"]',
  ) as HTMLButtonElement | null;
  assert.ok(tier400k && stallSwitch);

  await act(async () => {
    tier400k.click();
    stallSwitch.click();
  });
  assert.equal(tier400k.getAttribute('aria-checked'), 'true');
  assert.equal(stallSwitch.getAttribute('aria-checked'), 'false');
  assert.equal(pending.length, 3);
  assert.deepEqual(
    { url: pending[2]?.url, body: pending[2]?.body },
    { url: SETTINGS_PATH, body: { contextWindowTier: 400_000 } },
  );

  // First global setting settles -> queued stall-guard write starts automatically
  await act(async () => {
    pending[2]?.respond(
      Response.json({
        ok: true,
        settings: {
          maxOutputTokens: 0,
          contextWindowTier: 400_000,
          stallGuardEnabled: true,
          stallGuardMaxContinues: 2,
          headerTimeoutSec: 300,
          firstContentTimeoutSec: 90,
          idleTimeoutSec: 600,
          imageMaxTotalMiB: 12,
          imageMaxPerImageMiB: 4,
          imageMaxCount: 10,
          imageMaxPixels: 0,
          vpcCaCertPath: '',
          vpcInsecureTls: false,
          debugTraceEnabled: false,
          debugTraceLogPath: '',
          billingSyncSessionTitle: false,
          billingMergeMode: 'turn',
          billingMergeWindowMin: 15,
        },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(settingsUpdates, 1);
  assert.equal(pending.length, 4);
  assert.deepEqual(
    { url: pending[3]?.url, body: pending[3]?.body },
    { url: SETTINGS_PATH, body: { stallGuardEnabled: false } },
  );

  // Second global setting fails -> only stall-guard rolls back; 400K stays confirmed
  await act(async () => {
    pending[3]?.respond(Response.json({ error: 'disk-full' }, { status: 500 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(tier400k.getAttribute('aria-checked'), 'true');
  assert.equal(stallSwitch.getAttribute('aria-checked'), 'true');
  const stallRow = stallSwitch.closest('.dp2-settings-row');
  assert.equal(stallRow?.getAttribute('data-error'), 'true');
  assert.match(stallRow?.querySelector('[role="alert"]')?.textContent ?? '', /disk-full/);

  const stallRetry = stallRow?.querySelector('.dp2-settings-row-retry') as HTMLButtonElement | null;
  assert.ok(stallRetry);
  await act(async () => {
    stallRetry.click();
  });
  assert.equal(stallSwitch.getAttribute('aria-checked'), 'false');
  assert.equal(pending.length, 5);
  await act(async () => {
    pending[4]?.respond(
      Response.json({
        ok: true,
        settings: {
          maxOutputTokens: 0,
          contextWindowTier: 400_000,
          stallGuardEnabled: false,
          stallGuardMaxContinues: 2,
          headerTimeoutSec: 300,
          firstContentTimeoutSec: 90,
          idleTimeoutSec: 600,
          imageMaxTotalMiB: 12,
          imageMaxPerImageMiB: 4,
          imageMaxCount: 10,
          imageMaxPixels: 0,
          vpcCaCertPath: '',
          vpcInsecureTls: false,
          debugTraceEnabled: false,
          debugTraceLogPath: '',
          billingSyncSessionTitle: false,
          billingMergeMode: 'turn',
          billingMergeWindowMin: 15,
        },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(settingsUpdates, 2);
  assert.equal(stallSwitch.getAttribute('aria-checked'), 'false');
  assert.equal(stallRow?.getAttribute('data-error'), null);
});

const defaultBillingSettings = {
  maxOutputTokens: 0,
  contextWindowTier: 0,
  stallGuardEnabled: true,
  stallGuardMaxContinues: 2,
  headerTimeoutSec: 300,
  firstContentTimeoutSec: 90,
  idleTimeoutSec: 600,
  imageMaxTotalMiB: 12,
  imageMaxPerImageMiB: 4,
  imageMaxCount: 10,
  imageMaxPixels: 0,
  vpcCaCertPath: '',
  vpcInsecureTls: false,
  debugTraceEnabled: false,
  debugTraceLogPath: '',
  billingSyncSessionTitle: false,
  billingMergeMode: 'turn' as 'turn' | 'window' | 'none',
  billingMergeWindowMin: 15,
};
type BillingTestSettings = typeof defaultBillingSettings;
type TestRadioButton = {
  readonly textContent: string | null;
  getAttribute(name: string): string | null;
  click(): void;
};

function BillingSettingsHarness(props: {
  readonly initialSettings: BillingTestSettings;
  readonly onSaved?: (next: BillingTestSettings) => void;
}) {
  const [confirmed, setConfirmed] = React.useState(props.initialSettings);
  const settings = useGlobalSettings(
    confirmed,
    (next: BillingTestSettings) => {
      props.onSaved?.(next);
      setConfirmed(next);
    },
    translateEn,
  );
  return React.createElement(SettingsSection, {
    siteId: 'cn',
    signedIn: false,
    confirmedSettings: confirmed,
    settings,
    onDataPolicyChanged: () => undefined,
    t: translateEn,
  });
}

test('SettingsSection offers 5, 10, 15 and 30 minute billing windows and saves immediately', async (t) => {
  const { container, root } = setupDom(t);
  const calls: Array<{ url: string; body: unknown }> = [];
  let current = { ...defaultBillingSettings, billingMergeWindowMin: 0 };
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url: String(url), body });
    current = { ...current, ...body };
    return Response.json({ ok: true, settings: current });
  });
  const radios = (label: string) =>
    Array.from(
      container.querySelectorAll(`[aria-label="${label}"] button[role="radio"]`),
    ) as unknown as TestRadioButton[];
  const click = async (button: { click(): void }) => {
    await act(async () => {
      button.click();
    });
  };

  await act(async () => {
    root.render(React.createElement(BillingSettingsHarness, { initialSettings: current }));
  });

  assert.equal(radios('Window length').length, 0, 'window length is hidden while grouping by turn');
  const fixedWindow = radios('Billing grouping').find(
    (button) => button.textContent?.trim() === 'Fixed window',
  );
  assert.ok(fixedWindow, 'expected Fixed window billing grouping');
  await click(fixedWindow);

  const windows = radios('Window length');
  assert.deepEqual(
    windows.map((button) => button.textContent?.trim()),
    ['5 min', '10 min', '15 min', '30 min'],
  );
  assert.deepEqual(
    windows
      .filter((button) => button.getAttribute('aria-checked') === 'true')
      .map((button) => button.textContent?.trim()),
    ['15 min'],
  );
  assert.equal(container.querySelectorAll('.dp2-settings-row[data-sub="true"]').length, 1);

  const tenMinutes = windows.find((button) => button.textContent?.trim() === '10 min');
  assert.ok(tenMinutes, 'expected 10 min billing window');
  await click(tenMinutes);

  assert.deepEqual(calls, [
    {
      url: SETTINGS_PATH,
      body: { billingMergeMode: 'window', billingMergeWindowMin: 15 },
    },
    {
      url: SETTINGS_PATH,
      body: { billingMergeWindowMin: 10 },
    },
  ]);
  assert.equal(container.querySelector('.dp2-dirty-bar'), null);
});

test('SettingsSection keeps a previously configured non-preset billing window selected', async (t) => {
  const { container, root } = setupDom(t);
  const calls: Array<{ url: string; body: unknown }> = [];
  const initial: BillingTestSettings = {
    ...defaultBillingSettings,
    billingMergeMode: 'window',
    billingMergeWindowMin: 120,
  };
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url: String(url), body });
    return Response.json({ ok: true, settings: { ...initial, ...body } });
  });
  await act(async () => {
    root.render(React.createElement(BillingSettingsHarness, { initialSettings: initial }));
  });
  const radios = (label: string) =>
    Array.from(
      container.querySelectorAll(`[aria-label="${label}"] button[role="radio"]`),
    ) as unknown as TestRadioButton[];
  const click = async (button: { click(): void }) => {
    await act(async () => {
      button.click();
    });
  };

  const windows = radios('Window length');
  assert.deepEqual(
    windows.map((button) => button.textContent?.trim()),
    ['5 min', '10 min', '15 min', '30 min', '2 h'],
  );
  assert.deepEqual(
    windows
      .filter((button) => button.getAttribute('aria-checked') === 'true')
      .map((button) => button.textContent?.trim()),
    ['2 h'],
  );

  const tier400k = radios('Context window tier').find(
    (button) => button.textContent?.trim() === '400K',
  );
  assert.ok(tier400k, 'expected 400K context window tier');
  await click(tier400k);

  assert.deepEqual(calls, [{ url: SETTINGS_PATH, body: { contextWindowTier: 400_000 } }]);
  assert.deepEqual(
    radios('Window length')
      .filter((button) => button.getAttribute('aria-checked') === 'true')
      .map((button) => button.textContent?.trim()),
    ['2 h'],
  );
});

function ReadOnlyDataPolicyHarness() {
  const confirmed = {
    maxOutputTokens: 0,
    contextWindowTier: 0,
    stallGuardEnabled: true,
    stallGuardMaxContinues: 2,
    headerTimeoutSec: 300,
    firstContentTimeoutSec: 90,
    idleTimeoutSec: 600,
    imageMaxTotalMiB: 12,
    imageMaxPerImageMiB: 4,
    imageMaxCount: 10,
    imageMaxPixels: 0,
    vpcCaCertPath: '',
    vpcInsecureTls: false,
    debugTraceEnabled: false,
    debugTraceLogPath: '',
    billingSyncSessionTitle: false,
    billingMergeMode: 'turn' as const,
    billingMergeWindowMin: 15,
    billingPerTurn: true,
  };
  const settings = useGlobalSettings(confirmed, () => undefined, translateEn);
  return React.createElement(SettingsSection, {
    siteId: 'cn',
    signedIn: true,
    dataPolicy: { mode: 'private', modifiable: false, userType: 'org' },
    confirmedSettings: confirmed,
    settings,
    onDataPolicyChanged: () => undefined,
    t: translateEn,
  });
}

test('SettingsSection renders read-only data policy with a single status tag and description', async (t) => {
  const { container, root } = setupDom(t);
  await act(async () => {
    root.render(React.createElement(ReadOnlyDataPolicyHarness));
  });

  const privacyGroup = container.querySelector('.dp2-settings-group');
  assert.ok(privacyGroup);
  assert.equal(privacyGroup.querySelectorAll('.dp2-tag').length, 1);
  assert.match(privacyGroup.textContent ?? '', /Managed by organization admin/);
});

test('ComposerCredits hides for unrelated providers and renders formatted balance for QwenWork', async (t) => {
  const { container, root } = setupDom(t);
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    if (String(url).includes('site=intl')) {
      return Response.json({
        siteId: 'intl',
        status: 'signed-out',
      });
    }
    return Response.json({
      siteId: 'cn',
      status: 'signed-in',
      tierName: 'Enterprise',
      remaining: 1500,
      total: 2000,
    });
  });

  // Unrelated provider -> renders nothing
  await act(async () => {
    root.render(
      React.createElement(ComposerCredits, {
        t: translateEn,
        useProjection: () => ({ next: { provider: 'openai' } }),
      }),
    );
  });
  assert.equal(container.innerHTML, '');

  // Active QwenWork provider -> renders pill with formatted credits
  await act(async () => {
    root.render(
      React.createElement(ComposerCredits, {
        t: translateEn,
        useProjection: () => ({ next: { provider: 'qwenwork' } }),
        initialState: {
          siteId: 'cn',
          status: 'signed-in',
          tierName: 'Enterprise',
          remaining: 1500,
          total: 2000,
        },
      }),
    );
  });
  assert.match(container.textContent ?? '', /China \(\.cn\)/);
  assert.match(container.textContent ?? '', /1,500/);
  // dsh-provider-ui renders an inline mini progress bar derived from `percent` inside the pill.
  const miniBars = container.querySelectorAll('.dp2-quota-pill-bars .dp2-quota-mini-bar');
  assert.equal(miniBars.length, 1);
  const miniFill = miniBars[0]?.querySelector('.dp2-quota-mini-fill');
  assert.match(miniFill?.getAttribute('style') ?? '', /width:\s*75%/);
  // Opening the popover places Refresh in the header and omits close button + footer row (v1.2.0 API).
  const pill = container.querySelector('.dp2-quota-pill') as HTMLButtonElement | null;
  assert.ok(pill);
  await act(async () => {
    pill.click();
  });
  const popover = container.ownerDocument.querySelector('.dp2-quota-popover');
  assert.ok(popover);
  assert.equal(popover.getAttribute('aria-label'), 'China (.cn) · Enterprise');
  assert.equal(popover.querySelector('.dp2-overlay-close'), null);
  assert.equal(popover.querySelector('.dp2-quota-popover-footer'), null);
  assert.match(
    popover.querySelector('.dp2-overlay-head .dp2-overlay-actions')?.textContent ?? '',
    /Refresh/,
  );

  // Mobile compact="auto" hides pill label while keeping bars and renders Settings shortcut when provided.
  let settingsOpened = 0;
  await act(async () => {
    root.render(
      React.createElement(
        UiProvider,
        { isMobile: true, messages: buildUiMessages(translateEn) },
        React.createElement(ComposerCredits, {
          t: translateEn,
          useProjection: () => ({ next: { provider: 'qwenwork' } }),
          onOpenSettings: () => {
            settingsOpened += 1;
          },
          initialState: {
            siteId: 'cn',
            status: 'signed-in',
            tierName: 'Enterprise',
            remaining: 1500,
            total: 2000,
          },
        }),
      ),
    );
  });
  const compactPill = container.querySelector('.dp2-quota-pill') as HTMLButtonElement | null;
  assert.ok(compactPill);
  assert.equal(compactPill.getAttribute('data-compact'), 'true');
  assert.equal(container.querySelector('.dp2-quota-pill-label'), null);
  await act(async () => {
    compactPill.click();
  });
  const settingsBtn = container.ownerDocument.querySelector(
    '.dp2-quota-settings-btn',
  ) as HTMLButtonElement | null;
  assert.ok(settingsBtn, 'expected Settings shortcut button in quota popover footer');
  await act(async () => {
    settingsBtn.click();
  });
  assert.equal(settingsOpened, 1);

  // Signed-out / unavailable state omits the inline progress bar.
  await act(async () => {
    root.render(
      React.createElement(ComposerCredits, {
        t: translateEn,
        useProjection: () => ({ next: { provider: 'qwenwork-intl' } }),
        initialState: {
          siteId: 'intl',
          status: 'signed-out',
        },
      }),
    );
  });
  assert.equal(container.querySelectorAll('.dp2-quota-pill-bars').length, 0);
});

test('ModelsSection adapts to ModelList, prevents disabling the last enabled model, and toggles enabled models', async (t) => {
  const { container, root } = setupDom(t);
  const toggled: Array<{ id: string; enabled: boolean }> = [];

  await act(async () => {
    root.render(
      React.createElement(ModelsSection, {
        models: [
          {
            id: 'qwen4-max',
            name: 'Qwen4-Max',
            format: 'anthropic/messages',
            enabled: true,
            isDefault: true,
            supportsImages: true,
            contextWindow: 1_000_000,
          },
          {
            id: 'flash',
            name: 'Flash',
            format: 'openai/chat-completions',
            enabled: false,
            supportsImages: false,
            contextWindow: 200_000,
          },
        ],
        onToggle: (model: { id: string }, enabled: boolean) => {
          toggled.push({ id: model.id, enabled });
        },
        t: translateEn,
      }),
    );
  });

  const switches = Array.from(container.querySelectorAll('button[role="switch"]'));
  assert.equal(switches.length, 2);
  assert.equal(switches[0]?.hasAttribute('disabled'), false);
  assert.equal(switches[1]?.hasAttribute('disabled'), false);
  // Protocol wire format tags and internal chat-modes-v2 hints are omitted from user-facing model rows.
  assert.doesNotMatch(container.textContent ?? '', /Anthropic|OpenAI|chat-modes-v2/);
  assert.match(container.textContent ?? '', /1M · Vision/);
  // dsh-provider-ui does not render raw model ids under display names.
  assert.equal(container.querySelector('.dp2-model-row-id'), null);
  assert.doesNotMatch(container.textContent ?? '', /qwen4-max/);

  await act(async () => {
    (switches[1] as unknown as { click(): void }).click();
  });
  assert.deepEqual(toggled, [{ id: 'flash', enabled: true }]);

  // v1.3.0 enabled-only filter chip hides disabled models when toggled
  const enabledOnlyChip = Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === 'Enabled only',
  );
  assert.ok(enabledOnlyChip, 'expected Enabled only filter chip');
  await act(async () => {
    enabledOnlyChip.click();
  });
  assert.equal(container.querySelectorAll('button[role="switch"]').length, 1);

  // v1.3.0 loading skeleton renders when models are empty and loading=true
  await act(async () => {
    root.render(
      React.createElement(ModelsSection, {
        models: [],
        loading: true,
        onToggle: () => undefined,
        t: translateEn,
      }),
    );
  });
  assert.ok(container.querySelector('.dp2-model-skeleton'), 'expected loading skeleton rows');
});

test('PluginCard applies model switches optimistically and rolls back when saving fails', async (t) => {
  const { container, root } = setupDom(t);
  const toggleCalls: Array<{ body: unknown; respond: (response: Response) => void }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.startsWith(MODELS_TOGGLE_PATH)) {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      return await new Promise<Response>((resolve) => {
        toggleCalls.push({ body, respond: resolve });
      });
    }
    if (u.startsWith(STATUS_PATH)) {
      return Response.json({
        provider: 'qwenwork',
        siteId: 'cn',
        siteLabel: 'China',
        gateway: '',
        status: 'signed-in',
        models: [
          {
            id: 'qwen4-max',
            name: 'Qwen4-Max',
            format: 'anthropic/messages',
            enabled: true,
            description: '',
            contextWindow: 1_000_000,
            supportsImages: true,
            rate: null,
          },
          {
            id: 'flash',
            name: 'Flash',
            format: 'openai/chat-completions',
            enabled: false,
            description: '',
            contextWindow: 200_000,
            supportsImages: false,
            rate: null,
          },
        ],
      });
    }
    return Response.json({});
  });

  await act(async () => {
    root.render(React.createElement(PluginCard, { t: translateEn }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  const modelsTab = Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === 'Models',
  );
  assert.ok(modelsTab, 'expected Models tab');
  await act(async () => {
    modelsTab.click();
  });

  const flashSwitch = () => container.querySelector('button[role="switch"][aria-label="Flash"]');
  assert.equal(flashSwitch()?.getAttribute('aria-checked'), 'false');

  // The switch flips immediately while the save request is still pending.
  await act(async () => {
    (flashSwitch() as unknown as { click(): void }).click();
  });
  assert.equal(toggleCalls.length, 1);
  assert.deepEqual(toggleCalls[0]?.body, { model: 'flash', enabled: true });
  assert.equal(flashSwitch()?.getAttribute('aria-checked'), 'true');

  await act(async () => {
    toggleCalls[0]?.respond(
      Response.json({ ok: true, siteId: 'cn', model: 'flash', enabled: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(flashSwitch()?.getAttribute('aria-checked'), 'true');

  // Disabling is immediate too, and a rejected save rolls the switch back.
  await act(async () => {
    (flashSwitch() as unknown as { click(): void }).click();
  });
  assert.equal(toggleCalls.length, 2);
  assert.deepEqual(toggleCalls[1]?.body, { model: 'flash', enabled: false });
  assert.equal(flashSwitch()?.getAttribute('aria-checked'), 'false');

  await act(async () => {
    toggleCalls[1]?.respond(
      Response.json({ error: 'toggle-failed', hint: 'nope' }, { status: 400 }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(flashSwitch()?.getAttribute('aria-checked'), 'true');
  assert.match(container.textContent ?? '', /Failed to save the model switch: nope/);

  // Model toggle error notice offers a one-click retry action
  const retryButton = Array.from(
    container.querySelectorAll('.dp2-notice .dp2-notice-actions button'),
  ).find((b) => b.textContent?.trim() === 'Retry') as HTMLButtonElement | undefined;
  assert.ok(retryButton, 'expected Retry button inside model toggle error notice');
  await act(async () => {
    retryButton.click();
  });
  assert.equal(toggleCalls.length, 3);
  assert.deepEqual(toggleCalls[2]?.body, { model: 'flash', enabled: false });
  assert.equal(flashSwitch()?.getAttribute('aria-checked'), 'false');
});

test('QuotaBar renders QuotaProgressBar and SegmentedQuotaBar for wallet buckets', async (t) => {
  const { container, root } = setupDom(t);
  await act(async () => {
    root.render(
      React.createElement(QuotaBar, {
        status: {
          siteId: 'cn',
          status: 'signed-in',
          remaining: 1500,
          total: 2000,
          wallets: { dailyBalance: 50, monthlyBalance: 400, longtermBalance: 1050 },
          nextResetAt: '2026-12-28T00:00:00Z',
        },
        t: translateEn,
      }),
    );
  });

  assert.ok(container.querySelector('[role="progressbar"]'), 'expected QuotaProgressBar');
  assert.ok(container.querySelector('.dp2-segmented-quota'), 'expected SegmentedQuotaBar');
  assert.ok(
    container.querySelector('.dp2-text[data-size="xs"][data-tone="muted"]'),
    'expected QuotaBar reset time rendered via dsh-provider-ui Text primitive',
  );
  assert.match(container.textContent ?? '', /75% remaining/);
  assert.match(container.textContent ?? '', /Daily/);
  assert.match(container.textContent ?? '', /Monthly/);
  assert.match(container.textContent ?? '', /Long-term/);
  assert.match(container.textContent ?? '', /Next reset:/);
  assert.doesNotMatch(container.textContent ?? '', /T00:00:00Z/);
});

test('IdentitiesSection switches from an organization to the separate personal identity', async (t) => {
  const { container, root } = setupDom(t);
  let switchedCount = 0;
  const identities = parseIdentitiesPayload(
    {
      c_site_user: { user_id: 'u1' },
      identities: [
        {
          user_id: 'u2',
          org_id: 'org-1',
          org_name: 'Acme Corp',
          team_id: 'team-1',
          status: 'active',
        },
      ],
    },
    normalizeCredential(
      { token: 'fixture', user: { id: 'u2', organizationId: 'org-1', teamId: 'team-1' } },
      'cn',
    ),
  );
  const switches: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(url), 'https://dsh.local');
    if (pathname === IDENTITIES_PATH && init?.method === 'GET') {
      return Response.json({ siteId: 'cn', identities });
    }
    if (pathname === IDENTITIES_SWITCH_PATH && init?.method === 'POST') {
      switches.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, siteId: 'cn' });
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  await act(async () => {
    root.render(
      React.createElement(IdentitiesSection, {
        siteId: 'cn',
        onSwitched: async () => {
          switchedCount += 1;
        },
        t: translateEn,
      }),
    );
  });

  const loadBtn = Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes('Load identities'),
  );
  assert.ok(loadBtn);
  const groupTitle = container.querySelector('.dp2-settings-group-title')?.textContent?.trim();
  const rowTitle = container.querySelector('.dp2-settings-row-title')?.textContent?.trim();
  assert.ok(
    groupTitle && rowTitle && groupTitle !== rowTitle,
    'group and row headings must not duplicate',
  );
  await act(async () => {
    loadBtn.click();
  });
  assert.match(container.textContent ?? '', /Acme Corp/);
  // Non-current identities must not leak raw backend target codes ('c'/'b') as tags.
  const identityTags = Array.from(container.querySelectorAll('.dp2-tag')).map((el) =>
    el.textContent?.trim(),
  );
  assert.deepEqual(identityTags, ['Current']);

  const switchBtn = Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === 'Switch',
  );
  assert.ok(switchBtn);
  await act(async () => {
    switchBtn.click();
  });
  assert.equal(switchedCount, 1);
  assert.deepEqual(switches, [{ target: 'c' }]);
});

test('PluginCard respects read-only host form state in embedded plugin config view', async (t) => {
  const { container, root } = setupDom(t);
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ siteId: 'cn', status: 'signed-out', models: [] }),
  );

  await act(async () => {
    root.render(
      React.createElement(PluginCard, {
        t: translateEn,
        view: 'page',
        form: {
          state: {
            status: 'ready',
            value: {},
            base: {},
            user: {},
            revision: 1,
            writable: false,
          },
          mutate: async () => false,
        },
      }),
    );
  });

  const page = container.querySelector('.dp2-settings-page');
  assert.equal(page?.getAttribute('data-readonly'), 'true');
  const fieldset = container.querySelector('fieldset.dp2-settings-fieldset');
  assert.equal(fieldset?.hasAttribute('disabled'), true);
});

test('client apply() registers settings, icon, composer quota, and per-turn credit slots', () => {
  const injectedDeps: string[][] = [];
  const injectedSlots: string[] = [];
  const registered: Array<{
    options: { name: string; id?: string; key?: string; order?: number; locale?: string };
    component: unknown;
  }> = [];
  const disposers: Array<() => void> = [];
  const disposedSlots: string[] = [];
  const disposedInjections: string[] = [];

  const slots = {
    inject(name: string, callback: () => () => void) {
      injectedSlots.push(name);
      const unregister = callback();
      return () => {
        disposedInjections.push(name);
        unregister();
      };
    },
    register(
      options: { name: string; id?: string; key?: string; order?: number },
      component: unknown,
    ) {
      assert.equal(typeof options, 'object');
      assert.equal(typeof options.name, 'string');
      assert.equal(typeof component, 'function');
      registered.push({ options, component });
      return () => {
        disposedSlots.push(options.name);
      };
    },
  };

  const openedBundles: string[] = [];
  const fakeCtx = {
    effect(fn: () => (() => void) | undefined) {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return () => d?.();
    },
    get(service: string) {
      if (service === 'pluginNavigation') {
        return {
          openBundle: (pkgName: string) => {
            openedBundles.push(pkgName);
          },
        };
      }
      return undefined;
    },
    inject(deps: string[], callback: (scope: { slots: typeof slots }) => () => void) {
      injectedDeps.push([...deps]);
      const cleanup = callback({ slots });
      return { dispose: cleanup };
    },
    locale: {
      register: () => () => undefined,
      bind: () => translateEn,
    },
  };

  applyClientPlugin(fakeCtx);
  assert.deepEqual(injectedDeps, [
    ['slots', 'theme', 'uiResponsive'],
    ['slots', 'theme', 'uiResponsive'],
    ['slots', 'theme', 'uiResponsive'],
  ]);
  const slotNames = registered.map((entry) => entry.options.name).sort();
  assert.deepEqual(slotNames, [
    'conversation.chat.turnTail',
    'conversation.input.right',
    'plugins.bundle.config',
    'settings.section',
    'settings.section.icon',
  ]);
  assert.deepEqual(injectedSlots.sort(), slotNames);

  const byName = new Map(registered.map((entry) => [entry.options.name, entry.options]));
  assert.equal(byName.get('settings.section')?.id, 'qwenwork');
  assert.equal(byName.get('settings.section')?.locale, 'settings.qwenwork');
  assert.equal(byName.get('settings.section.icon')?.id, 'qwenwork');
  assert.equal(byName.get('plugins.bundle.config')?.key, 'dsh-qwenwork-connect');
  assert.equal(byName.get('plugins.bundle.config')?.locale, 'settings.qwenwork');
  assert.equal(byName.get('plugins.bundle.config')?.id, undefined);
  assert.equal(byName.get('conversation.input.right')?.id, 'dsh-qwenwork-connect-composer-credits');
  assert.equal(byName.get('conversation.input.right')?.locale, 'settings.qwenwork');
  const composerInject = (
    byName.get('conversation.input.right') as {
      inject?: (sessionId: string) => { onOpenSettings?: () => void };
    }
  )?.inject;
  assert.equal(typeof composerInject, 'function');
  composerInject?.('session-1').onOpenSettings?.();
  assert.deepEqual(openedBundles, ['dsh-qwenwork-connect']);
  assert.equal(byName.get('conversation.chat.turnTail')?.id, 'dsh-qwenwork-connect-turn-credits');
  assert.equal(byName.get('conversation.chat.turnTail')?.locale, 'settings.qwenwork');
  assert.equal(byName.get('conversation.chat.turnTail')?.order, 40);

  // Bundle config slot renders only for view === 'page'
  const bundleConfigComponent = registered.find(
    (entry) => entry.options.name === 'plugins.bundle.config',
  )?.component as (props: { view: string }) => unknown;
  assert.equal(bundleConfigComponent({ view: 'summary' }), null);

  for (const dispose of disposers) dispose();
  assert.deepEqual(disposedSlots.sort(), slotNames);
  assert.deepEqual(disposedInjections.sort(), slotNames);
});

test('TurnBillingBadge renders free/unattributed/paid states and skips turn fetch when disabled', async () => {
  const win = new Window();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevFetch = globalThis.fetch;
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const requested: string[] = [];
  const turnWithoutUsage = {
    turn: 1,
    status: 'closed',
    steps: [],
    data: { get: () => undefined },
    start: { seq: 0, type: 'turn/start', time: 1_700_000_000_000 },
    end: { seq: 1, type: 'turn/end', time: 1_700_000_005_000 },
  };
  let perTurnEnabled = false;
  const baseBillingReply: Record<string, unknown> = {
    ok: true,
    siteId: 'cn',
    sessionId: 's-1',
    turn: 1,
    mergeMode: 'turn',
    match: 'span',
    credits: 0,
    transactions: 0,
    subtaskCount: 0,
    settling: false,
    session: { credits: 0, rows: 0 },
    fetchedAt: Date.now(),
  };
  let billingReply: Record<string, unknown> = { ...baseBillingReply };
  globalThis.fetch = (async (url: string | URL | Request) => {
    const target = String(url);
    requested.push(target);
    if (target.startsWith(SETTINGS_PATH)) {
      return new Response(
        JSON.stringify({ ok: true, settings: { billingPerTurn: perTurnEnabled } }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    }
    return new Response(JSON.stringify(billingReply), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const host = win.document.createElement('div');
  win.document.body.appendChild(host);
  let root = createRoot(host as unknown as Element);
  try {
    // Disabled setting: zero requests to BILLING_TURN_PATH even on first mount.
    await act(async () => {
      root.render(
        React.createElement(TurnBillingBadge, {
          sessionId: 's-disabled',
          turn: turnWithoutUsage,
          t: translateEn,
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    assert.equal(requested.filter((u) => u.startsWith(BILLING_TURN_PATH)).length, 0);
    assert.equal(host.textContent, '');

    // Remount after enabling the flag to verify paid/free/unattributed/unavailable rendering.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(host as unknown as Element);
    perTurnEnabled = true;
    await readBillingPerTurn(true);
    const cases: Array<{
      sessionId: string;
      reply: Record<string, unknown>;
      expectText: RegExp;
      forbidText?: RegExp;
      expectTitle?: RegExp;
    }> = [
      {
        sessionId: 's-free',
        reply: {
          ...baseBillingReply,
          sessionId: 's-free',
          match: 'span',
          credits: 0,
          transactions: 0,
          session: { credits: 0, rows: 0 },
        },
        expectText: /Requests:\s*0.*Credits:\s*0\.00.*Session total:\s*0\.00/,
      },
      {
        sessionId: 's-tiny',
        reply: {
          ...baseBillingReply,
          sessionId: 's-tiny',
          match: 'exact',
          credits: 0.0025,
          transactions: 1,
          session: { credits: 0.0075, rows: 2 },
        },
        expectText: /Requests:\s*1.*Credits:\s*0\.0025.*Session total:\s*0\.0075/,
      },
      {
        sessionId: 's-denied',
        reply: {
          ...baseBillingReply,
          sessionId: 's-denied',
          match: 'none',
          incomplete: true,
          error: { code: 'LEDGER_DENIED', message: 'denied', retryable: false },
        },
        expectText: /Requests:\s*--.*Credits unavailable.*Session total:\s*--/,
        expectTitle: /denied/,
      },
      {
        sessionId: 's-legacy',
        reply: {
          ...baseBillingReply,
          sessionId: 's-legacy',
          match: 'span',
          error: { code: 'LEDGER_UNAVAILABLE', message: 'failed', retryable: true },
        },
        expectText: /Requests:\s*--.*Credits unavailable.*Session total:\s*--/,
      },
      {
        sessionId: 's-exact',
        reply: {
          ...baseBillingReply,
          sessionId: 's-exact',
          match: 'exact',
          credits: 5.94,
          transactions: 31,
          session: { credits: 10.09, rows: 2 },
        },
        expectText: /Requests:\s*31.*Credits:\s*5\.94(?!~).*Session total:\s*10\.09/,
      },
      {
        sessionId: 's-unconfirmed',
        reply: {
          ...baseBillingReply,
          match: 'exact',
          unconfirmed: true,
          transactionsAvailable: false,
          sessionTotalAvailable: false,
        },
        expectText: /Requests:\s*--.*Charge unconfirmed/,
        forbidText: /Session total/,
        expectTitle: /search and other tool charges may be excluded/,
      },
      {
        sessionId: 's-no-count',
        reply: {
          ...baseBillingReply,
          match: 'exact',
          credits: 1.25,
          transactionsAvailable: false,
          sessionTotalAvailable: false,
        },
        expectText: /Requests:\s*--.*Credits:\s*1\.25/,
        forbidText: /Session total/,
      },
      {
        sessionId: 's-native',
        reply: {
          ...baseBillingReply,
          sessionId: 's-native',
          match: 'exact',
          credits: 5.94,
          transactions: 31,
          session: { credits: 0, rows: 0 },
          sessionTotalAvailable: false,
        },
        expectText: /Requests:\s*31.*Credits:\s*5\.94/,
        forbidText: /Session total/,
      },
      {
        sessionId: 's-paid',
        reply: {
          ...baseBillingReply,
          sessionId: 's-paid',
          match: 'span',
          credits: 5.94,
          transactions: 31,
          session: { credits: 10.09, rows: 2 },
        },
        expectText: /Requests:\s*31.*Credits:\s*5\.94.*Session total:\s*10\.09/,
      },
      {
        sessionId: 's-unattr',
        reply: {
          ...baseBillingReply,
          sessionId: 's-unattr',
          match: 'none',
          session: { credits: 5, rows: 1 },
        },
        expectText: /Requests:\s*--.*Credits:\s*--.*Session total:\s*5\.00/,
      },
      {
        // Gap-ridden ledger with partial rows: never render the partial sum as settled.
        sessionId: 's-incomplete',
        reply: {
          ...baseBillingReply,
          sessionId: 's-incomplete',
          match: 'exact',
          incomplete: true,
          credits: 2.5,
          transactions: 3,
          session: { credits: 5, rows: 1 },
          error: { code: 'LEDGER_UNAVAILABLE', message: 'ledger read failed', retryable: true },
        },
        expectText: /Requests:\s*3.*Credits:\s*2\.50.*Session total:\s*5\.00.*Incomplete ledger/,
        expectTitle: /Incomplete ledger.*ledger read failed/,
      },
      {
        sessionId: 's-unavail',
        reply: {
          ...baseBillingReply,
          sessionId: 's-unavail',
          match: 'none',
          session: { credits: 0, rows: 0 },
        },
        expectText: /Credits unavailable.*Session total:\s*--/,
      },
    ];
    for (const c of cases) {
      billingReply = c.reply;
      await act(async () => {
        root.render(
          React.createElement(TurnBillingBadge, {
            sessionId: c.sessionId,
            turn: turnWithoutUsage,
            t: translateEn,
          }),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      assert.match(host.textContent ?? '', c.expectText);
      assert.match(host.textContent ?? '', /^QwenWork/);
      if (c.forbidText !== undefined) {
        assert.doesNotMatch(host.textContent ?? '', c.forbidText);
      }
      if (c.expectTitle !== undefined) {
        assert.match(
          host.querySelector('.dp2-turn-usage')?.getAttribute('title') ?? '',
          c.expectTitle,
        );
      }
    }
    // Later blocks read the last response fixture from the shared mutable variable.
    billingReply = { ...baseBillingReply, sessionId: 's-unavail', match: 'none' };

    // Non-QwenWork turn (`routes` present without QwenWork provider) renders null with zero requests.
    const beforeThirdParty = requested.filter((u) => u.startsWith(BILLING_TURN_PATH)).length;
    await act(async () => {
      root.render(
        React.createElement(TurnBillingBadge, {
          sessionId: 's-antigravity',
          turn: {
            ...turnWithoutUsage,
            data: {
              get: (key: string) =>
                key === 'turn-tail'
                  ? { tokenUsage: { routes: [{ provider: 'antigravity', model: 'gemini' }] } }
                  : undefined,
            },
          },
          t: translateEn,
        }),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.equal(requested.filter((u) => u.startsWith(BILLING_TURN_PATH)).length, beforeThirdParty);
    assert.equal(host.textContent, '');

    // invalidateBilling clears cached entries and forces mounted badges to refetch.
    billingReply = {
      ...baseBillingReply,
      sessionId: 's-invalidate',
      match: 'exact',
      credits: 1.5,
      transactions: 2,
      sessionTotalAvailable: false,
    };
    await act(async () => {
      root.render(
        React.createElement(TurnBillingBadge, {
          sessionId: 's-invalidate',
          turn: turnWithoutUsage,
          t: translateEn,
        }),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.match(host.textContent ?? '', /Credits:\s*1\.50/);
    billingReply = { ...billingReply, credits: 2.75 };
    await act(async () => {
      invalidateBilling();
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.match(host.textContent ?? '', /Credits:\s*2\.75/);

    // Host NOT_BILLED hides the row cleanly even if routes were unavailable.
    billingReply = {
      ...billingReply,
      sessionId: 's-not-billed',
      match: 'none',
      session: { credits: 0, rows: 0 },
      error: { code: 'NOT_BILLED', message: 'not billed', retryable: false },
    };
    await act(async () => {
      root.render(
        React.createElement(TurnBillingBadge, {
          sessionId: 's-not-billed',
          turn: {
            ...turnWithoutUsage,
          },
          t: translateEn,
        }),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.equal(host.textContent, '');

    // Partial/cached error surfaces in tooltip and warn tone instead of failing silently.
    billingReply = {
      ...billingReply,
      siteId: 'intl',
      sessionId: 's-cached-err',
      match: 'span',
      credits: 2.5,
      transactions: 3,
      session: { credits: 2.5, rows: 1 },
      error: { code: 'LEDGER_UNAVAILABLE', message: 'upstream hiccup', retryable: true },
    };
    await act(async () => {
      root.render(
        React.createElement(TurnBillingBadge, {
          sessionId: 's-cached-err',
          turn: {
            ...turnWithoutUsage,
            data: {
              get: (key: string) =>
                key === 'turn-tail'
                  ? { tokenUsage: { routes: [{ provider: 'qwenwork-intl', model: 'pro' }] } }
                  : undefined,
            },
          },
          t: translateEn,
        }),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    assert.match(host.textContent ?? '', /^QwenWork \(\.ai\)/);
    assert.match(
      host.querySelector('.dp2-turn-usage')?.getAttribute('title') ?? '',
      /upstream hiccup/,
    );
    assert.ok(host.querySelector('.dp2-turn-usage-item[data-tone="warn"]'));
    assert.ok(
      requested.some((u) => u.includes('sessionId=s-cached-err') && u.includes('site=intl')),
    );

    // Instant hide when settings toggle turns billingPerTurn off.
    await act(async () => {
      setBillingPerTurn(false);
    });
    assert.equal(host.textContent, '');
  } finally {
    await act(async () => {
      root.unmount();
    });
    Object.assign(globalThis, {
      window: prevWindow,
      document: prevDocument,
      fetch: prevFetch,
      IS_REACT_ACT_ENVIRONMENT: prevActEnv,
    });
    await win.happyDOM.close();
  }
});

test('PluginCard renders multi-account cards, switches active account, and ComposerCredits displays active account name', async (t) => {
  const { container, root } = setupDom(t);
  const requests: Array<{ url: string; method: string; body?: unknown }> = [];
  let activeId = 'acc-aaaa1111';

  const makeStatus = () => {
    const accounts = [
      {
        id: 'acc-aaaa1111',
        alias: 'Personal',
        active: activeId === 'acc-aaaa1111',
        status: 'signed-in' as const,
        nickname: 'Alice',
        account: 'alice@example.com',
        accountTarget: 'c' as const,
        loginMethod: 'pat' as const,
        createdAt: 1,
        remaining: 150,
        total: 300,
        tierName: 'Free',
      },
      {
        id: 'acc-bbbb2222',
        alias: 'Work',
        active: activeId === 'acc-bbbb2222',
        status: 'signed-in' as const,
        nickname: 'Bob',
        account: 'bob@example.com',
        organizationName: 'Acme',
        accountTarget: 'biz' as const,
        loginMethod: 'device-flow' as const,
        createdAt: 2,
        remaining: 900,
        total: 1000,
        tierName: 'Pro',
      },
    ];
    const current = accounts.find((a) => a.id === activeId)!;
    return {
      status: 'signed-in' as const,
      provider: 'qwenwork',
      siteId: 'cn' as const,
      siteLabel: 'QwenWork',
      gateway: 'https://gateway.qwenwork.cn',
      activeAccountId: current.id,
      accountAlias: current.alias,
      nickname: current.nickname,
      account: current.account,
      remaining: current.remaining,
      total: current.total,
      tierName: current.tierName,
      accounts,
      models: [],
    };
  };

  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url: u, method, body });

    if (u.startsWith(STATUS_PATH)) {
      return Response.json(makeStatus());
    }
    if (u.startsWith(ACCOUNTS_ACTIVATE_PATH)) {
      activeId = (body as { accountId: string }).accountId;
      return Response.json({ ok: true, siteId: 'cn', activeAccountId: activeId });
    }
    if (u.startsWith(ACCOUNTS_RENAME_PATH)) {
      return Response.json({ ok: true, siteId: 'cn', ...(body as object) });
    }
    if (u.startsWith(ACCOUNTS_REMOVE_PATH)) {
      return Response.json({
        ok: true,
        siteId: 'cn',
        removed: true,
        removedId: (body as { accountId: string }).accountId,
        activeAccountId: 'acc-aaaa1111',
      });
    }
    return Response.json({});
  });

  await act(async () => {
    root.render(React.createElement(PluginCard, { t: translateEn, initialState: makeStatus() }));
  });

  assert.match(container.textContent ?? '', /Personal/);
  assert.match(container.textContent ?? '', /Work/);
  assert.match(container.textContent ?? '', /Active/);
  assert.match(container.textContent ?? '', /Add Account/);
  assert.match(container.textContent ?? '', /Active account: Personal/);

  const useButton = Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === 'Use',
  );
  assert.ok(useButton, 'expected Use button on inactive account card');
  await act(async () => {
    useButton.click();
  });
  assert.ok(
    requests.some(
      (r) =>
        r.url.startsWith(ACCOUNTS_ACTIVATE_PATH) &&
        (r.body as { accountId?: string })?.accountId === 'acc-bbbb2222',
    ),
    'expected activate request for Work account',
  );

  // ComposerCredits shows active account alias when multiple accounts exist
  await act(async () => {
    root.render(
      React.createElement(ComposerCredits, {
        t: translateEn,
        useProjection: () => ({ next: { provider: 'qwenwork' } }),
        initialState: makeStatus(),
      }),
    );
  });
  assert.match(container.textContent ?? '', /China \(\.cn\) · Work · 900/);
});

test('PluginCard binds identity and privacy actions to the displayed account across status changes', async (t) => {
  const { container, root } = setupDom(t);
  const siteId = 'intl';
  let activeAccountId = 'acc-a';
  const policy = { mode: 'private', modifiable: true, userType: 'personal' };
  const pending = Promise.withResolvers<Response>();
  const identityQueries: string[] = [];
  const writes: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(String(url), 'https://dsh.local');
    if (pathname === STATUS_PATH) {
      return Response.json({
        siteId,
        activeAccountId,
        status: 'signed-in',
        nickname: activeAccountId,
        settings: defaultBillingSettings,
        dataPolicy: policy,
      });
    }
    if (pathname === IDENTITIES_PATH) {
      identityQueries.push(searchParams.toString());
      return Response.json({
        siteId,
        accountId: searchParams.get('accountId'),
        identities: [{ target: 'c', userId: 'person', status: 'active', current: false }],
      });
    }
    writes.push({ pathname, site: searchParams.get('site'), body: JSON.parse(String(init?.body)) });
    if (pathname === DATA_POLICY_PATH) return pending.promise;
    return Response.json({ ok: true, siteId, accountId: 'acc-a' });
  });

  const click = async (label: string) => {
    const button = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label,
    );
    assert.ok(button, `missing button: ${label}`);
    await act(async () => {
      button.click();
    });
  };
  await act(async () => {
    root.render(React.createElement(PluginCard, { initialSite: siteId, t: translateEn }));
  });
  await click('Load identities');
  await click('Switch');
  await click('Advanced');
  await click('Share conversations');
  assert.deepEqual(identityQueries, ['site=intl&accountId=acc-a']);
  assert.deepEqual(writes, [
    { pathname: IDENTITIES_SWITCH_PATH, site: siteId, body: { target: 'c', accountId: 'acc-a' } },
    { pathname: DATA_POLICY_PATH, site: siteId, body: { mode: 'shared', accountId: 'acc-a' } },
  ]);

  // A status poll observes another tab's switch to B before A's privacy response arrives.
  activeAccountId = 'acc-b';
  await act(async () => {
    await fetchSiteStatus(siteId, { force: true });
  });
  await act(async () => {
    pending.resolve(Response.json({ siteId, dataPolicy: { ...policy, mode: 'shared' } }));
  });
  const toggle = container.querySelector('button[aria-label="Share conversations"]');
  assert.equal(toggle?.getAttribute('aria-checked'), 'false');
  assert.equal(toggle?.hasAttribute('disabled'), false);
});

test('dsh-provider-ui 2 contract: flex Row inputs, Notice.action slot, Text primitives, and TurnUsageLine user-select', async (t) => {
  const { container, root } = setupDom(t);
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    const u = String(url);
    if (u.startsWith(LOGIN_START_PATH)) {
      return Response.json({ url: 'https://auth.example.test/authorize' });
    }
    if (u.startsWith(LOGIN_CANCEL_PATH)) {
      return Response.json({ ok: true });
    }
    return Response.json({ siteId: 'cn', status: 'signed-out' });
  });
  t.mock.method(globalThis.window, 'open', () => null);

  await act(async () => {
    root.render(
      React.createElement(
        UiProvider,
        null,
        React.createElement(PluginCard, {
          t: translateEn,
          initialState: { siteId: 'cn', status: 'signed-out' },
        }),
      ),
    );
  });

  // SecretInput is a direct child of Row (flex control-box, no redundant wrapper div).
  assert.ok(
    container.querySelector('.dp2-row > .dp2-secret-input'),
    'expected SecretInput as direct flex child of Row',
  );

  // Browser login pending notice places Cancel button inside native Notice.action slot.
  const signInButton = Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === 'Sign in',
  );
  assert.ok(signInButton, 'expected Sign in button');
  await act(async () => {
    signInButton.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const cancelInActions = Array.from(
    container.querySelectorAll('.dp2-notice .dp2-notice-actions button'),
  ).find((b) => b.textContent?.trim() === 'Cancel sign-in') as HTMLButtonElement | undefined;
  assert.ok(cancelInActions, 'expected Cancel sign-in button inside native .dp2-notice-actions');
  await act(async () => {
    cancelInActions.click();
  });

  // Mounted stylesheet from dsh-provider-ui 2 keeps TurnUsageLine text selectable under DSH RC1.
  const styles = Array.from(container.ownerDocument.querySelectorAll('style'))
    .map((el) => el.textContent ?? '')
    .join('\n');
  assert.match(styles, /\.dp2-turn-usage[^{]*\{[^}]*user-select:\s*text/);
});
