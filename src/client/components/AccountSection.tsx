import {
  Button,
  Card,
  ConfirmButton,
  Notice,
  Row,
  SecretInput,
  SettingsGroup,
  SettingsRow,
  Stack,
  StatusDot,
  Tag,
  TextInput,
} from 'dsh-provider-ui';
import { useEffect, useMemo, useState } from 'react';
import {
  ACCOUNTS_ACTIVATE_PATH,
  ACCOUNTS_REMOVE_PATH,
  ACCOUNTS_RENAME_PATH,
  type AccountLoginMode,
  LOGIN_CANCEL_PATH,
  LOGIN_PAT_PATH,
  LOGIN_START_PATH,
  type LoginPhase,
  type LoginStartResponse,
  type SiteAccountItem,
  type SiteStatusResponse,
} from '../../shared/contracts.js';
import type { SiteId } from '../../shared/sites.js';
import { useAbortableActions } from '../hooks.js';
import type { TranslateFn } from '../i18n.js';
import { pollLogin } from '../login-poll.js';
import { errorMessage, requestJson } from '../request.js';
import { Caption } from './Layout.js';
import { QuotaBar } from './QuotaBar.js';

interface LocalLoginState {
  readonly phase: LoginPhase;
  readonly url?: string;
  readonly error?: string;
  readonly mode?: AccountLoginMode;
  readonly accountId?: string;
}

function synthesizeAccountList(state: SiteStatusResponse | null): readonly SiteAccountItem[] {
  if (!state) return [];
  if (Array.isArray(state.accounts)) return state.accounts;
  if (state.status === 'signed-out') return [];
  return [
    {
      id: state.activeAccountId ?? 'acc-default',
      ...(state.accountAlias ? { alias: state.accountAlias } : {}),
      active: true,
      status: state.status,
      ...(state.nickname ? { nickname: state.nickname } : {}),
      ...(state.account ? { account: state.account } : {}),
      ...(state.organizationName ? { organizationName: state.organizationName } : {}),
      accountTarget: state.isPersonal === false ? 'biz' : 'c',
      loginMethod: 'device-flow',
      createdAt: 0,
      ...(state.remaining !== undefined ? { remaining: state.remaining } : {}),
      ...(state.used !== undefined ? { used: state.used } : {}),
      ...(state.total !== undefined ? { total: state.total } : {}),
      ...(state.usedPercentage !== undefined ? { usedPercentage: state.usedPercentage } : {}),
      ...(state.tierName ? { tierName: state.tierName } : {}),
      ...(state.tier ? { tier: state.tier } : {}),
      ...(state.isPersonal !== undefined ? { isPersonal: state.isPersonal } : {}),
      ...(state.nextDueDate ? { nextDueDate: state.nextDueDate } : {}),
      ...(state.nextResetAt ? { nextResetAt: state.nextResetAt } : {}),
      ...(state.wallets ? { wallets: state.wallets } : {}),
      ...(state.creditBaseline !== undefined ? { creditBaseline: state.creditBaseline } : {}),
      ...(state.error ? { error: state.error } : {}),
    },
  ];
}

function accountPrimaryTitle(account: SiteAccountItem, t: TranslateFn): string {
  return account.alias || account.nickname || account.account || t('signedIn');
}

function accountSubtitle(account: SiteAccountItem): string | undefined {
  const parts: string[] = [];
  if (account.alias && account.nickname && account.nickname !== account.alias) {
    parts.push(account.nickname);
  }
  if (
    account.account &&
    account.account !== account.alias &&
    account.account !== account.nickname
  ) {
    parts.push(account.account);
  }
  if (account.organizationName) {
    parts.push(account.organizationName);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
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
  const [aliasInput, setAliasInput] = useState('');
  const [showPatAdd, setShowPatAdd] = useState(false);
  const [patInput, setPatInput] = useState('');
  const [patBusy, setPatBusy] = useState(false);
  const [activatingId, setActivatingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const accounts = useMemo(() => synthesizeAccountList(state), [state]);
  const hasSavedAccounts = accounts.length > 0;
  const mutating = activatingId !== null || removingId !== null || renameBusy;
  const authPending = login?.phase === 'pending';

  useEffect(() => {
    onLogoutBusyChange?.(mutating);
  }, [mutating, onLogoutBusyChange]);

  useEffect(() => {
    if (login === null || login.phase !== 'pending') return undefined;
    return pollLogin(siteId, (body) => {
      if (!actions.isMounted()) return;
      if (body === null) {
        setLogin({ phase: 'failed', error: t('loginTimeout') });
      } else if (body.phase === 'ready') {
        setPatInput('');
        setAliasInput('');
        setShowPatAdd(false);
        setLogin(null);
        void onAccountChanged();
      } else {
        setLogin({ phase: 'failed', error: body.error ?? t('loginFailed') });
      }
    });
  }, [login, siteId, t, onAccountChanged, actions]);

  const handleStartLogin = async (opts: { mode?: AccountLoginMode; accountId?: string } = {}) => {
    setLoginBusy(true);
    setActionError(null);
    const { signal, release } = actions.nextSignal();
    const alias = opts.mode === 'relogin' ? undefined : aliasInput.trim() || undefined;
    const hasBody = opts.mode !== undefined || opts.accountId !== undefined || alias !== undefined;
    try {
      const body = await requestJson<LoginStartResponse>(LOGIN_START_PATH, {
        siteId,
        method: 'POST',
        ...(hasBody
          ? {
              body: {
                ...(opts.mode ? { mode: opts.mode } : {}),
                ...(opts.accountId ? { accountId: opts.accountId } : {}),
                ...(alias ? { alias } : {}),
              },
            }
          : {}),
        signal,
      });
      if (signal.aborted) return;
      if (typeof body.url !== 'string' || body.url === '') throw new Error(t('loginFailed'));
      setLogin({
        phase: 'pending',
        url: body.url,
        mode: opts.mode ?? 'add',
        ...(opts.accountId ? { accountId: opts.accountId } : {}),
      });
      window.open(body.url, '_blank', 'noopener,noreferrer');
    } catch (error) {
      if (!signal.aborted) setLogin({ phase: 'failed', error: errorMessage(error) });
    } finally {
      release();
      if (actions.isMounted()) setLoginBusy(false);
    }
  };

  const handleCancelLogin = async () => {
    const { signal, release } = actions.nextSignal();
    try {
      await requestJson(LOGIN_CANCEL_PATH, { siteId, method: 'POST', signal });
    } catch {
      /* ignore cancel errors */
    } finally {
      release();
      if (actions.isMounted()) setLogin(null);
    }
  };

  const handlePatLogin = async () => {
    const trimmed = patInput.trim();
    if (trimmed === '' || patBusy) return;
    setPatBusy(true);
    setLogin(null);
    setActionError(null);
    const alias = aliasInput.trim() || undefined;
    const { signal, release } = actions.nextSignal();
    try {
      await requestJson(LOGIN_PAT_PATH, {
        siteId,
        body: {
          personalToken: trimmed,
          ...(alias ? { alias } : {}),
        },
        signal,
      });
      if (signal.aborted) return;
      setPatInput('');
      setAliasInput('');
      setShowPatAdd(false);
      await onAccountChanged();
    } catch (error) {
      if (!signal.aborted) setLogin({ phase: 'failed', error: errorMessage(error) });
    } finally {
      release();
      if (actions.isMounted()) setPatBusy(false);
    }
  };

  const handleActivate = async (accountId: string) => {
    setActivatingId(accountId);
    setActionError(null);
    const { signal, release } = actions.nextSignal();
    try {
      await requestJson(ACCOUNTS_ACTIVATE_PATH, {
        siteId,
        body: { accountId },
        signal,
      });
      if (signal.aborted) return;
      await onAccountChanged();
    } catch (error) {
      if (!signal.aborted) setActionError(`${t('accountSwitchFailed')}: ${errorMessage(error)}`);
    } finally {
      release();
      if (actions.isMounted()) setActivatingId(null);
    }
  };

  const handleRemove = async (accountId: string) => {
    setRemovingId(accountId);
    setActionError(null);
    const { signal, release } = actions.nextSignal();
    try {
      await requestJson(ACCOUNTS_REMOVE_PATH, {
        siteId,
        body: { accountId },
        signal,
      });
      if (signal.aborted) return;
      if (renamingId === accountId) {
        setRenamingId(null);
        setRenameDraft('');
      }
      await onAccountChanged();
    } catch (error) {
      if (!signal.aborted) setActionError(`${t('accountRemoveFailed')}: ${errorMessage(error)}`);
    } finally {
      release();
      if (actions.isMounted()) setRemovingId(null);
    }
  };

  const handleRenameSubmit = async (accountId: string) => {
    setRenameBusy(true);
    setActionError(null);
    const { signal, release } = actions.nextSignal();
    try {
      await requestJson(ACCOUNTS_RENAME_PATH, {
        siteId,
        body: { accountId, alias: renameDraft },
        signal,
      });
      if (signal.aborted) return;
      setRenamingId(null);
      setRenameDraft('');
      await onAccountChanged();
    } catch (error) {
      if (!signal.aborted) setActionError(`${t('accountRenameFailed')}: ${errorMessage(error)}`);
    } finally {
      release();
      if (actions.isMounted()) setRenameBusy(false);
    }
  };

  const hasNotices =
    authPending ||
    Boolean(login?.phase === 'failed' && login.error) ||
    Boolean(actionError) ||
    Boolean(!hasSavedAccounts && state?.error);

  if (!hasSavedAccounts) {
    const statusTitle =
      state === null
        ? t('loading')
        : state.status === 'unavailable'
          ? t('statusUnavailable')
          : t('notSignedIn');
    const showRefresh = state?.status === 'unavailable';

    return (
      <>
        <SettingsGroup title={t('accountHeading')}>
          <SettingsRow
            lead={<StatusDot tone={state?.status === 'unavailable' ? 'warn' : 'idle'} />}
            title={statusTitle}
            control={
              showRefresh ? (
                <Button size="sm" variant="subtle" loading={refreshBusy} onClick={onRefresh}>
                  {refreshBusy ? t('refreshing') : t('refresh')}
                </Button>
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
                    loading={loginBusy || authPending}
                    disabled={patBusy}
                    onClick={() => {
                      void handleStartLogin();
                    }}
                  >
                    {authPending || loginBusy ? t('loggingIn') : t('signInAction')}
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
                        hideOnBlur
                        disabled={patBusy || loginBusy || authPending}
                        placeholder={t('patPlaceholder')}
                        onChange={(e) => setPatInput(e.target.value)}
                      />
                    </div>
                    <Button
                      variant="subtle"
                      loading={patBusy}
                      disabled={loginBusy || authPending || patInput.trim() === ''}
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
            {authPending ? (
              <Notice kind="info">
                <Row between wrap gap="8px">
                  <span>
                    {t('loginWaiting')}{' '}
                    {login?.url ? (
                      <a
                        href={login.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{ color: 'var(--dpui-accent)' }}
                      >
                        {t('openAuthPage')}
                      </a>
                    ) : null}
                  </span>
                  <Button
                    size="sm"
                    variant="subtle"
                    onClick={() => {
                      void handleCancelLogin();
                    }}
                  >
                    {t('cancelLogin')}
                  </Button>
                </Row>
              </Notice>
            ) : null}
            {login?.phase === 'failed' && login.error ? (
              <Notice kind="error" dismissible onDismiss={() => setLogin(null)}>
                {login.error}
              </Notice>
            ) : null}
            {actionError ? (
              <Notice kind="error" dismissible onDismiss={() => setActionError(null)}>
                {actionError}
              </Notice>
            ) : null}
            {state?.error ? <Notice kind="warn">{state.error.message}</Notice> : null}
          </Stack>
        ) : null}
      </>
    );
  }

  return (
    <Stack gap="12px">
      <SettingsGroup title={t('accountsHeading')}>
        <Stack gap="10px">
          <Row gap="8px" wrap>
            <div style={{ flex: '1 1 180px', minWidth: 0 }}>
              <TextInput
                type="text"
                aria-label={t('accountAliasPlaceholder')}
                placeholder={t('accountAliasPlaceholder')}
                value={aliasInput}
                disabled={loginBusy || patBusy || authPending}
                onChange={(e) => setAliasInput(e.target.value)}
              />
            </div>
            <Button
              size="sm"
              variant="primary"
              loading={loginBusy || (authPending && login?.mode !== 'relogin')}
              disabled={patBusy || authPending || mutating || externalBusy}
              onClick={() => {
                void handleStartLogin({ mode: 'add' });
              }}
            >
              {t('addAccountBrowser')}
            </Button>
            <Button
              size="sm"
              variant="subtle"
              disabled={loginBusy || patBusy || authPending || mutating || externalBusy}
              onClick={() => setShowPatAdd((prev) => !prev)}
            >
              {t('addAccountPat')}
            </Button>
            <Button
              size="sm"
              variant="subtle"
              loading={refreshBusy}
              disabled={mutating}
              onClick={onRefresh}
            >
              {refreshBusy ? t('refreshing') : t('refresh')}
            </Button>
          </Row>

          {showPatAdd ? (
            <Card aria-label={t('addAccountPatTitle')}>
              <Stack gap="8px">
                <Caption>{t('addAccountPatTitle')}</Caption>
                <Row gap="8px" wrap>
                  <div style={{ flex: '1 1 200px', minWidth: 0 }}>
                    <SecretInput
                      value={patInput}
                      disabled={patBusy || loginBusy || authPending}
                      placeholder={t('patPlaceholder')}
                      onChange={(e) => setPatInput(e.target.value)}
                    />
                  </div>
                  <Button
                    size="sm"
                    variant="primary"
                    loading={patBusy}
                    disabled={loginBusy || authPending || patInput.trim() === ''}
                    onClick={() => {
                      void handlePatLogin();
                    }}
                  >
                    {patBusy ? t('patLoggingIn') : t('signInAction')}
                  </Button>
                  <Button
                    size="sm"
                    variant="subtle"
                    disabled={patBusy}
                    onClick={() => {
                      setPatInput('');
                      setShowPatAdd(false);
                    }}
                  >
                    {t('accountRenameCancel')}
                  </Button>
                </Row>
              </Stack>
            </Card>
          ) : null}

          {authPending ? (
            <Notice kind="info">
              <Row between wrap gap="8px">
                <span>
                  {t('loginWaiting')}{' '}
                  {login?.url ? (
                    <a
                      href={login.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ color: 'var(--dpui-accent)' }}
                    >
                      {t('openAuthPage')}
                    </a>
                  ) : null}
                </span>
                <Button
                  size="sm"
                  variant="subtle"
                  onClick={() => {
                    void handleCancelLogin();
                  }}
                >
                  {t('cancelLogin')}
                </Button>
              </Row>
            </Notice>
          ) : null}

          {login?.phase === 'failed' && login.error ? (
            <Notice kind="error" dismissible onDismiss={() => setLogin(null)}>
              {login.error}
            </Notice>
          ) : null}
          {actionError ? (
            <Notice kind="error" dismissible onDismiss={() => setActionError(null)}>
              {actionError}
            </Notice>
          ) : null}

          <Stack gap="10px">
            {accounts.map((account) => {
              const title = accountPrimaryTitle(account, t);
              const subtitle = accountSubtitle(account);
              const isActivating = activatingId === account.id;
              const isRemoving = removingId === account.id;
              const isRenaming = renamingId === account.id;
              const isRelogging =
                authPending && login?.mode === 'relogin' && login.accountId === account.id;
              const dotTone =
                account.status === 'signed-in'
                  ? 'ok'
                  : account.status === 'unavailable'
                    ? 'warn'
                    : 'idle';

              return (
                <Card key={account.id} as="article" active={account.active}>
                  <Stack gap="10px">
                    <Row between wrap gap="8px">
                      <Stack gap="2px" style={{ minWidth: 0 }}>
                        <Row gap="6px" wrap>
                          <StatusDot tone={dotTone} />
                          <strong>{title}</strong>
                          {account.active ? <Tag tone="ok">{t('accountActiveTag')}</Tag> : null}
                          {account.tierName ? <Tag tone="brand">{account.tierName}</Tag> : null}
                        </Row>
                        {subtitle ? <Caption>{subtitle}</Caption> : null}
                      </Stack>

                      <Row gap="6px" wrap>
                        {!account.active ? (
                          <Button
                            size="sm"
                            variant="primary"
                            loading={isActivating}
                            disabled={mutating || externalBusy || authPending}
                            onClick={() => {
                              void handleActivate(account.id);
                            }}
                          >
                            {isActivating ? t('accountSwitching') : t('accountUse')}
                          </Button>
                        ) : null}
                        <Button
                          size="sm"
                          variant="subtle"
                          disabled={mutating || externalBusy || authPending}
                          onClick={() => {
                            if (isRenaming) {
                              setRenamingId(null);
                              setRenameDraft('');
                            } else {
                              setRenamingId(account.id);
                              setRenameDraft(account.alias ?? '');
                            }
                          }}
                        >
                          {t('accountRename')}
                        </Button>
                        <Button
                          size="sm"
                          variant="subtle"
                          loading={isRelogging}
                          disabled={mutating || externalBusy || loginBusy || patBusy || authPending}
                          onClick={() => {
                            void handleStartLogin({ mode: 'relogin', accountId: account.id });
                          }}
                        >
                          {t('accountRelogin')}
                        </Button>
                        <ConfirmButton
                          size="sm"
                          variant="danger"
                          label={isRemoving ? t('loggingOut') : t('accountRemove')}
                          confirmLabel={t('confirmRemoveAccount')}
                          disabled={mutating || externalBusy}
                          onConfirm={() => {
                            void handleRemove(account.id);
                          }}
                        />
                      </Row>
                    </Row>

                    {isRenaming ? (
                      <Row gap="8px" wrap>
                        <div style={{ flex: '1 1 180px', minWidth: 0 }}>
                          <TextInput
                            type="text"
                            aria-label={t('accountRename')}
                            placeholder={t('accountAliasPlaceholder')}
                            value={renameDraft}
                            disabled={renameBusy}
                            onChange={(e) => setRenameDraft(e.target.value)}
                          />
                        </div>
                        <Button
                          size="sm"
                          variant="primary"
                          loading={renameBusy}
                          onClick={() => {
                            void handleRenameSubmit(account.id);
                          }}
                        >
                          {t('accountRenameSave')}
                        </Button>
                        <Button
                          size="sm"
                          variant="subtle"
                          disabled={renameBusy}
                          onClick={() => {
                            setRenamingId(null);
                            setRenameDraft('');
                          }}
                        >
                          {t('accountRenameCancel')}
                        </Button>
                      </Row>
                    ) : null}

                    {account.status === 'signed-in' ? <QuotaBar status={account} t={t} /> : null}
                    {account.error ? <Notice kind="warn">{account.error.message}</Notice> : null}
                  </Stack>
                </Card>
              );
            })}
          </Stack>
        </Stack>
      </SettingsGroup>
    </Stack>
  );
}
