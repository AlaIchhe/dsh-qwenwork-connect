import {
  type DshPluginConfigViewProps,
  type DshSettingsSectionProps,
  Notice,
  SegmentedControl,
  SettingsPage,
  SettingsTabs,
  Stack,
} from 'dsh-provider-ui';
import { useCallback, useState } from 'react';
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
import { SettingsSection, useSettingsEditor } from './SettingsSection.js';

type Tab = 'account' | 'models' | 'advanced';

export interface PluginCardProps
  extends DshSettingsSectionProps,
    Partial<Omit<DshPluginConfigViewProps, 'close'>> {
  readonly t?: TranslateFn;
  readonly initialSite?: SiteId;
  readonly initialState?: SiteStatusResponse | null;
}

export function PluginCard(props: PluginCardProps) {
  const t = props.t ?? getClientTranslator();
  const [tab, setTab] = useState<Tab>('account');
  const [activeSite, setActiveSite] = useState<SiteId>(props.initialSite ?? SITE_CN);
  const editor = useSettingsEditor(t);

  // A new site must never inherit pending actions, credentials or notices from another.
  return (
    <SitePanel
      key={activeSite}
      t={t}
      initialState={props.initialState}
      activeSite={activeSite}
      setActiveSite={setActiveSite}
      tab={tab}
      setTab={setTab}
      editor={editor}
    />
  );
}

function SitePanel(props: {
  readonly t: TranslateFn;
  readonly initialState?: SiteStatusResponse | null;
  readonly activeSite: SiteId;
  readonly setActiveSite: (value: SiteId) => void;
  readonly tab: Tab;
  readonly setTab: (value: Tab) => void;
  readonly editor: ReturnType<typeof useSettingsEditor>;
}) {
  const { t, activeSite, setActiveSite, tab, setTab } = props;
  const actions = useAbortableActions();
  const [refreshBusy, setRefreshBusy] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [identitiesBusy, setIdentitiesBusy] = useState(false);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);

  const state = useSiteStatus(activeSite, true, {
    initialState: props.initialState,
    errorPrefix: t('requestFailed'),
  });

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

  const handleToggleModel = async (model: CardModelItem) => {
    if (toggleBusy) return;
    const nextEnabled = model.enabled === false;
    setToggleBusy(true);
    setToggleError(null);
    const { signal, release } = actions.nextSignal();
    try {
      await requestJson(MODELS_TOGGLE_PATH, {
        siteId: activeSite,
        body: { model: model.id, enabled: nextEnabled },
        signal,
      });
      if (signal.aborted) return;
      patchSiteStatus(
        activeSite,
        (prev) => {
          if (!prev?.models) return prev;
          return {
            ...prev,
            models: prev.models.map((m) =>
              m.id === model.id ? { ...m, enabled: nextEnabled } : m,
            ),
          };
        },
        'force',
      );
    } catch (error) {
      if (!signal.aborted) setToggleError(`${t('toggleFailed')}: ${errorMessage(error)}`);
    } finally {
      release();
      if (actions.isMounted()) setToggleBusy(false);
    }
  };

  const handleSettingsSaved = (nextSettings: PluginSettingsSnapshot) => {
    const contextChanged = state?.settings?.contextWindowTier !== nextSettings.contextWindowTier;
    for (const siteId of SITE_IDS) {
      patchSiteStatus(
        siteId,
        (prev) => (prev ? { ...prev, settings: nextSettings } : prev),
        contextChanged ? 'normal' : undefined,
      );
    }
  };

  const handleDataPolicyChanged = (nextPolicy: DataPolicyState) => {
    patchSiteStatus(activeSite, (prev) => (prev ? { ...prev, dataPolicy: nextPolicy } : prev));
  };

  const signedIn = state?.status === 'signed-in';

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
          siteId={activeSite}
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
      {toggleError ? <Notice kind="error">{toggleError}</Notice> : null}
      <ModelsSection
        models={state?.models ?? []}
        busy={toggleBusy}
        refreshing={refreshBusy}
        onRefresh={() => {
          void handleRefresh();
        }}
        onToggle={(model) => {
          void handleToggleModel(model);
        }}
        t={t}
      />
    </Stack>
  );

  const advancedContent = state?.settings ? (
    <SettingsSection
      siteId={activeSite}
      siteLabel={siteLabel(t, activeSite)}
      signedIn={signedIn}
      dataPolicy={state.dataPolicy}
      settings={state.settings}
      editor={props.editor}
      onSaved={handleSettingsSaved}
      onDataPolicyChanged={handleDataPolicyChanged}
      t={t}
    />
  ) : null;

  return (
    <SettingsPage
      title={t('title')}
      description={t('subtitle')}
      actions={
        <SegmentedControl
          ariaLabel={t('siteSwitchAria')}
          value={activeSite}
          onChange={setActiveSite}
          options={SITE_IDS.map((id) => ({ value: id, label: siteLabel(t, id) }))}
        />
      }
    >
      <SettingsTabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'account', label: t('tabAccount'), content: accountContent },
          { id: 'models', label: t('tabModels'), content: modelsContent },
          { id: 'advanced', label: t('tabAdvanced'), content: advancedContent },
        ]}
      />
    </SettingsPage>
  );
}
