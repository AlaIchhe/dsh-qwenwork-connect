import {
  DirtyBar,
  Notice,
  SegmentedControl,
  SettingsGroup,
  SettingsRow,
  Stack,
  Switch,
  Tag,
} from 'dsh-provider-ui';
import { useState } from 'react';
import {
  DATA_POLICY_PATH,
  type DataPolicyResponse,
  type DataPolicyState,
  type PluginSettingsSnapshot,
  SETTINGS_PATH,
  type SettingsResponse,
} from '../../shared/contracts.js';
import type { SiteId } from '../../shared/sites.js';
import { setBillingPerTurn } from '../billing-store.js';
import { useAbortableActions } from '../hooks.js';
import type { TranslateFn } from '../i18n.js';
import { errorMessage, requestJson } from '../request.js';
import { settingsChanges, type UiChanges } from '../settings-draft.js';

const CONTEXT_TIERS = [
  { value: 0, labelKey: 'settingsContextDefault' },
  { value: 200_000, label: '200K' },
  { value: 400_000, label: '400K' },
  { value: 1_000_000, label: '1M' },
] as const;

// Global preferences outlive the site-specific account and privacy controls.
export function useSettingsEditor(t: TranslateFn) {
  const actions = useAbortableActions();
  const [changes, setChanges] = useState<UiChanges>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  const edit = (next: UiChanges) => {
    if (saving) return;
    setChanges(next);
    setSavedNotice(false);
    setError(null);
  };

  const save = async (patch: UiChanges, onSaved: (next: PluginSettingsSnapshot) => void) => {
    if (saving || !Object.keys(patch).length) return;
    setSaving(true);
    setError(null);
    setSavedNotice(false);
    const { signal, release } = actions.nextSignal();
    try {
      const body = await requestJson<SettingsResponse>(SETTINGS_PATH, { body: patch, signal });
      if (signal.aborted) return;
      if (!body.settings) throw new Error(t('requestFailed'));
      if (typeof body.settings.billingPerTurn === 'boolean') {
        setBillingPerTurn(body.settings.billingPerTurn);
      }
      onSaved(body.settings);
      setChanges({});
      setSavedNotice(true);
    } catch (err) {
      if (!signal.aborted) setError(`${t('settingsSaveFailed')}: ${errorMessage(err)}`);
    } finally {
      release();
      if (actions.isMounted()) setSaving(false);
    }
  };

  return { changes, saving, error, savedNotice, edit, save };
}

export function SettingsSection(props: {
  readonly siteId: SiteId;
  readonly accountId?: string;
  readonly signedIn: boolean;
  readonly dataPolicy?: DataPolicyState;
  readonly settings: PluginSettingsSnapshot;
  readonly editor: ReturnType<typeof useSettingsEditor>;
  readonly onSaved: (next: PluginSettingsSnapshot) => void;
  readonly onDataPolicyChanged: (next: DataPolicyState) => void;
  readonly t: TranslateFn;
}) {
  const { siteId, signedIn, dataPolicy, settings, onSaved, onDataPolicyChanged, t } = props;

  const actions = useAbortableActions();
  const { changes, saving, error, savedNotice, edit, save } = props.editor;
  const patch = settingsChanges(settings, changes);
  const draft = { ...settings, ...patch };
  const dirty = Object.keys(patch).length > 0;

  const [policyBusy, setPolicyBusy] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);

  const updateDraft = (update: UiChanges) => {
    edit(settingsChanges(settings, { ...patch, ...update }));
  };

  const handleToggleDataPolicy = async (shared: boolean) => {
    setPolicyBusy(true);
    setPolicyError(null);
    const { signal, release } = actions.nextSignal();
    try {
      const body = await requestJson<DataPolicyResponse>(DATA_POLICY_PATH, {
        siteId,
        accountId: props.accountId,
        body: { mode: shared ? 'shared' : 'private' },
        signal,
      });
      if (signal.aborted) return;
      if (!body.dataPolicy) throw new Error(t('requestFailed'));
      onDataPolicyChanged(body.dataPolicy);
    } catch (err) {
      if (!signal.aborted) setPolicyError(`${t('privacySaveFailed')}: ${errorMessage(err)}`);
    } finally {
      release();
      if (actions.isMounted()) setPolicyBusy(false);
    }
  };

  const customTiers = Array.from(
    new Set([settings.contextWindowTier, draft.contextWindowTier]),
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
              control={
                <Switch
                  checked={dataPolicy.mode === 'shared'}
                  disabled={policyBusy}
                  aria-label={t('privacyDataSharingSwitch')}
                  onChange={(checked) => {
                    void handleToggleDataPolicy(checked);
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
          {policyError ? (
            <Notice kind="error" style={{ marginTop: 8 }}>
              {policyError}
            </Notice>
          ) : null}
        </SettingsGroup>
      ) : null}

      <SettingsGroup title={t('settingsHeading')}>
        <SettingsRow
          title={t('settingsContextTier')}
          description={t('settingsContextTierHint')}
          controlWidth="wide"
          control={
            <SegmentedControl
              ariaLabel={t('settingsContextTier')}
              value={String(draft.contextWindowTier)}
              disabled={saving}
              onChange={(value) => updateDraft({ contextWindowTier: Number(value) })}
              options={tierOptions}
            />
          }
        />

        <SettingsRow
          title={t('settingsStallGuard')}
          description={t('settingsStallGuardHint')}
          control={
            <Switch
              checked={draft.stallGuardEnabled}
              disabled={saving}
              aria-label={t('settingsStallGuard')}
              onChange={(checked) => updateDraft({ stallGuardEnabled: checked })}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={t('settingsBillingHeading')}>
        <SettingsRow
          title={t('settingsBillingTitleSync')}
          description={t('settingsBillingTitleSyncHint')}
          control={
            <Switch
              checked={draft.billingSyncSessionTitle}
              disabled={saving}
              aria-label={t('settingsBillingTitleSync')}
              onChange={(checked) => updateDraft({ billingSyncSessionTitle: checked })}
            />
          }
        />
        <SettingsRow
          title={t('settingsBillingPerTurn')}
          description={t('settingsBillingPerTurnHint')}
          control={
            <Switch
              checked={draft.billingPerTurn}
              disabled={saving}
              aria-label={t('settingsBillingPerTurn')}
              onChange={(checked) => updateDraft({ billingPerTurn: checked })}
            />
          }
        />
        <SettingsRow
          title={t('settingsBillingMerge')}
          description={t('settingsBillingMergeHint')}
          controlWidth="wide"
          control={
            <SegmentedControl
              ariaLabel={t('settingsBillingMerge')}
              value={draft.billingMergeMode}
              disabled={saving}
              onChange={(value) => {
                if (value === 'turn' || value === 'window' || value === 'none') {
                  updateDraft({
                    billingMergeMode: value,
                    billingMergeWindowMin:
                      value === 'window'
                        ? draft.billingMergeWindowMin || 15
                        : settings.billingMergeWindowMin,
                  });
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
        {draft.billingMergeMode === 'window' && (
          <SettingsRow
            title={t('settingsBillingWindowLength')}
            description={t('settingsBillingWindowHint')}
            controlWidth="wide"
            control={
              <SegmentedControl
                ariaLabel={t('settingsBillingWindowLength')}
                value={String(draft.billingMergeWindowMin)}
                disabled={saving}
                onChange={(value) => updateDraft({ billingMergeWindowMin: Number(value) })}
                options={mergeWindowOptions(t, draft.billingMergeWindowMin)}
              />
            }
          />
        )}
      </SettingsGroup>

      {error || savedNotice || dirty ? (
        <Stack gap="10px" style={{ marginTop: 10 }}>
          {error ? <Notice kind="error">{error}</Notice> : null}
          {savedNotice ? <Notice kind="ok">{t('settingsSaved')}</Notice> : null}

          <DirtyBar
            dirty={dirty}
            saving={saving}
            saveLabel={t('settingsSave')}
            savingLabel={t('settingsSaving')}
            discardLabel={t('discard')}
            onSave={() => {
              void save(patch, onSaved);
            }}
            onDiscard={() => edit({})}
          />
        </Stack>
      ) : null}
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
