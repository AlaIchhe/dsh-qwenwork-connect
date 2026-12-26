import {
  Button,
  type DshPluginConfigViewProps,
  type DshSettingsSectionProps,
  Notice,
  type OptimisticSettingsState,
  SegmentedControl,
  SettingsPage,
  SettingsTabs,
  Stack,
  Text,
  useOptimisticSettings,
} from 'dsh-provider-ui';
import { useCallback, useMemo, useRef, useState } from 'react';
import {
  type CardModelItem,
  type DataPolicyState,
  MODELS_TOGGLE_PATH,
  type PluginSettingsSnapshot,
  type SiteStatusResponse,
} from '../../shared/contracts.js';
import { SITE_CN, SITE_IDS, type SiteId } from '../../shared/sites.js';
import { useAbortableActions } from '../hooks.js';
import { getClientTranslator, siteLabel, type TranslateFn } from '../i18n.js';
import { errorMessage, requestJson } from '../request.js';
import { fetchSiteStatus, patchSiteStatus, useSiteStatus } from '../store.js';
import { AccountSection } from './AccountSection.js';
import { IdentitiesSection } from './IdentitiesSection.js';
import { ModelsSection } from './ModelsSection.js';
import { SettingsSection, type UiSettings, useGlobalSettings } from './SettingsSection.js';

type Tab = 'account' | 'models' | 'advanced';

function AccountTabIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="5.25" r="2.75" />
      <path d="M2.75 13.5c.6-2.4 2.65-3.75 5.25-3.75s4.65 1.35 5.25 3.75" />
    </svg>
  );
}

function ModelsTabIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.25L13.75 5.25L8 8.25L2.25 5.25L8 2.25Z" />
      <path d="M2.25 8L8 11L13.75 8" />
      <path d="M2.25 10.75L8 13.75L13.75 10.75" />
    </svg>
  );
}

function AdvancedTabIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 4.25h1.5m3 0h6.5" />
      <circle cx="5.5" cy="4.25" r="1.5" />
      <path d="M2.5 8h6.5m3 0h1.5" />
      <circle cx="10.5" cy="8" r="1.5" />
      <path d="M2.5 11.75h2.5m3 0h5.5" />
      <circle cx="6.5" cy="11.75" r="1.5" />
    </svg>
  );
}

export type PluginCardProps = Partial<DshSettingsSectionProps> &
  Partial<DshPluginConfigViewProps> & {
    readonly t?: TranslateFn;
    readonly initialSite?: SiteId;
    readonly initialState?: SiteStatusResponse | null;
  };

export function PluginCard(props: PluginCardProps) {
  const t = props.t ?? getClientTranslator();
  const [tab, setTab] = useState<Tab>('account');
  const [activeSite, setActiveSite] = useState<SiteId>(props.initialSite ?? SITE_CN);
  const writable = props.form ? props.form.state.writable : true;

  const state = useSiteStatus(activeSite, true, {
    initialState: props.initialState,
    errorPrefix: t('requestFailed'),
  });

  const confirmedContextTierRef = useRef<number | undefined>(state?.settings?.contextWindowTier);
  if (state?.settings) {
    confirmedContextTierRef.current = state.settings.contextWindowTier;
  }

  const handleSettingsSaved = useCallback((nextSettings: PluginSettingsSnapshot) => {
    const contextChanged =
      confirmedContextTierRef.current !== undefined &&
      confirmedContextTierRef.current !== nextSettings.contextWindowTier;
    confirmedContextTierRef.current = nextSettings.contextWindowTier;
    for (const siteId of SITE_IDS) {
      patchSiteStatus(
        siteId,
        (prev) => (prev ? { ...prev, settings: nextSettings } : prev),
        contextChanged ? 'normal' : undefined,
      );
    }
  }, []);

  const globalSettings = useGlobalSettings(state?.settings, handleSettingsSaved, t);

  // A new site must never inherit pending actions, credentials or notices from another.
  return (
    <SettingsPage
      title={t('title')}
      readOnly={!writable}
      actions={
        <SegmentedControl
          ariaLabel={t('siteSwitchAria')}
          value={activeSite}
          onChange={setActiveSite}
          options={SITE_IDS.map((id) => ({ value: id, label: siteLabel(t, id) }))}
        />
      }
    >
      <SitePanel
        key={activeSite}
        t={t}
        state={state}
        activeSite={activeSite}
        tab={tab}
        setTab={setTab}
        settings={globalSettings}
      />
    </SettingsPage>
  );
}

function SitePanel(props: {
  readonly t: TranslateFn;
  readonly state: SiteStatusResponse | null;
  readonly activeSite: SiteId;
  readonly tab: Tab;
  readonly setTab: (value: Tab) => void;
  readonly settings: OptimisticSettingsState<UiSettings>;
}) {
  const { t, state, activeSite, tab, setTab } = props;
  const actions = useAbortableActions();
  const [refreshBusy, setRefreshBusy] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [identitiesBusy, setIdentitiesBusy] = useState(false);
  const [modelRev, setModelRev] = useState(0);

  const modelSource = useMemo<Record<string, boolean>>(() => {
    const map: Record<string, boolean> = {};
    for (const model of state?.models ?? []) {
      map[model.id] = model.enabled !== false;
    }
    return map;
  }, [state?.models]);

  const modelToggles = useOptimisticSettings<Record<string, boolean>>({
    source: modelSource,
    revision: modelRev,
    rejectedMessage: t('toggleFailed'),
    onCommit: async (patch) => {
      for (const [modelId, enabled] of Object.entries(patch)) {
        if (typeof enabled !== 'boolean') continue;
        await requestJson(MODELS_TOGGLE_PATH, {
          siteId: activeSite,
          body: { model: modelId, enabled },
        });
        patchSiteStatus(activeSite, (prev) => {
          if (!prev?.models) return prev;
          return {
            ...prev,
            models: prev.models.map((item) => (item.id === modelId ? { ...item, enabled } : item)),
          };
        });
        if (actions.isMounted()) {
          setModelRev((n) => n + 1);
        }
      }
      return true;
    },
  });

  const models = useMemo(() => {
    const base = state?.models ?? [];
    return base.map((model) => {
      const optimistic = modelToggles.value[model.id];
      return optimistic === undefined || optimistic === (model.enabled !== false)
        ? model
        : { ...model, enabled: optimistic };
    });
  }, [state?.models, modelToggles.value]);

  const failedToggle = Object.entries(modelToggles.errors).find(([, err]) => err !== undefined);

  const handleToggleModel = (model: CardModelItem, enabled: boolean) => {
    void modelToggles.setField(model.id, enabled);
  };

  const refreshStatus = useCallback(
    () => fetchSiteStatus(activeSite, { force: true, errorPrefix: t('requestFailed') }),
    [activeSite, t],
  );

  const handleRefresh = useCallback(async () => {
    if (refreshBusy) return;
    setRefreshBusy(true);
    try {
      await refreshStatus();
    } finally {
      if (actions.isMounted()) setRefreshBusy(false);
    }
  }, [refreshBusy, refreshStatus, actions]);

  const accountId = state?.activeAccountId;
  const handleDataPolicyChanged = (nextPolicy: DataPolicyState) => {
    patchSiteStatus(activeSite, (prev) =>
      prev?.status === 'signed-in' && prev.activeAccountId === accountId
        ? { ...prev, dataPolicy: nextPolicy }
        : prev,
    );
  };

  const signedIn = state?.status === 'signed-in';
  const activeAccountLabel =
    (state?.accounts?.length ?? 0) > 1
      ? (state?.accountAlias ?? state?.nickname ?? state?.account)
      : undefined;

  const accountContent = (
    <Stack gap="12px">
      <AccountSection
        siteId={activeSite}
        state={state}
        refreshBusy={refreshBusy}
        externalBusy={identitiesBusy}
        onRefresh={() => {
          void handleRefresh();
        }}
        onAccountChanged={refreshStatus}
        onLogoutBusyChange={setLogoutBusy}
        t={t}
      />
      {signedIn ? (
        <IdentitiesSection
          key={accountId}
          siteId={activeSite}
          accountId={accountId}
          accountLabel={activeAccountLabel}
          disabled={logoutBusy}
          onSwitched={refreshStatus}
          onBusyChange={setIdentitiesBusy}
          t={t}
        />
      ) : null}
    </Stack>
  );

  const modelsContent = (
    <Stack gap="10px">
      {failedToggle ? (
        <Notice
          kind="error"
          dismissible
          onDismiss={() => modelToggles.clearError()}
          action={
            <Button
              size="sm"
              variant="subtle"
              onClick={() => {
                void modelToggles.retry();
              }}
            >
              {t('retry')}
            </Button>
          }
        >
          {`${t('toggleFailed')}: ${errorMessage(failedToggle[1])}`}
        </Notice>
      ) : null}
      {state?.error ? <Notice kind="warn">{state.error.message}</Notice> : null}
      <ModelsSection
        models={models}
        loading={state === null}
        refreshing={refreshBusy}
        onRefresh={() => {
          void handleRefresh();
        }}
        onToggle={handleToggleModel}
        t={t}
      />
    </Stack>
  );

  const advancedContent =
    state === null ? (
      <Text as="div" size="xs" tone="muted">
        {t('loading')}
      </Text>
    ) : state.settings ? (
      <SettingsSection
        key={accountId}
        siteId={activeSite}
        accountId={accountId}
        signedIn={signedIn}
        dataPolicy={state.dataPolicy}
        confirmedSettings={state.settings}
        settings={props.settings}
        onDataPolicyChanged={handleDataPolicyChanged}
        t={t}
      />
    ) : state.error ? (
      <Notice kind="warn">{state.error.message}</Notice>
    ) : null;

  return (
    <SettingsTabs
      value={tab}
      onChange={setTab}
      tabs={[
        {
          id: 'account',
          label: t('tabAccount'),
          icon: <AccountTabIcon />,
          content: accountContent,
        },
        {
          id: 'models',
          label: t('tabModels'),
          icon: <ModelsTabIcon />,
          content: modelsContent,
        },
        {
          id: 'advanced',
          label: t('tabAdvanced'),
          icon: <AdvancedTabIcon />,
          content: advancedContent,
        },
      ]}
    />
  );
}
