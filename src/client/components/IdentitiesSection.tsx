import { Button, Notice, Row, SettingsGroup, SettingsRow, Stack, Tag } from 'dsh-provider-ui';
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
  readonly disabled?: boolean;
  readonly onSwitched: () => Promise<unknown>;
  readonly onBusyChange?: (busy: boolean) => void;
  readonly t: TranslateFn;
}) {
  const { siteId, disabled = false, onSwitched, onBusyChange, t } = props;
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
      const body = await requestJson<IdentitiesResponse>(IDENTITIES_PATH, { siteId, signal });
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
    <Stack gap="8px">
      <SettingsGroup title={t('identitiesHeading')}>
        <SettingsRow
          title={t('identitiesHeading')}
          control={
            <Button
              size="sm"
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
        {identities?.map((item) => {
          const key = identityKey(item);
          const isSwitching = switchingKey === key;
          return (
            <SettingsRow
              key={key}
              sub
              title={item.orgName ?? t('identityPersonal')}
              aside={
                <Row gap="6px">
                  <Tag tone={item.current ? 'brand' : 'default'}>
                    {item.current ? t('identityCurrent') : item.target}
                  </Tag>
                  {item.status !== 'active' ? <Tag tone="warn">{item.status}</Tag> : null}
                </Row>
              }
              control={
                !item.current && item.status === 'active' ? (
                  <Button
                    size="sm"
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
      </SettingsGroup>
      {error ? <Notice kind="error">{error}</Notice> : null}
    </Stack>
  );
}
