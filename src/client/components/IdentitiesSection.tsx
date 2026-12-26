import { Button, Notice, Row, SettingsGroup, SettingsRow, Tag, Text } from 'dsh-provider-ui';
import { useEffect, useState } from 'react';
import {
  IDENTITIES_PATH,
  IDENTITIES_SWITCH_PATH,
  type IdentitiesResponse,
  type IdentityItem,
} from '../../shared/contracts.js';
import type { SiteId } from '../../shared/sites.js';
import { useAbortableActions } from '../hooks.js';
import type { TranslateFn } from '../i18n.js';
import { errorMessage, requestJson } from '../request.js';

function identityKey(item: IdentityItem): string {
  return `${item.target}:${item.userId}:${item.teamId ?? ''}`;
}

export function IdentitiesSection(props: {
  readonly siteId: SiteId;
  readonly accountId?: string;
  readonly accountLabel?: string;
  readonly disabled?: boolean;
  readonly onSwitched: () => Promise<unknown>;
  readonly onBusyChange?: (busy: boolean) => void;
  readonly t: TranslateFn;
}) {
  const { siteId, accountLabel, disabled = false, onSwitched, onBusyChange, t } = props;
  const actions = useAbortableActions();
  const [identities, setIdentities] = useState<readonly IdentityItem[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [switchingKey, setSwitchingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const busy = loading || switchingKey !== null;

  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);

  const handleLoad = async () => {
    setLoading(true);
    setError(null);
    const { signal, release } = actions.nextSignal();
    try {
      const body = await requestJson<IdentitiesResponse>(IDENTITIES_PATH, {
        siteId,
        accountId: props.accountId,
        signal,
      });
      if (signal.aborted) return;
      if (!Array.isArray(body.identities)) throw new Error(t('requestFailed'));
      setIdentities(body.identities);
    } catch (err) {
      if (!signal.aborted) setError(errorMessage(err));
    } finally {
      release();
      if (actions.isMounted()) setLoading(false);
    }
  };

  const handleSwitch = async (item: IdentityItem) => {
    const key = identityKey(item);
    setSwitchingKey(key);
    setError(null);
    const { signal, release } = actions.nextSignal();
    try {
      await requestJson(IDENTITIES_SWITCH_PATH, {
        siteId,
        accountId: props.accountId,
        body: {
          target: item.target,
          ...(item.teamId ? { teamId: item.teamId } : {}),
          ...(item.orgId ? { orgId: item.orgId } : {}),
        },
        signal,
      });
      if (signal.aborted) return;
      setIdentities(null);
      await onSwitched();
    } catch (err) {
      if (!signal.aborted) setError(`${t('identitySwitchFailed')}: ${errorMessage(err)}`);
    } finally {
      release();
      if (actions.isMounted()) setSwitchingKey(null);
    }
  };

  return (
    <SettingsGroup title={t('identitiesHeading')}>
      <SettingsRow
        title={t('identitiesRowTitle')}
        description={
          accountLabel ? t('identitiesForAccount', { account: accountLabel }) : undefined
        }
        control={
          <Button
            size="sm"
            variant="subtle"
            loading={loading}
            disabled={switchingKey !== null || disabled}
            onClick={() => {
              void handleLoad();
            }}
          >
            {loading ? t('loadingIdentities') : t('loadIdentities')}
          </Button>
        }
      />
      {identities?.length === 0 ? (
        <Text as="div" size="xs" tone="muted" style={{ paddingTop: 6 }}>
          {t('identitiesEmpty')}
        </Text>
      ) : null}
      {identities?.map((item) => {
        const key = identityKey(item);
        const isSwitching = switchingKey === key;
        const hasStatusTag = item.current || item.status !== 'active';
        return (
          <SettingsRow
            key={key}
            sub
            title={item.orgName || t('identityPersonal')}
            aside={
              hasStatusTag ? (
                <Row gap="6px">
                  {item.current ? <Tag tone="brand">{t('identityCurrent')}</Tag> : null}
                  {item.status !== 'active' ? (
                    <Tag tone="warn">{t('identityUnavailable')}</Tag>
                  ) : null}
                </Row>
              ) : undefined
            }
            control={
              !item.current && item.status === 'active' ? (
                <Button
                  size="sm"
                  variant="subtle"
                  loading={isSwitching}
                  disabled={(busy && !isSwitching) || disabled}
                  onClick={() => {
                    void handleSwitch(item);
                  }}
                >
                  {isSwitching ? t('identitySwitching') : t('identitySwitch')}
                </Button>
              ) : undefined
            }
          />
        );
      })}
      {error ? (
        <Notice kind="error" dismissible onDismiss={() => setError(null)} style={{ marginTop: 8 }}>
          {error}
        </Notice>
      ) : null}
    </SettingsGroup>
  );
}
