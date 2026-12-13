/**
 * DSH Client plugin entry point (v2.0.0).
 */

import {
  registerComposerQuotaSlot,
  registerProviderSettings,
  type SettingsSectionIconProps,
  type SlotsServiceLike,
} from 'dsh-provider-ui';
import {
  PLUGIN_PACKAGE_NAME,
  type SiteStatusResponse,
} from '../shared/contracts.js';
import type { SiteId } from '../shared/sites.js';
import { ComposerCredits } from './components/ComposerCredits.js';
import { PluginCard } from './components/PluginCard.js';
import { en, zh, type TranslateFn } from './i18n.js';

interface ClientContext {
  effect(fn: () => (() => void) | void, label?: string): () => void;
  locale: {
    register(namespace: string, bundles: Record<string, Record<string, string>>): () => void;
    bind(namespace: string): TranslateFn;
  };
  slots: SlotsServiceLike;
}

function QwenWorkSectionIcon({ size }: SettingsSectionIconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden="true">
      <circle cx="17.5" cy="17.5" r="8" stroke="currentColor" strokeWidth="4.2" />
      <path d="M22.2 22.2L27.8 27.8" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" />
      <circle cx="26.5" cy="9.5" r="2.2" fill="currentColor" />
    </svg>
  );
}

export const name = PLUGIN_PACKAGE_NAME;
export const inject = ['slots', 'locale'] as const;

export function apply(ctx: ClientContext): void {
  try {
    const namespace = 'settings.qwenwork';
    ctx.effect(
      () => ctx.locale.register(namespace, { zh, en }),
      'dsh-qwenwork-connect: settings copy',
    );
    const t = ctx.locale.bind(namespace);

    const SettingsPanel = (slotProps?: {
      initialState?: SiteStatusResponse | null;
      initialSite?: SiteId;
    }) => (
      <PluginCard
        t={t}
        {...(slotProps?.initialState !== undefined ? { initialState: slotProps.initialState } : {})}
        {...(slotProps?.initialSite !== undefined ? { initialSite: slotProps.initialSite } : {})}
      />
    );

    registerProviderSettings(
      ctx,
      {
        id: 'qwenwork',
        order: 44,
        label: () => t('title'),
        locale: namespace,
        icon: QwenWorkSectionIcon,
        inject: () => ({ t }),
      },
      SettingsPanel,
    );

    registerComposerQuotaSlot(
      ctx,
      {
        id: 'dsh-qwenwork-connect-composer-credits',
        order: 1004,
        locale: namespace,
        inject: () => ({ t }),
      },
      ComposerCredits,
    );
  } catch (error) {
    console.error('[dsh-qwenwork-connect] client plugin failed to load:', error);
  }
}
