import { useEffect, useState } from 'react';
import {
  Chip,
  DirtyBar,
  Field,
  Grid,
  Notice,
  Row,
  Section,
  SwitchRow,
  TextInput,
} from 'dsh-provider-ui';
import {
  SETTINGS_PATH,
  type PluginSettingsSnapshot,
  type SettingsResponse,
} from '../../shared/contracts.js';
import type { TranslateFn } from '../i18n.js';

const DEFAULT_SNAPSHOT: PluginSettingsSnapshot = {
  maxOutputTokens: 131_072,
  stallGuardEnabled: true,
  stallGuardMaxContinues: 2,
  headerTimeoutSec: 180,
  firstContentTimeoutSec: 90,
  idleTimeoutSec: 300,
  imageMaxTotalMiB: 6,
  imageMaxPerImageMiB: 1,
  imageMaxCount: 32,
  imageMaxPixels: 4_194_304,
  debugTraceEnabled: false,
};

export function SettingsSection(props: {
  readonly settings: PluginSettingsSnapshot;
  readonly onSaved: (next: PluginSettingsSnapshot) => void;
  readonly t: TranslateFn;
}) {
  const { settings, onSaved, t } = props;
  const [draft, setDraft] = useState<PluginSettingsSnapshot>(settings);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  const dirty = JSON.stringify(draft) !== JSON.stringify(settings);

  const patchNum = (key: keyof PluginSettingsSnapshot, raw: string) => {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return;
    setSavedNotice(false);
    setError(null);
    setDraft((prev) => ({ ...prev, [key]: Math.round(parsed) }));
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
      setDraft(body.settings);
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
      <Section title={t('settingsHeading')} description={t('settingsSubtitle')}>
        <Field label={t('settingsMaxOutputTokens')} description={t('settingsMaxOutputHint')}>
          <div style={{ display: 'grid', gap: 6 }}>
            <TextInput
              type="number"
              min={0}
              max={393216}
              value={String(draft.maxOutputTokens)}
              onChange={(e) => patchNum('maxOutputTokens', e.target.value)}
            />
            <Row>
              {[
                { label: t('settingsPresetAuto'), value: 0 },
                { label: t('settingsPreset64k'), value: 65_536 },
                { label: t('settingsPreset128k'), value: 131_072 },
                { label: t('settingsPreset256k'), value: 262_144 },
              ].map((preset) => (
                <Chip
                  key={preset.value}
                  type="button"
                  active={draft.maxOutputTokens === preset.value}
                  onClick={() => {
                    setSavedNotice(false);
                    setError(null);
                    setDraft((prev) => ({ ...prev, maxOutputTokens: preset.value }));
                  }}
                >
                  {preset.label}
                </Chip>
              ))}
            </Row>
          </div>
        </Field>

        <SwitchRow
          label={t('settingsStallGuard')}
          description={t('settingsStallGuardHint')}
          checked={draft.stallGuardEnabled}
          onChange={(checked) => {
            setSavedNotice(false);
            setDraft((prev) => ({ ...prev, stallGuardEnabled: checked }));
          }}
        />
        {draft.stallGuardEnabled ? (
          <Field label={t('settingsStallMaxContinues')}>
            <TextInput
              type="number"
              min={0}
              max={10}
              value={String(draft.stallGuardMaxContinues)}
              onChange={(e) => patchNum('stallGuardMaxContinues', e.target.value)}
            />
          </Field>
        ) : null}
      </Section>

      <Section title={t('settingsTimeoutsHeading')}>
        <Grid>
          <Field label={t('settingsHeaderTimeout')}>
            <TextInput
              type="number"
              min={5}
              max={3600}
              value={String(draft.headerTimeoutSec)}
              onChange={(e) => patchNum('headerTimeoutSec', e.target.value)}
            />
          </Field>
          <Field label={t('settingsFirstContentTimeout')}>
            <TextInput
              type="number"
              min={5}
              max={3600}
              value={String(draft.firstContentTimeoutSec)}
              onChange={(e) => patchNum('firstContentTimeoutSec', e.target.value)}
            />
          </Field>
          <Field label={t('settingsIdleTimeout')}>
            <TextInput
              type="number"
              min={5}
              max={3600}
              value={String(draft.idleTimeoutSec)}
              onChange={(e) => patchNum('idleTimeoutSec', e.target.value)}
            />
          </Field>
        </Grid>
      </Section>

      <Section title={t('settingsImagesHeading')}>
        <Grid>
          <Field label={t('settingsImagePerMiB')}>
            <TextInput
              type="number"
              min={1}
              max={16}
              value={String(draft.imageMaxPerImageMiB)}
              onChange={(e) => patchNum('imageMaxPerImageMiB', e.target.value)}
            />
          </Field>
          <Field label={t('settingsImageTotalMiB')}>
            <TextInput
              type="number"
              min={1}
              max={64}
              value={String(draft.imageMaxTotalMiB)}
              onChange={(e) => patchNum('imageMaxTotalMiB', e.target.value)}
            />
          </Field>
          <Field label={t('settingsImageMaxCount')}>
            <TextInput
              type="number"
              min={1}
              max={64}
              value={String(draft.imageMaxCount)}
              onChange={(e) => patchNum('imageMaxCount', e.target.value)}
            />
          </Field>
          <Field label={t('settingsImagePixels')}>
            <TextInput
              type="number"
              min={262144}
              max={16777216}
              value={String(draft.imageMaxPixels)}
              onChange={(e) => patchNum('imageMaxPixels', e.target.value)}
            />
          </Field>
        </Grid>
      </Section>

      <Section>
        <SwitchRow
          label={t('settingsDebugTrace')}
          description={t('settingsDebugTraceHint')}
          checked={draft.debugTraceEnabled}
          onChange={(checked) => {
            setSavedNotice(false);
            setDraft((prev) => ({ ...prev, debugTraceEnabled: checked }));
          }}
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
        onSave={() => { void handleSave(); }}
        onDiscard={() => {
          setDraft(settings);
          setError(null);
        }}
        onReset={() => {
          setDraft(DEFAULT_SNAPSHOT);
          setError(null);
        }}
      />
    </div>
  );
}
