import {
  Button,
  Chip,
  DirtyBar,
  Notice,
  Row,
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
import { useAbortableActions } from '../hooks.js';
import type { TranslateFn } from '../i18n.js';
import { errorMessage, requestJson } from '../request.js';
import { DEFAULT_UI_DRAFT, settingsChanges, type UiChanges } from '../settings-draft.js';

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
  readonly siteLabel: string;
  readonly signedIn: boolean;
  readonly dataPolicy?: DataPolicyState;
  readonly settings: PluginSettingsSnapshot;
  readonly editor: ReturnType<typeof useSettingsEditor>;
  readonly onSaved: (next: PluginSettingsSnapshot) => void;
  readonly onDataPolicyChanged: (next: DataPolicyState) => void;
  readonly t: TranslateFn;
}) {
  const { siteId, siteLabel, signedIn, dataPolicy, settings, onSaved, onDataPolicyChanged, t } =
    props;

  const actions = useAbortableActions();
  const { changes, saving, error, savedNotice, edit, save } = props.editor;
  const patch = settingsChanges(settings, changes);
  const draft = { ...settings, ...patch };
  const isDefaultDraft =
    draft.contextWindowTier === DEFAULT_UI_DRAFT.contextWindowTier &&
    draft.stallGuardEnabled === DEFAULT_UI_DRAFT.stallGuardEnabled;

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

  return (
    <Stack gap="12px">
      {signedIn && dataPolicy ? (
        <Stack gap="8px">
          <SettingsGroup title={t('privacyHeading')}>
            {dataPolicy.modifiable ? (
              <SettingsRow
                title={t('privacyDataSharingSwitch')}
                description={t('privacyDataSharingHint')}
                aside={<Tag tone="default">{siteLabel}</Tag>}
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
                aside={<Tag tone="default">{siteLabel}</Tag>}
                control={
                  <Row gap="6px" wrap>
                    <Tag tone={dataPolicy.mode === 'private' ? 'ok' : 'warn'}>
                      {dataPolicy.mode === 'private'
                        ? t('privacyModePrivate')
                        : t('privacyModeShared')}
                    </Tag>
                    <Tag tone="default">{t('privacyTeamManaged')}</Tag>
                  </Row>
                }
              />
            )}
          </SettingsGroup>
          {policyError ? <Notice kind="error">{policyError}</Notice> : null}
        </Stack>
      ) : null}

      <SettingsGroup title={t('settingsHeading')}>
        <SettingsRow
          layout="block"
          title={t('settingsContextTier')}
          description={t('settingsContextTierHint')}
          aside={<Tag tone="default">{t('settingsScopeGlobal')}</Tag>}
          control={
            <Row gap="6px" wrap>
              {CONTEXT_TIERS.map((tier) => (
                <Chip
                  key={tier.value}
                  type="button"
                  disabled={saving}
                  active={draft.contextWindowTier === tier.value}
                  onClick={() => updateDraft({ contextWindowTier: tier.value })}
                >
                  {'labelKey' in tier ? t(tier.labelKey) : tier.label}
                </Chip>
              ))}
              {!CONTEXT_TIERS.some((tier) => tier.value === draft.contextWindowTier) ? (
                <Tag tone="default">{draft.contextWindowTier.toLocaleString()}</Tag>
              ) : null}
            </Row>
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

        <SettingsRow
          sub
          title={t('settingsReset')}
          description={t('settingsResetHint')}
          note={t('settingsSubtitle')}
          control={
            <Button
              size="sm"
              variant="subtle"
              disabled={saving || isDefaultDraft}
              onClick={() => edit(settingsChanges(settings, DEFAULT_UI_DRAFT))}
            >
              {t('settingsReset')}
            </Button>
          }
        />
      </SettingsGroup>

      {error ? <Notice kind="error">{error}</Notice> : null}
      {savedNotice ? <Notice kind="ok">{t('settingsSaved')}</Notice> : null}

      <DirtyBar
        dirty={Object.keys(patch).length > 0}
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
  );
}
