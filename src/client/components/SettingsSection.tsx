import { useEffect, useState } from 'react';
import {
  Chip,
  DirtyBar,
  Field,
  KeyValueRow,
  Notice,
  Row,
  Section,
  SwitchRow,
  Tag,
} from 'dsh-provider-ui';
import {
  DATA_POLICY_PATH,
  SETTINGS_PATH,
  pathForSite,
  type DataPolicyMode,
  type DataPolicyResponse,
  type DataPolicyState,
  type PluginSettingsSnapshot,
  type SettingsResponse,
} from '../../shared/contracts.js';
import type { SiteId } from '../../shared/sites.js';
import type { TranslateFn } from '../i18n.js';

interface UiSettingsDraft {
  readonly contextWindowTier: number;
  readonly stallGuardEnabled: boolean;
}

const DEFAULT_UI_DRAFT: UiSettingsDraft = {
  contextWindowTier: 0,
  stallGuardEnabled: true,
};

const CONTEXT_TIERS = [
  { value: 0, labelKey: 'settingsContextDefault' },
  { value: 200_000, label: '200K' },
  { value: 400_000, label: '400K' },
  { value: 1_000_000, label: '1M' },
] as const;

function pickUiDraft(settings: PluginSettingsSnapshot): UiSettingsDraft {
  return {
    contextWindowTier: settings.contextWindowTier,
    stallGuardEnabled: settings.stallGuardEnabled,
  };
}

export function SettingsSection(props: {
  readonly siteId: SiteId;
  readonly siteLabel: string;
  readonly signedIn: boolean;
  readonly dataPolicy?: DataPolicyState;
  readonly settings: PluginSettingsSnapshot;
  readonly onSaved: (next: PluginSettingsSnapshot) => void;
  readonly onDataPolicyChanged: (next: DataPolicyState) => void;
  readonly t: TranslateFn;
}) {
  const { siteId, siteLabel, signedIn, dataPolicy, settings, onSaved, onDataPolicyChanged, t } =
    props;

  const base = pickUiDraft(settings);
  const [draft, setDraft] = useState<UiSettingsDraft>(base);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  const [policyBusy, setPolicyBusy] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(pickUiDraft(settings));
  }, [settings]);

  useEffect(() => {
    setPolicyError(null);
  }, [siteId]);

  const dirty =
    draft.contextWindowTier !== base.contextWindowTier ||
    draft.stallGuardEnabled !== base.stallGuardEnabled;

  const updateDraft = (patch: Partial<UiSettingsDraft>) => {
    setSavedNotice(false);
    setError(null);
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  const handleToggleDataPolicy = async (shared: boolean) => {
    setPolicyBusy(true);
    setPolicyError(null);
    const nextMode: DataPolicyMode = shared ? 'shared' : 'private';
    try {
      const res = await fetch(pathForSite(DATA_POLICY_PATH, siteId), {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ mode: nextMode }),
      });
      const body = (await res.json().catch(() => null)) as
        | (DataPolicyResponse & { error?: string; hint?: string })
        | null;
      if (!res.ok || !body?.dataPolicy) {
        throw new Error(body?.hint ?? body?.error ?? `HTTP ${res.status}`);
      }
      onDataPolicyChanged(body.dataPolicy);
    } catch (err) {
      setPolicyError(
        `${t('privacySaveFailed')}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setPolicyBusy(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setSavedNotice(false);
    try {
      const res = await fetch(SETTINGS_PATH, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(draft),
      });
      const body = (await res.json().catch(() => null)) as
        | (SettingsResponse & { error?: string; hint?: string })
        | null;
      if (!res.ok || !body?.settings) {
        throw new Error(body?.hint ?? body?.error ?? `HTTP ${res.status}`);
      }
      setDraft(pickUiDraft(body.settings));
      onSaved(body.settings);
      setSavedNotice(true);
    } catch (err) {
      setError(`${t('settingsSaveFailed')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      {signedIn && dataPolicy ? (
        <Section
          title={t('privacyHeading')}
          actions={<Tag tone="default">{siteLabel}</Tag>}
        >
          {dataPolicy.modifiable ? (
            <SwitchRow
              label={t('privacyDataSharingSwitch')}
              description={t('privacyDataSharingHint')}
              checked={dataPolicy.mode === 'shared'}
              disabled={policyBusy}
              onChange={(checked) => {
                void handleToggleDataPolicy(checked);
              }}
            />
          ) : (
            <KeyValueRow
              label={t('privacyDataSharing')}
              value={
                <Row>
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
          {policyError ? <Notice kind="error">{policyError}</Notice> : null}
        </Section>
      ) : null}

      <Section
        title={t('settingsHeading')}
        description={t('settingsSubtitle')}
        actions={<Tag tone="default">{t('settingsScopeGlobal')}</Tag>}
      >
        <Field label={t('settingsContextTier')} description={t('settingsContextTierHint')}>
          <Row>
            {CONTEXT_TIERS.map((tier) => (
              <Chip
                key={tier.value}
                type="button"
                active={draft.contextWindowTier === tier.value}
                onClick={() => updateDraft({ contextWindowTier: tier.value })}
              >
                {'labelKey' in tier ? t(tier.labelKey) : tier.label}
              </Chip>
            ))}
          </Row>
        </Field>

        <SwitchRow
          label={t('settingsStallGuard')}
          description={t('settingsStallGuardHint')}
          checked={draft.stallGuardEnabled}
          onChange={(checked) => updateDraft({ stallGuardEnabled: checked })}
        />
      </Section>

      {error ? <Notice kind="error">{error}</Notice> : null}
      {savedNotice ? <Notice kind="ok">{t('settingsSaved')}</Notice> : null}

      <DirtyBar
        dirty={dirty}
        saving={saving}
        saveLabel={t('settingsSave')}
        savingLabel={t('settingsSaving')}
        discardLabel={t('discard')}
        resetLabel={t('settingsReset')}
        onSave={() => {
          void handleSave();
        }}
        onDiscard={() => {
          setDraft(base);
          setError(null);
        }}
        onReset={() => {
          setDraft(DEFAULT_UI_DRAFT);
          setError(null);
        }}
      />
    </div>
  );
}
