/**
 * DSH Client plugin entry point (dsh-provider-ui v1.1).
 */

import {
  type DshClientContext,
  type DshSettingsSectionIconProps,
  registerComposerQuotaSlot,
  registerProviderSettings,
} from 'dsh-provider-ui';
import type React from 'react';
import { PLUGIN_PACKAGE_NAME } from '../shared/contracts.js';
import { ComposerCredits } from './components/ComposerCredits.js';
import { PluginCard } from './components/PluginCard.js';
import { TurnBillingSlot, type TurnTailProps } from './components/TurnBilling.js';
import { buildUiMessages, en, setClientTranslator, type TranslateFn, zh } from './i18n.js';

interface ClientContext extends DshClientContext {
  readonly effect?: (callback: () => (() => void) | undefined) => () => void;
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

/**
 * The published adapter types only name the settings/composer slots, while the Web GUI
 * runtime accepts any declared slot name. Register `conversation.chat.turnTail` through a
 * local view of the same service, following the adapter's inject→register lifetime.
 */
interface RawSlotOptions {
  readonly name: string;
  readonly id: string;
  readonly order?: number;
  readonly label?: string | (() => string);
  /**
   * Session-scoped slots hand the binding key (the session id) to this function, and whatever it
   * returns is merged into the component's props. The standard kit does not carry `sessionId`, so
   * a session-scoped entry has to map it itself — that is what `dsh-mnemon` does for the same slot.
   */
  readonly inject?: (binding: unknown) => Record<string, unknown>;
}
interface RawSlots {
  inject(name: string, callback: () => () => void): () => void;
  register(options: RawSlotOptions, component: React.ComponentType<never>): () => void;
}
type RawClientContext = {
  inject(
    deps: string[],
    callback: (scope: { slots: RawSlots }) => () => void,
  ): { dispose: () => void };
};

const TURN_TAIL_SLOT = 'conversation.chat.turnTail';

function registerTurnTailSlot(
  ctx: ClientContext,
  id: string,
  order: number,
  label: () => string,
  Component: React.ComponentType<TurnTailProps>,
): () => void {
  const raw = ctx as unknown as RawClientContext;
  const fiber = raw.inject(['slots'], ({ slots }) => {
    const release = slots.inject(TURN_TAIL_SLOT, () =>
      slots.register(
        {
          name: TURN_TAIL_SLOT,
          id,
          order,
          label,
          // The renderer calls this with the session binding key; without it the badge has no
          // session to ask about and can only report "not readable".
          inject: (binding) =>
            typeof binding === 'string' && binding !== '' ? { sessionId: binding } : {},
        },
        Component as React.ComponentType<never>,
      ),
    );
    return () => release();
  });
  return () => fiber.dispose();
}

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
      },
      ComposerCredits,
    );

    const disposeTurnTail = registerTurnTailSlot(
      ctx,
      'dsh-qwenwork-connect-turn-credits',
      40,
      () => t('billingTurnTitle'),
      TurnBillingSlot,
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
