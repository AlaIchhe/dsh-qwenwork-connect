/**
 * DSH Client plugin entry point (dsh-provider-ui v1.3).
 */

import {
  type DshClientContext,
  type DshPluginNavigationService,
  type DshSettingsSectionIconProps,
  registerComposerQuotaSlot,
  registerProviderSettings,
  registerTurnTailSlot,
} from 'dsh-provider-ui';
import { PLUGIN_PACKAGE_NAME } from '../shared/contracts.js';
import { ComposerCredits } from './components/ComposerCredits.js';
import { PluginCard } from './components/PluginCard.js';
import { TurnBillingBadge } from './components/TurnBilling.js';
import { buildUiMessages, en, setClientTranslator, type TranslateFn, zh } from './i18n.js';

interface ClientContext extends DshClientContext {
  readonly effect?: (callback: () => (() => void) | undefined) => () => void;
  readonly get?: (name: string) => unknown;
  readonly locale: {
    register(namespace: string, bundles: Record<string, Record<string, string>>): () => void;
    bind(namespace: string): TranslateFn;
  };
}

function QwenWorkSectionIcon({ size, active }: DshSettingsSectionIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      fill="none"
      aria-hidden="true"
      stroke="currentColor"
      strokeWidth={active ? '5.6' : '5.0'}
      strokeLinecap="round"
    >
      <path d="M26.5 16C26.5 10.4 22.8 7 16.8 7S7 10.8 7 16.8S10.4 26.5 16 26.5" />
      <path d="M17 17L28 28" />
    </svg>
  );
}

export const name = PLUGIN_PACKAGE_NAME;
export const inject = ['slots', 'locale'] as const;

export function apply(ctx: ClientContext): void {
  try {
    const namespace = 'settings.qwenwork';
    ctx.effect?.(() => ctx.locale.register(namespace, { zh, en }));
    const t = ctx.locale.bind(namespace);
    ctx.effect?.(() => {
      setClientTranslator(t);
      return () => setClientTranslator(null);
    });

    const disposeSettings = registerProviderSettings(
      ctx,
      {
        id: 'qwenwork',
        order: 44,
        label: () => t('title'),
        icon: QwenWorkSectionIcon,
        bundleKey: PLUGIN_PACKAGE_NAME,
        messages: () => buildUiMessages(t),
      },
      PluginCard,
    );

    const disposeComposer = registerComposerQuotaSlot(
      ctx,
      {
        id: 'dsh-qwenwork-connect-composer-credits',
        order: 1004,
        messages: () => buildUiMessages(t),
        inject: () => {
          const nav = ctx.get?.('pluginNavigation') as DshPluginNavigationService | undefined;
          return typeof nav?.openBundle === 'function'
            ? { onOpenSettings: () => nav.openBundle(PLUGIN_PACKAGE_NAME) }
            : {};
        },
      },
      ComposerCredits,
    );

    const disposeTurnTail = registerTurnTailSlot(
      ctx,
      {
        id: 'dsh-qwenwork-connect-turn-credits',
        order: 40,
        label: () => t('billingTurnTitle'),
        messages: () => buildUiMessages(t),
      },
      TurnBillingBadge,
    );

    ctx.effect?.(() => () => {
      disposeTurnTail();
      disposeComposer();
      disposeSettings();
    });
  } catch (error) {
    console.error('[dsh-qwenwork-connect] client plugin failed to load:', error);
  }
}
