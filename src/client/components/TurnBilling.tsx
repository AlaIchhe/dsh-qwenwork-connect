/**
 * Inline per-turn credit line rendered in DSH's `conversation.chat.turnTail` slot.
 *
 * Uses `dsh-provider-ui`'s `TurnUsageLine` (pure presentation) bridged by `registerTurnTailSlot`.
 */

import {
  type DshLocationBoundaryEvent,
  type DshTurnTailSlotProps,
  TurnUsageLine,
  type TurnUsageMetric,
} from 'dsh-provider-ui';
import type { TurnBillingResponse } from '../../shared/contracts.js';
import { useBillingPerTurn, useTurnBilling } from '../billing-store.js';
import { formatNumber, getClientTranslator, type TranslateFn } from '../i18n.js';

export type TurnBoundaryLike = DshLocationBoundaryEvent & { readonly time?: number };

export interface TurnLocationLike {
  readonly turn: number;
  readonly start?: TurnBoundaryLike;
  readonly end?: TurnBoundaryLike;
}

export type TurnBillingBadgeProps = Omit<Partial<DshTurnTailSlotProps>, 'turn'> & {
  readonly turn?: TurnLocationLike;
  readonly t?: TranslateFn;
};

const RIGHT_ALIGN_STYLE = {
  display: 'flex',
  justifyContent: 'flex-end',
  width: '100%',
} as const;

function formatCredits(value: number): string {
  const rounded = Math.abs(value) < 0.005 ? 0 : value;
  return rounded.toFixed(Math.abs(rounded) >= 100 ? 0 : 2);
}

function eventTime(event: TurnBoundaryLike | undefined): number | undefined {
  return typeof event?.time === 'number' && Number.isFinite(event.time) ? event.time : undefined;
}

function tooltipOf(data: TurnBillingResponse, t: TranslateFn): string {
  const parts: string[] = [];
  if (data.match === 'index') parts.push(t('billingTurnOrdered'));
  else if (data.match === 'none') {
    parts.push(
      data.session.rows > 0
        ? t('billingTurnUnknown')
        : (data.error?.message ?? t('billingTurnUnavailable')),
    );
  }
  if (data.mergeMode !== 'turn') parts.push(t('billingTurnWindowHint'));
  if (data.settling) parts.push(t('billingTurnSettling'));
  if (data.subtaskCount > 0) parts.push(t('billingTurnSubtasks', { count: data.subtaskCount }));
  return parts.length > 0 ? parts.join(' · ') : t('billingTurnTitle');
}

export function TurnBillingBadge(props: TurnBillingBadgeProps) {
  const t = props.t ?? getClientTranslator();
  const sessionId = props.sessionId ?? '';
  const turn = props.turn?.turn ?? 0;
  const startedAt = eventTime(props.turn?.start);
  const endedAt = eventTime(props.turn?.end);
  const perTurn = useBillingPerTurn();
  const active = perTurn === true && sessionId !== '' && turn > 0;
  const { data, loading, refresh } = useTurnBilling(
    {
      sessionId,
      turn,
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(endedAt !== undefined ? { endedAt } : {}),
    },
    active,
  );

  if (!active) return null;

  if (data === undefined) {
    return (
      <div style={RIGHT_ALIGN_STYLE}>
        <TurnUsageLine
          items={loading ? [] : [{ id: 'status', value: t('billingTurnUnavailable') }]}
          loading={loading}
          loadingLabel={t('billingTurnPending')}
          tooltip={t('billingTurnTitle')}
          onRefresh={() => refresh(true)}
          refreshing={loading}
          refreshLabel={t('refresh')}
        />
      </div>
    );
  }

  const unavailable = data.match === 'none' && data.session.rows === 0;
  const unattributed = data.match === 'none' && data.session.rows > 0;
  const estimated = data.match !== 'span';
  const hint = tooltipOf(data, t);
  const items: TurnUsageMetric[] = [
    {
      id: 'requests',
      label: `${t('billingTurnRequests')}:`,
      value: unattributed
        ? '--'
        : `${formatNumber(data.transactions)}${t('billingTurnRequestUnit')}`,
    },
    {
      id: 'credits',
      label: `${t('credits')}:`,
      value: unavailable
        ? t('billingTurnUnavailable')
        : unattributed
          ? '--'
          : formatCredits(data.credits),
      approximate: !unavailable && !unattributed && estimated,
    },
    {
      id: 'total',
      label: `${t('billingSessionTotal')}:`,
      value: unavailable ? '--' : formatCredits(data.session.credits),
    },
  ];

  return (
    <div style={RIGHT_ALIGN_STYLE}>
      <TurnUsageLine
        items={items}
        loading={loading}
        tooltip={hint}
        ariaLabel={`${t('billingTurnTitle')} ${hint}`}
        onRefresh={() => refresh(true)}
        refreshing={loading}
        refreshLabel={t('refresh')}
      />
    </div>
  );
}
