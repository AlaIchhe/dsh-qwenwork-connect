/**
 * Inline per-turn credit line rendered in DSH's `conversation.chat.turnTail` slot.
 *
 * Uses `dsh-provider-ui`'s `TurnUsageLine` (pure presentation) bridged by `registerTurnTailSlot`.
 */

import {
  type DshLocationBoundaryEvent,
  type DshTurnLocation,
  type DshTurnTailSlotProps,
  readTurnTailData,
  TurnUsageLine,
  type TurnUsageMetric,
} from 'dsh-provider-ui';
import type { TurnBillingResponse } from '../../shared/contracts.js';
import { type SiteId, siteIdOfProvider } from '../../shared/sites.js';
import { useBillingPerTurn, useTurnBilling } from '../billing-store.js';
import { formatNumber, getClientTranslator, type TranslateFn } from '../i18n.js';

export type TurnBoundaryLike = DshLocationBoundaryEvent & { readonly time?: number };

export interface TurnLocationLike {
  readonly turn: number;
  readonly start?: TurnBoundaryLike;
  readonly end?: TurnBoundaryLike;
  readonly data?: { get(key: string): unknown };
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
  const magnitude = Math.abs(value);
  if (magnitude > 0 && magnitude < 0.01) {
    if (magnitude < 0.0001) return value < 0 ? '> -0.0001' : '< 0.0001';
    return value.toFixed(4);
  }
  return value.toFixed(magnitude >= 100 ? 0 : 2);
}

function eventTime(event: TurnBoundaryLike | undefined): number | undefined {
  return typeof event?.time === 'number' && Number.isFinite(event.time) ? event.time : undefined;
}

type TurnRouteInfo =
  | { readonly kind: 'none' }
  | { readonly kind: 'qwenwork'; readonly siteId: SiteId }
  | { readonly kind: 'unknown' };

function routeOf(turn: TurnLocationLike | undefined): TurnRouteInfo {
  const tail = turn ? readTurnTailData(turn as DshTurnLocation) : undefined;
  const routes = tail?.tokenUsage?.routes;
  if (!Array.isArray(routes) || routes.length === 0) return { kind: 'unknown' };
  for (const route of routes) {
    const siteId = siteIdOfProvider(route?.provider);
    if (siteId !== undefined) return { kind: 'qwenwork', siteId };
  }
  return { kind: 'none' };
}

const leadingOf = (siteId?: SiteId): string => (siteId === 'intl' ? 'QwenWork (.ai)' : 'QwenWork');

function tooltipOf(data: TurnBillingResponse, t: TranslateFn): string {
  const parts: string[] = [];
  if (data.accountLabel) {
    parts.push(t('billingTurnAccount', { account: data.accountLabel }));
  }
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
  if (data.incomplete) parts.push(t('billingTurnIncomplete'));
  if (data.error !== undefined && !(data.match === 'none' && data.session.rows === 0)) {
    parts.push(data.error.message);
  }
  return parts.length > 0 ? parts.join(' · ') : t('billingTurnTitle');
}

export function TurnBillingBadge(props: TurnBillingBadgeProps) {
  const t = props.t ?? getClientTranslator();
  const sessionId = props.sessionId ?? '';
  const turn = props.turn?.turn ?? 0;
  const startedAt = eventTime(props.turn?.start);
  const endedAt = eventTime(props.turn?.end);
  const route = routeOf(props.turn);
  const siteId = route.kind === 'qwenwork' ? route.siteId : undefined;
  const perTurn = useBillingPerTurn();
  const active = perTurn === true && sessionId !== '' && turn > 0 && route.kind !== 'none';
  const { data, loading, refresh } = useTurnBilling(
    {
      ...(siteId === undefined ? {} : { siteId }),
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
          leading={leadingOf(siteId)}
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

  if (data.error?.code === 'NOT_BILLED') return null;

  const incomplete =
    data.incomplete ||
    data.error?.code === 'LEDGER_UNAVAILABLE' ||
    data.error?.code === 'LEDGER_DENIED';
  const unknown =
    data.match === 'none' || (incomplete && data.transactions === 0 && data.credits === 0);
  const unavailable = unknown && data.session.rows === 0;
  const estimated = data.match !== 'exact' && data.match !== 'span';
  const hint = tooltipOf(data, t);
  const items: TurnUsageMetric[] = [
    {
      id: 'requests',
      label: `${t('billingTurnRequests')}:`,
      value: unknown ? '--' : `${formatNumber(data.transactions)}${t('billingTurnRequestUnit')}`,
    },
    {
      id: 'credits',
      label: `${t('credits')}:`,
      value: unavailable
        ? t('billingTurnUnavailable')
        : unknown
          ? '--'
          : formatCredits(data.credits),
      approximate: !unknown && estimated,
      ...(data.error !== undefined && !unavailable ? { tone: 'warn' as const } : {}),
    },
    {
      id: 'total',
      label: `${t('billingSessionTotal')}:`,
      value: unavailable ? '--' : formatCredits(data.session.credits),
    },
  ];

  if (incomplete && !unavailable) {
    items.push({ id: 'partial', value: t('billingTurnIncomplete'), tone: 'warn' });
  }

  return (
    <div style={RIGHT_ALIGN_STYLE}>
      <TurnUsageLine
        leading={leadingOf(data.siteId)}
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
