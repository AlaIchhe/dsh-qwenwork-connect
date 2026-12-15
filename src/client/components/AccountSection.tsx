import {
  Button,
  ConfirmButton,
  Notice,
  Row,
  SecretInput,
  SettingsGroup,
  SettingsRow,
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
  type SiteStatusResponse,
} from '../../shared/contracts.js';
import type { SiteId } from '../../shared/sites.js';
import { useAbortableActions } from '../hooks.js';
import type { TranslateFn } from '../i18n.js';
import { pollLogin } from '../login-poll.js';
import { errorMessage, requestJson } from '../request.js';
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
      await onAccountChanged();
    } catch (error) {
      if (!signal.aborted) setLogoutError(`${t('logoutFailed')}: ${errorMessage(error)}`);
    } finally {
      release();
      if (actions.isMounted()) setLogoutBusy(false);
    }
  };

  const signedIn = state?.status === 'signed-in';
  const statusTitle = signedIn
    ? (state.nickname ?? state.account ?? t('signedIn'))
    : state === null
      ? t('loading')
      : state.status === 'unavailable'
        ? t('statusUnavailable')
        : t('notSignedIn');

  const showRefresh = signedIn || state?.status === 'unavailable';
  const hasNotices =
    login?.phase === 'pending' ||
    Boolean(login?.phase === 'failed' && login.error) ||
    Boolean(logoutError) ||
    Boolean(state?.error);

  return (
    <>
      <SettingsGroup title={t('accountHeading')}>
        <SettingsRow
          lead={
            <StatusDot tone={signedIn ? 'ok' : state?.status === 'unavailable' ? 'warn' : 'idle'} />
          }
          title={
            <Row gap="6px" wrap>
              <span>{statusTitle}</span>
              {state?.tierName ? <Tag tone="brand">{state.tierName}</Tag> : null}
            </Row>
          }
          description={signedIn ? state.organizationName : undefined}
          control={
            showRefresh ? (
              <Row gap="6px" wrap>
                <Button size="sm" variant="subtle" loading={refreshBusy} onClick={onRefresh}>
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
            ) : undefined
          }
        />

        {state?.status === 'signed-out' ? (
          <>
            <SettingsRow
              title={t('login')}
              description={t('loginHint')}
              control={
                <Button
                  size="sm"
                  variant="primary"
                  loading={loginBusy || login?.phase === 'pending'}
                  disabled={patBusy}
                  onClick={() => {
                    void handleStartLogin();
                  }}
                >
                  {login?.phase === 'pending' || loginBusy ? t('loggingIn') : t('signInAction')}
                </Button>
              }
            />
            <SettingsRow
              layout="block"
              title={t('patLogin')}
              control={
                <Row gap="8px" wrap>
                  <div style={{ flex: '1 1 200px', minWidth: 0 }}>
                    <SecretInput
                      value={patInput}
                      disabled={patBusy || loginBusy || login?.phase === 'pending'}
                      placeholder={t('patPlaceholder')}
                      onChange={(e) => setPatInput(e.target.value)}
                    />
                  </div>
                  <Button
                    variant="subtle"
                    loading={patBusy}
                    disabled={loginBusy || login?.phase === 'pending' || patInput.trim() === ''}
                    onClick={() => {
                      void handlePatLogin();
                    }}
                  >
                    {patBusy ? t('patLoggingIn') : t('signInAction')}
                  </Button>
                </Row>
              }
            />
          </>
        ) : null}
      </SettingsGroup>

      {hasNotices ? (
        <Stack gap="8px" style={{ margin: '8px 0 12px' }}>
          {login?.phase === 'pending' ? (
            <Notice kind="info">
              {t('loginWaiting')}{' '}
              {login.url ? (
                <a
                  href={login.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ color: 'var(--dpui-accent)' }}
                >
                  {t('openAuthPage')}
                </a>
              ) : null}
            </Notice>
          ) : null}
          {login?.phase === 'failed' && login.error ? (
            <Notice kind="error">{login.error}</Notice>
          ) : null}
          {logoutError ? <Notice kind="error">{logoutError}</Notice> : null}
          {state?.error ? <Notice kind="warn">{state.error.message}</Notice> : null}
        </Stack>
      ) : null}

      {signedIn ? (
        <SettingsGroup title={t('creditsHeading')}>
          <div style={{ padding: '8px 0 4px' }}>
            <QuotaBar status={state} t={t} />
          </div>
        </SettingsGroup>
      ) : null}
    </>
  );
}
