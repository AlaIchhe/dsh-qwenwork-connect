import {
  type OptimisticSettingsState,
  SegmentedControl,
  SettingsGroup,
  SettingsRow,
  Switch,
  Tag,
  useOptimisticSettings,
} from 'dsh-provider-ui';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  DATA_POLICY_PATH,
  type DataPolicyMode,
  type DataPolicyResponse,
  type DataPolicyState,
  type PluginSettingsSnapshot,
  SETTINGS_PATH,
  type SettingsResponse,
} from '../../shared/contracts.js';
import type { SiteId } from '../../shared/sites.js';
import { setBillingPerTurn } from '../billing-store.js';
import type { TranslateFn } from '../i18n.js';
import { errorMessage, requestJson } from '../request.js';

export type UiSettings = Pick<
  PluginSettingsSnapshot,
  | 'contextWindowTier'
  | 'stallGuardEnabled'
  | 'billingSyncSessionTitle'
  | 'billingMergeMode'
  | 'billingMergeWindowMin'
  | 'billingPerTurn'
>;

export const DEFAULT_UI_SETTINGS: UiSettings = {
  contextWindowTier: 0,
  stallGuardEnabled: true,
  billingSyncSessionTitle: false,
  billingMergeMode: 'turn',
  billingMergeWindowMin: 15,
  billingPerTurn: true,
};

export function pickUiSettings(snapshot: PluginSettingsSnapshot): UiSettings {
  return {
    contextWindowTier: snapshot.contextWindowTier,
    stallGuardEnabled: snapshot.stallGuardEnabled,
    billingSyncSessionTitle: snapshot.billingSyncSessionTitle,
    billingMergeMode: snapshot.billingMergeMode,
    billingMergeWindowMin: snapshot.billingMergeWindowMin,
    billingPerTurn: snapshot.billingPerTurn,
  };
}

const CONTEXT_TIERS = [
  { value: 0, labelKey: 'settingsContextDefault' },
  { value: 200_000, label: '200K' },
  { value: 400_000, label: '400K' },
  { value: 1_000_000, label: '1M' },
] as const;

function formatRowError(error: unknown, prefix: string): string | undefined {
  if (error === undefined || error === null) return undefined;
  return `${prefix}: ${errorMessage(error)}`;
}

// Global preferences outlive site-specific account and privacy controls.
export function useGlobalSettings(
  confirmed: PluginSettingsSnapshot | undefined,
  onSaved: (next: PluginSettingsSnapshot) => void,
  t: TranslateFn,
): OptimisticSettingsState<UiSettings> {
  const lastConfirmedRef = useRef<UiSettings>(DEFAULT_UI_SETTINGS);
  const [revision, setRevision] = useState(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const source = useMemo<UiSettings>(() => {
    if (!confirmed) return lastConfirmedRef.current;
    const next = pickUiSettings(confirmed);
    lastConfirmedRef.current = next;
    return next;
  }, [confirmed]);

  return useOptimisticSettings<UiSettings>({
    source,
    revision,
    rejectedMessage: t('settingsSaveFailed'),
    onCommit: async (patch) => {
      const body = await requestJson<SettingsResponse>(SETTINGS_PATH, { body: patch });
      if (!body.settings) throw new Error(t('requestFailed'));
      if (typeof body.settings.billingPerTurn === 'boolean') {
        setBillingPerTurn(body.settings.billingPerTurn);
      }
      onSaved(body.settings);
      if (mountedRef.current) {
        setRevision((n) => n + 1);
      }
      return true;
    },
  });
}

export function SettingsSection(props: {
  readonly siteId: SiteId;
  readonly accountId?: string;
  readonly signedIn: boolean;
  readonly dataPolicy?: DataPolicyState;
  readonly confirmedSettings: PluginSettingsSnapshot;
  readonly settings: OptimisticSettingsState<UiSettings>;
  readonly onDataPolicyChanged: (next: DataPolicyState) => void;
  readonly t: TranslateFn;
}) {
  const { siteId, signedIn, dataPolicy, confirmedSettings, settings, onDataPolicyChanged, t } =
    props;

  const [policyRevision, setPolicyRevision] = useState(0);
  const policyMountedRef = useRef(true);

  useEffect(() => {
    policyMountedRef.current = true;
    return () => {
      policyMountedRef.current = false;
    };
  }, []);

  const policySource = useMemo<{ mode: DataPolicyMode }>(
    () => ({ mode: dataPolicy?.mode ?? 'private' }),
    [dataPolicy?.mode],
  );

  const policy = useOptimisticSettings<{ mode: DataPolicyMode }>({
    source: policySource,
    revision: policyRevision,
    rejectedMessage: t('privacySaveFailed'),
    onCommit: async (patch) => {
      if (!patch.mode) return true;
      const body = await requestJson<DataPolicyResponse>(DATA_POLICY_PATH, {
        siteId,
        accountId: props.accountId,
        body: { mode: patch.mode },
      });
      if (!body.dataPolicy) throw new Error(t('requestFailed'));
      onDataPolicyChanged(body.dataPolicy);
      if (policyMountedRef.current) {
        setPolicyRevision((n) => n + 1);
      }
      return true;
    },
  });

  const current = settings.value;
  const saveFailedPrefix = t('settingsSaveFailed');

  const customTiers = Array.from(
    new Set([confirmedSettings.contextWindowTier, current.contextWindowTier]),
  ).filter((value) => !CONTEXT_TIERS.some((tier) => tier.value === value));

  const tierOptions = [
    ...CONTEXT_TIERS.map((tier) => ({
      value: String(tier.value),
      label: 'labelKey' in tier ? t(tier.labelKey) : tier.label,
    })),
    ...customTiers.map((value) => ({
      value: String(value),
      label: value.toLocaleString(),
    })),
  ];

  return (
    <>
      {signedIn && dataPolicy ? (
        <SettingsGroup title={t('privacyHeading')}>
          {dataPolicy.modifiable ? (
            <SettingsRow
              title={t('privacyDataSharingSwitch')}
              description={t('privacyDataSharingHint')}
              busy={policy.isPending('mode')}
              error={formatRowError(policy.errorOf('mode'), t('privacySaveFailed'))}
              onRetry={() => {
                void policy.retry('mode');
              }}
              control={
                <Switch
                  checked={policy.value.mode === 'shared'}
                  aria-label={t('privacyDataSharingSwitch')}
                  onChange={(checked) => {
                    void policy.setField('mode', checked ? 'shared' : 'private');
                  }}
                />
              }
            />
          ) : (
            <SettingsRow
              title={t('privacyDataSharing')}
              description={t('privacyTeamManaged')}
              control={
                <Tag tone={dataPolicy.mode === 'private' ? 'ok' : 'warn'}>
                  {dataPolicy.mode === 'private' ? t('privacyModePrivate') : t('privacyModeShared')}
                </Tag>
              }
            />
          )}
        </SettingsGroup>
      ) : null}

      <SettingsGroup title={t('settingsHeading')}>
        <SettingsRow
          title={t('settingsContextTier')}
          description={t('settingsContextTierHint')}
          busy={settings.isPending('contextWindowTier')}
          error={formatRowError(settings.errorOf('contextWindowTier'), saveFailedPrefix)}
          onRetry={() => {
            void settings.retry('contextWindowTier');
          }}
          controlWidth="wide"
          control={
            <SegmentedControl
              ariaLabel={t('settingsContextTier')}
              value={String(current.contextWindowTier)}
              onChange={(value) => {
                void settings.setField('contextWindowTier', Number(value));
              }}
              options={tierOptions}
            />
          }
        />

        <SettingsRow
          title={t('settingsStallGuard')}
          description={t('settingsStallGuardHint')}
          busy={settings.isPending('stallGuardEnabled')}
          error={formatRowError(settings.errorOf('stallGuardEnabled'), saveFailedPrefix)}
          onRetry={() => {
            void settings.retry('stallGuardEnabled');
          }}
          control={
            <Switch
              checked={current.stallGuardEnabled}
              aria-label={t('settingsStallGuard')}
              onChange={(checked) => {
                void settings.setField('stallGuardEnabled', checked);
              }}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={t('settingsBillingHeading')}>
        <SettingsRow
          title={t('settingsBillingTitleSync')}
          description={t('settingsBillingTitleSyncHint')}
          busy={settings.isPending('billingSyncSessionTitle')}
          error={formatRowError(settings.errorOf('billingSyncSessionTitle'), saveFailedPrefix)}
          onRetry={() => {
            void settings.retry('billingSyncSessionTitle');
          }}
          control={
            <Switch
              checked={current.billingSyncSessionTitle}
              aria-label={t('settingsBillingTitleSync')}
              onChange={(checked) => {
                void settings.setField('billingSyncSessionTitle', checked);
              }}
            />
          }
        />
        <SettingsRow
          title={t('settingsBillingPerTurn')}
          description={t('settingsBillingPerTurnHint')}
          busy={settings.isPending('billingPerTurn')}
          error={formatRowError(settings.errorOf('billingPerTurn'), saveFailedPrefix)}
          onRetry={() => {
            void settings.retry('billingPerTurn');
          }}
          control={
            <Switch
              checked={current.billingPerTurn}
              aria-label={t('settingsBillingPerTurn')}
              onChange={(checked) => {
                void settings.setField('billingPerTurn', checked);
              }}
            />
          }
        />
        <SettingsRow
          title={t('settingsBillingMerge')}
          description={t('settingsBillingMergeHint')}
          busy={settings.isPending('billingMergeMode')}
          error={formatRowError(settings.errorOf('billingMergeMode'), saveFailedPrefix)}
          onRetry={() => {
            void settings.retry('billingMergeMode');
          }}
          controlWidth="wide"
          control={
            <SegmentedControl
              ariaLabel={t('settingsBillingMerge')}
              value={current.billingMergeMode}
              onChange={(value) => {
                if (value === 'turn' || value === 'window' || value === 'none') {
                  if (value === 'window' && !(current.billingMergeWindowMin > 0)) {
                    void settings.update({
                      billingMergeMode: value,
                      billingMergeWindowMin: 15,
                    });
                  } else {
                    void settings.setField('billingMergeMode', value);
                  }
                }
              }}
              options={[
                { value: 'turn', label: t('settingsBillingTurn') },
                { value: 'window', label: t('settingsBillingWindow') },
                { value: 'none', label: t('settingsBillingMergeOff') },
              ]}
            />
          }
        />
        {current.billingMergeMode === 'window' && (
          <SettingsRow
            sub
            title={t('settingsBillingWindowLength')}
            description={t('settingsBillingWindowHint')}
            busy={settings.isPending('billingMergeWindowMin')}
            error={formatRowError(settings.errorOf('billingMergeWindowMin'), saveFailedPrefix)}
            onRetry={() => {
              void settings.retry('billingMergeWindowMin');
            }}
            controlWidth="wide"
            control={
              <SegmentedControl
                ariaLabel={t('settingsBillingWindowLength')}
                value={String(current.billingMergeWindowMin)}
                onChange={(value) => {
                  void settings.setField('billingMergeWindowMin', Number(value));
                }}
                options={mergeWindowOptions(t, current.billingMergeWindowMin)}
              />
            }
          />
        )}
      </SettingsGroup>
    </>
  );
}

function mergeWindowOptions(t: TranslateFn, current: number) {
  const presets = [5, 10, 15, 30];
  const values = presets.includes(current) ? presets : [...presets, current].sort((a, b) => a - b);
  return values.map((minutes) => ({
    value: String(minutes),
    label:
      minutes >= 60 && minutes % 60 === 0
        ? t('settingsBillingMergeHours', { hours: minutes / 60 })
        : t('settingsBillingMergeMinutes', { minutes }),
  }));
}
