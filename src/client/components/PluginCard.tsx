import { useEffect, useState } from 'react';
import {
  Button,
  Card,
  ConfirmButton,
  KeyValueRow,
  Notice,
  ProviderShell,
  Row,
  SecretInput,
  Section,
  SegmentedControl,
  StatusDot,
  Tag,
} from 'dsh-provider-ui';
import {
  IDENTITIES_PATH,
  IDENTITIES_SWITCH_PATH,
  LOGIN_PAT_PATH,
  LOGIN_POLL_INTERVAL_MS,
  LOGIN_START_PATH,
  LOGIN_STATUS_PATH,
  LOGIN_WAIT_TIMEOUT_MS,
  LOGOUT_PATH,
  MODELS_TOGGLE_PATH,
  PING_PATH,
  pathForSite,
  type CardModelItem,
  type DataPolicyState,
  type IdentitiesResponse,
  type IdentityItem,
  type LoginPhase,
  type LoginStatusResponse,
  type PingResponse,
  type PluginSettingsSnapshot,
  type SiteStatusResponse,
} from '../../shared/contracts.js';
import { SITE_CN, SITE_IDS, type SiteId } from '../../shared/sites.js';
import { siteLabel, type TranslateFn } from '../i18n.js';
import { fetchSiteStatus, patchSiteStatus, useSiteStatus } from '../store.js';
import { ModelsSection } from './ModelsSection.js';
import { PerfSection } from './PerfSection.js';
import { QuotaBar } from './QuotaBar.js';
import { SettingsSection } from './SettingsSection.js';

interface LocalLoginState {
  readonly phase: LoginPhase;
  readonly url?: string;
  readonly error?: string;
}

export function PluginCard(props: {
  readonly t: TranslateFn;
  readonly initialSite?: SiteId;
  readonly initialState?: SiteStatusResponse | null;
}) {
  const { t } = props;
  const [tab, setTab] = useState<'account' | 'models' | 'advanced'>('account');
  const [activeSite, setActiveSite] = useState<SiteId>(props.initialSite ?? SITE_CN);
  const [refreshBusy, setRefreshBusy] = useState(false);
  const [login, setLogin] = useState<LocalLoginState | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [patInput, setPatInput] = useState('');
  const [patBusy, setPatBusy] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [identities, setIdentities] = useState<readonly IdentityItem[] | null>(null);
  const [identitiesBusy, setIdentitiesBusy] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [pingResult, setPingResult] = useState<PingResponse | null>(null);
  const [pingBusy, setPingBusy] = useState(false);

  const state = useSiteStatus(activeSite, true, {
    initialState: props.initialState,
    errorPrefix: t('requestFailed'),
  });

  useEffect(() => {
    if (login === null || login.phase !== 'pending') return undefined;
    let cancelled = false;
    const startedAt = Date.now();
    const timer = setInterval(async () => {
      if (Date.now() - startedAt > LOGIN_WAIT_TIMEOUT_MS) {
        clearInterval(timer);
        if (!cancelled) setLogin({ phase: 'failed', error: t('loginTimeout') });
        return;
      }
      try {
        const res = await fetch(pathForSite(LOGIN_STATUS_PATH, activeSite), {
          headers: { accept: 'application/json' },
          credentials: 'same-origin',
        });
        if (!res.ok) return;
        const body = (await res.json()) as LoginStatusResponse;
        if (cancelled) return;
        if (body.phase === 'ready') {
          clearInterval(timer);
          setLogin(null);
          setIdentities(null);
          void fetchSiteStatus(activeSite, { force: true, errorPrefix: t('requestFailed') });
        } else if (body.phase === 'failed') {
          clearInterval(timer);
          setLogin({ phase: 'failed', error: body.error ?? t('loginFailed') });
        }
      } catch {
        /* retry next tick */
      }
    }, LOGIN_POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [login, activeSite, t]);

  const handleSwitchSite = (nextSite: SiteId) => {
    if (nextSite === activeSite) return;
    setActiveSite(nextSite);
    setLogin(null);
    setLogoutError(null);
    setToggleError(null);
    setIdentities(null);
    setSwitchError(null);
    setPingResult(null);
  };

  const handleRefresh = async () => {
    if (refreshBusy) return;
    setRefreshBusy(true);
    try {
      await fetchSiteStatus(activeSite, { force: true, errorPrefix: t('requestFailed') });
    } finally {
      setRefreshBusy(false);
    }
  };

  const handleStartLogin = async () => {
    setLoginBusy(true);
    try {
      const res = await fetch(pathForSite(LOGIN_START_PATH, activeSite), {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      });
      const body = (await res.json().catch(() => null)) as
        | { url?: string; error?: string; hint?: string }
        | null;
      if (!res.ok) throw new Error(body?.hint ?? body?.error ?? `${t('requestFailed')} (HTTP ${res.status})`);
      if (typeof body?.url !== 'string' || body.url === '') throw new Error(t('loginFailed'));
      setLogin({ phase: 'pending', url: body.url });
      window.open(body.url, '_blank', 'noopener,noreferrer');
    } catch (error) {
      setLogin({
        phase: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setLoginBusy(false);
    }
  };

  const handlePatLogin = async () => {
    const trimmed = patInput.trim();
    if (trimmed === '' || patBusy) return;
    setPatBusy(true);
    setLogin(null);
    try {
      const res = await fetch(pathForSite(LOGIN_PAT_PATH, activeSite), {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ personalToken: trimmed }),
      });
      const body = (await res.json().catch(() => null)) as
        | { error?: string; hint?: string }
        | null;
      if (!res.ok) throw new Error(body?.hint ?? body?.error ?? `HTTP ${res.status}`);
      setPatInput('');
      setIdentities(null);
      await fetchSiteStatus(activeSite, { force: true, errorPrefix: t('requestFailed') });
    } catch (error) {
      setLogin({
        phase: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setPatBusy(false);
    }
  };

  const handleLogout = async () => {
    setLogoutBusy(true);
    setLogoutError(null);
    try {
      const res = await fetch(pathForSite(LOGOUT_PATH, activeSite), {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      });
      const body = (await res.json().catch(() => null)) as
        | { error?: string; hint?: string }
        | null;
      if (!res.ok) throw new Error(body?.hint ?? body?.error ?? `HTTP ${res.status}`);
      setLogin(null);
      setIdentities(null);
      await fetchSiteStatus(activeSite, { force: true, errorPrefix: t('requestFailed') });
    } catch (error) {
      setLogoutError(`${t('logoutFailed')}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setLogoutBusy(false);
    }
  };

  const handleLoadIdentities = async () => {
    setIdentitiesBusy(true);
    setSwitchError(null);
    try {
      const res = await fetch(pathForSite(IDENTITIES_PATH, activeSite), {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      });
      const body = (await res.json().catch(() => null)) as
        | (IdentitiesResponse & { error?: string; hint?: string })
        | null;
      if (!res.ok || !Array.isArray(body?.identities)) {
        throw new Error(body?.hint ?? body?.error ?? `HTTP ${res.status}`);
      }
      setIdentities(body.identities);
    } catch (error) {
      setSwitchError(error instanceof Error ? error.message : String(error));
    } finally {
      setIdentitiesBusy(false);
    }
  };

  const handleSwitchIdentity = async (item: IdentityItem) => {
    setIdentitiesBusy(true);
    setSwitchError(null);
    try {
      const res = await fetch(pathForSite(IDENTITIES_SWITCH_PATH, activeSite), {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          target: item.target,
          ...(item.teamId ? { teamId: item.teamId } : {}),
          ...(item.orgId ? { orgId: item.orgId } : {}),
        }),
      });
      const body = (await res.json().catch(() => null)) as
        | { error?: string; hint?: string }
        | null;
      if (!res.ok) throw new Error(body?.hint ?? body?.error ?? `HTTP ${res.status}`);
      setIdentities(null);
      await fetchSiteStatus(activeSite, { force: true, errorPrefix: t('requestFailed') });
    } catch (error) {
      setSwitchError(`${t('identitySwitchFailed')}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setIdentitiesBusy(false);
    }
  };

  const handlePing = async () => {
    setPingBusy(true);
    try {
      const res = await fetch(pathForSite(PING_PATH, activeSite), {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      });
      const body = (await res.json().catch(() => null)) as PingResponse | null;
      if (body !== null) setPingResult(body);
    } finally {
      setPingBusy(false);
    }
  };

  const handleToggleModel = async (model: CardModelItem) => {
    if (toggleBusy) return;
    const nextEnabled = model.enabled === false;
    setToggleBusy(true);
    setToggleError(null);
    try {
      const res = await fetch(pathForSite(MODELS_TOGGLE_PATH, activeSite), {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ model: model.id, enabled: nextEnabled }),
      });
      const body = (await res.json().catch(() => null)) as
        | { error?: string; hint?: string }
        | null;
      if (!res.ok) throw new Error(body?.hint ?? body?.error ?? `HTTP ${res.status}`);
      patchSiteStatus(activeSite, (prev) =>
        prev === null || !Array.isArray(prev.models)
          ? prev
          : {
              ...prev,
              models: prev.models.map((m) =>
                m.id === model.id ? { ...m, enabled: nextEnabled } : m,
              ),
            },
      );
      void fetchSiteStatus(activeSite, { force: true, errorPrefix: t('requestFailed') });
    } catch (error) {
      setToggleError(`${t('toggleFailed')}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setToggleBusy(false);
    }
  };

  const handleSettingsSaved = (nextSettings: PluginSettingsSnapshot) => {
    const contextChanged = state?.settings?.contextWindowTier !== nextSettings.contextWindowTier;
    for (const siteId of SITE_IDS) {
      patchSiteStatus(siteId, (prev) => (prev ? { ...prev, settings: nextSettings } : prev));
    }
    if (contextChanged) {
      void fetchSiteStatus(activeSite, { force: false });
    }
  };

  const handleDataPolicyChanged = (nextPolicy: DataPolicyState) => {
    patchSiteStatus(activeSite, (prev) => (prev ? { ...prev, dataPolicy: nextPolicy } : prev));
  };

  const signedIn = state?.status === 'signed-in';

  const accountContent = (
    <div style={{ display: 'grid', gap: 12 }}>
      <Card>
        <Row between>
          <Row>
            <StatusDot tone={signedIn ? 'ok' : state?.status === 'unavailable' ? 'warn' : 'idle'} />
            <strong>
              {signedIn
                ? t('signedInAs', { name: state.nickname ?? state.account ?? t('signedIn') })
                : state === null
                  ? t('loading')
                  : t('notSignedIn')}
            </strong>
            {state?.tierName ? <Tag tone="brand">{state.tierName}</Tag> : null}
          </Row>
          <Row>
            <Button size="sm" onClick={() => { void handlePing(); }} disabled={pingBusy}>
              {pingBusy ? t('pinging') : t('pingTest')}
            </Button>
            <Button size="sm" onClick={() => { void handleRefresh(); }} disabled={refreshBusy}>
              {refreshBusy ? t('refreshing') : t('refresh')}
            </Button>
            {signedIn ? (
              <ConfirmButton
                size="sm"
                variant="danger"
                label={logoutBusy ? t('loggingOut') : t('logout')}
                confirmLabel={t('confirmLogout')}
                disabled={logoutBusy}
                onConfirm={() => { void handleLogout(); }}
              />
            ) : null}
          </Row>
        </Row>

        {signedIn ? (
          <div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
            {state.organizationName ? (
              <KeyValueRow label={t('organization')} value={state.organizationName} />
            ) : null}
            {state.maasBaseUrl ? (
              <KeyValueRow label="MaaS" value={state.maasBaseUrl} />
            ) : null}
            <QuotaBar
              remaining={state.remaining}
              total={state.total}
              usedPercentage={state.usedPercentage}
              baseline={state.creditBaseline}
              wallets={state.wallets}
              nextResetAt={state.nextResetAt}
              t={t}
            />
            {state.perf ? <PerfSection perf={state.perf} t={t} /> : null}
          </div>
        ) : (
          <div style={{ display: 'grid', gap: 10, marginTop: 10 }}>
            <div className="dpui-field-desc">{t('loginHint')}</div>
            <Row>
              <Button
                variant="primary"
                onClick={() => { void handleStartLogin(); }}
                disabled={loginBusy || login?.phase === 'pending'}
              >
                {login?.phase === 'pending' || loginBusy ? t('loggingIn') : t('login')}
              </Button>
            </Row>
            <Row>
              <SecretInput
                value={patInput}
                placeholder={t('patPlaceholder')}
                onChange={(e) => setPatInput(e.target.value)}
              />
              <Button
                onClick={() => { void handlePatLogin(); }}
                disabled={patBusy || patInput.trim() === ''}
              >
                {patBusy ? t('patLoggingIn') : t('patLogin')}
              </Button>
            </Row>
          </div>
        )}
      </Card>

      {login?.phase === 'pending' ? (
        <Notice kind="info">
          {t('loginWaiting')}{' '}
          {login.url ? (
            <a href={login.url} target="_blank" rel="noopener noreferrer">
              {login.url}
            </a>
          ) : null}
        </Notice>
      ) : null}
      {login?.phase === 'failed' && login.error ? <Notice kind="error">{login.error}</Notice> : null}
      {logoutError ? <Notice kind="error">{logoutError}</Notice> : null}
      {state?.error ? <Notice kind="warn">{state.error.message}</Notice> : null}
      {pingResult ? (
        <Notice kind={pingResult.ok ? 'ok' : 'error'}>
          {pingResult.ok
            ? t('pingOk', {
                ms: pingResult.gatewayLatencyMs,
                maas: pingResult.maasSessionReady ? (pingResult.maasBaseUrl ?? 'OK') : 'N/A',
              })
            : t('pingFail', { error: pingResult.error ?? 'error' })}
        </Notice>
      ) : null}

      {signedIn ? (
        <Section
          title={t('identitiesHeading')}
          actions={
            <Button
              size="sm"
              onClick={() => { void handleLoadIdentities(); }}
              disabled={identitiesBusy}
            >
              {identitiesBusy ? t('loadingIdentities') : t('loadIdentities')}
            </Button>
          }
        >
          {switchError ? <Notice kind="error">{switchError}</Notice> : null}
          {identities !== null ? (
            <div style={{ display: 'grid', gap: 6 }}>
              {identities.map((item) => (
                <Row key={`${item.target}:${item.userId}:${item.teamId ?? ''}`} between>
                  <Row>
                    <strong>{item.orgName ?? t('identityPersonal')}</strong>
                    <Tag tone={item.current ? 'brand' : 'default'}>
                      {item.current ? t('identityCurrent') : item.target}
                    </Tag>
                    {item.status !== 'active' ? <Tag tone="warn">{item.status}</Tag> : null}
                  </Row>
                  {!item.current && item.status === 'active' ? (
                    <Button
                      size="sm"
                      disabled={identitiesBusy}
                      onClick={() => { void handleSwitchIdentity(item); }}
                    >
                      {t('identitySwitch')}
                    </Button>
                  ) : null}
                </Row>
              ))}
            </div>
          ) : null}
        </Section>
      ) : null}
    </div>
  );

  const modelsContent = (
    <div style={{ display: 'grid', gap: 10 }}>
      {toggleError ? <Notice kind="error">{toggleError}</Notice> : null}
      <ModelsSection
        models={state?.models ?? []}
        busy={toggleBusy}
        refreshing={refreshBusy}
        onRefresh={() => { void handleRefresh(); }}
        onToggle={(model) => { void handleToggleModel(model); }}
        t={t}
      />
    </div>
  );

  const advancedContent = state?.settings ? (
    <SettingsSection
      siteId={activeSite}
      siteLabel={siteLabel(t, activeSite)}
      signedIn={signedIn}
      dataPolicy={state.dataPolicy}
      settings={state.settings}
      onSaved={handleSettingsSaved}
      onDataPolicyChanged={handleDataPolicyChanged}
      t={t}
    />
  ) : null;

  return (
    <ProviderShell
      title={t('title')}
      subtitle={t('subtitle')}
      headerExtra={
        <SegmentedControl
          value={activeSite}
          onChange={handleSwitchSite}
          options={SITE_IDS.map((id) => ({ value: id, label: siteLabel(t, id) }))}
        />
      }
      tabs={[
        { id: 'account', label: t('tabAccount'), content: accountContent },
        { id: 'models', label: t('tabModels'), content: modelsContent },
        { id: 'advanced', label: t('tabAdvanced'), content: advancedContent },
      ]}
      activeTab={tab}
      onTabChange={setTab}
    />
  );
}
