import {
  Button,
  Card,
  ConfirmButton,
  KeyValueRow,
  Notice,
  Row,
  SecretInput,
  Stack,
  StatusDot,
  Tag,
} from 'dsh-provider-ui';
import { useEffect, useState } from 'react';
import {
  LOGIN_PAT_PATH,
  LOGIN_START_PATH,
  LOGOUT_PATH,
  type LoginPhase,
  type LoginStartResponse,
  PING_PATH,
  type PingResponse,
  type SiteStatusResponse,
} from '../../shared/contracts.js';
import type { SiteId } from '../../shared/sites.js';
import { useAbortableActions } from '../hooks.js';
import type { TranslateFn } from '../i18n.js';
import { pollLogin } from '../login-poll.js';
import { errorMessage, requestJson } from '../request.js';
import { Caption } from './Layout.js';
import { PerfSection } from './PerfSection.js';
import { QuotaBar } from './QuotaBar.js';

interface LocalLoginState {
  readonly phase: LoginPhase;
  readonly url?: string;
  readonly error?: string;
}

export function AccountSection(props: {
  readonly siteId: SiteId;
  readonly state: SiteStatusResponse | null;
  readonly refreshBusy: boolean;
  readonly externalBusy?: boolean;
  readonly onRefresh: () => void;
  readonly onAccountChanged: () => Promise<unknown>;
  readonly onLogoutBusyChange?: (busy: boolean) => void;
  readonly t: TranslateFn;
}) {
  const {
    siteId,
    state,
    refreshBusy,
    externalBusy = false,
    onRefresh,
    onAccountChanged,
    onLogoutBusyChange,
    t,
  } = props;

  const actions = useAbortableActions();
  const [login, setLogin] = useState<LocalLoginState | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [patInput, setPatInput] = useState('');
  const [patBusy, setPatBusy] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [pingResult, setPingResult] = useState<PingResponse | { ok: false; error: string } | null>(
    null,
  );
  const [pingBusy, setPingBusy] = useState(false);

  useEffect(() => {
    onLogoutBusyChange?.(logoutBusy);
  }, [logoutBusy, onLogoutBusyChange]);

  useEffect(() => {
    if (login === null || login.phase !== 'pending') return undefined;
    return pollLogin(siteId, (body) => {
      if (!actions.isMounted()) return;
      if (body === null) {
        setLogin({ phase: 'failed', error: t('loginTimeout') });
      } else if (body.phase === 'ready') {
        setPatInput('');
        setLogin(null);
        void onAccountChanged();
      } else {
        setLogin({ phase: 'failed', error: body.error ?? t('loginFailed') });
      }
    });
  }, [login, siteId, t, onAccountChanged, actions]);

  const handleStartLogin = async () => {
    setLoginBusy(true);
    const { signal, release } = actions.nextSignal();
    try {
      const body = await requestJson<LoginStartResponse>(LOGIN_START_PATH, {
        siteId,
        method: 'POST',
        signal,
      });
      if (signal.aborted) return;
      if (typeof body.url !== 'string' || body.url === '') throw new Error(t('loginFailed'));
      setLogin({ phase: 'pending', url: body.url });
      window.open(body.url, '_blank', 'noopener,noreferrer');
    } catch (error) {
      if (!signal.aborted) setLogin({ phase: 'failed', error: errorMessage(error) });
    } finally {
      release();
      if (actions.isMounted()) setLoginBusy(false);
    }
  };

  const handlePatLogin = async () => {
    const trimmed = patInput.trim();
    if (trimmed === '' || patBusy) return;
    setPatBusy(true);
    setLogin(null);
    const { signal, release } = actions.nextSignal();
    try {
      await requestJson(LOGIN_PAT_PATH, {
        siteId,
        body: { personalToken: trimmed },
        signal,
      });
      if (signal.aborted) return;
      setPatInput('');
      await onAccountChanged();
    } catch (error) {
      if (!signal.aborted) setLogin({ phase: 'failed', error: errorMessage(error) });
    } finally {
      release();
      if (actions.isMounted()) setPatBusy(false);
    }
  };

  const handleLogout = async () => {
    setLogoutBusy(true);
    setLogoutError(null);
    const { signal, release } = actions.nextSignal();
    try {
      await requestJson(LOGOUT_PATH, { siteId, method: 'POST', signal });
      if (signal.aborted) return;
      setPatInput('');
      setLogin(null);
      setPingResult(null);
      await onAccountChanged();
    } catch (error) {
      if (!signal.aborted) setLogoutError(`${t('logoutFailed')}: ${errorMessage(error)}`);
    } finally {
      release();
      if (actions.isMounted()) setLogoutBusy(false);
    }
  };

  const handlePing = async () => {
    setPingBusy(true);
    setPingResult(null);
    const { signal, release } = actions.nextSignal();
    try {
      const body = await requestJson<PingResponse>(PING_PATH, { siteId, signal });
      if (!signal.aborted) setPingResult(body);
    } catch (error) {
      if (!signal.aborted) setPingResult({ ok: false, error: errorMessage(error) });
    } finally {
      release();
      if (actions.isMounted()) setPingBusy(false);
    }
  };

  const signedIn = state?.status === 'signed-in';

  return (
    <Stack gap="12px">
      <Card>
        <Stack gap="10px">
          <Row between wrap>
            <Row>
              <StatusDot
                tone={signedIn ? 'ok' : state?.status === 'unavailable' ? 'warn' : 'idle'}
              />
              <strong>
                {signedIn
                  ? t('signedInAs', { name: state.nickname ?? state.account ?? t('signedIn') })
                  : state === null
                    ? t('loading')
                    : state.status === 'unavailable'
                      ? t('statusUnavailable')
                      : t('notSignedIn')}
              </strong>
              {state?.tierName ? <Tag tone="brand">{state.tierName}</Tag> : null}
            </Row>
            <Row>
              <Button
                size="sm"
                loading={pingBusy}
                onClick={() => {
                  void handlePing();
                }}
              >
                {pingBusy ? t('pinging') : t('pingTest')}
              </Button>
              <Button size="sm" loading={refreshBusy} onClick={onRefresh}>
                {refreshBusy ? t('refreshing') : t('refresh')}
              </Button>
              {signedIn ? (
                <ConfirmButton
                  size="sm"
                  variant="danger"
                  label={logoutBusy ? t('loggingOut') : t('logout')}
                  confirmLabel={t('confirmLogout')}
                  disabled={logoutBusy || externalBusy}
                  onConfirm={() => {
                    void handleLogout();
                  }}
                />
              ) : null}
            </Row>
          </Row>

          {signedIn ? (
            <Stack gap="8px">
              {state.organizationName ? (
                <KeyValueRow label={t('organization')} value={state.organizationName} />
              ) : null}
              {state.maasBaseUrl ? <KeyValueRow label="MaaS" value={state.maasBaseUrl} /> : null}
              <QuotaBar status={state} t={t} />
              {state.perf ? <PerfSection perf={state.perf} t={t} /> : null}
            </Stack>
          ) : state?.status === 'signed-out' ? (
            <Stack gap="10px">
              <Caption>{t('loginHint')}</Caption>
              <Row>
                <Button
                  variant="primary"
                  loading={loginBusy || login?.phase === 'pending'}
                  disabled={patBusy}
                  onClick={() => {
                    void handleStartLogin();
                  }}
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
                  loading={patBusy}
                  disabled={loginBusy || login?.phase === 'pending' || patInput.trim() === ''}
                  onClick={() => {
                    void handlePatLogin();
                  }}
                >
                  {patBusy ? t('patLoggingIn') : t('patLogin')}
                </Button>
              </Row>
            </Stack>
          ) : null}
        </Stack>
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
      {login?.phase === 'failed' && login.error ? (
        <Notice kind="error">{login.error}</Notice>
      ) : null}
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
    </Stack>
  );
}
