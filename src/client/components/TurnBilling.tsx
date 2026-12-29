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
import { defaultTranslate, formatNumber, type TranslateFn } from '../i18n.js';

export type TurnBillingBadgeProps = DshTurnTailSlotProps & {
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

function eventTime(event: DshLocationBoundaryEvent | undefined): number | undefined {
  if (!event || !('time' in event)) return undefined;
  return typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : undefined;
}

type TurnRouteInfo =
  | { readonly kind: 'none' }
  | { readonly kind: 'qwenwork'; readonly siteId: SiteId }
  | { readonly kind: 'unknown' };

function routeOf(turn: DshTurnLocation): TurnRouteInfo {
  const routes = readTurnTailData(turn)?.tokenUsage?.routes;
  if (!Array.isArray(routes) || routes.length === 0) return { kind: 'unknown' };
  const siteId = routes
    .map((route) => siteIdOfProvider(route?.provider))
    .find((id) => id !== undefined);
  return siteId === undefined ? { kind: 'none' } : { kind: 'qwenwork', siteId };
}

const leadingOf = (siteId?: SiteId): string => (siteId === 'intl' ? 'QwenWork (.ai)' : 'QwenWork');

function tooltipOf(data: TurnBillingResponse, t: TranslateFn): string {
  const parts: string[] = [];
  if (data.sessionTotalAvailable === false) parts.push(t('billingTurnScope'));
  if (data.accountLabel) {
    parts.push(t('billingTurnAccount', { account: data.accountLabel }));
  }
  if (data.match === 'index') parts.push(t('billingTurnOrdered'));
  else if (data.match === 'none' && !data.unconfirmed) {
    parts.push(
      data.session.rows > 0
        ? t('billingTurnUnknown')
        : (data.error?.message ?? t('billingTurnUnavailable')),
    );
  }
  if (data.mergeMode !== 'turn') parts.push(t('billingTurnWindowHint'));
  if (data.settling) parts.push(t('billingTurnSettling'));
  else if (data.unconfirmed) parts.push(t('billingTurnUnconfirmed'));
  if (data.subtaskCount > 0) parts.push(t('billingTurnSubtasks', { count: data.subtaskCount }));
  if (data.incomplete) parts.push(t('billingTurnIncomplete'));
  if (data.error !== undefined && !(data.match === 'none' && data.session.rows === 0)) {
    parts.push(data.error.message);
  }
  return parts.length > 0 ? parts.join(' · ') : t('billingTurnTitle');
}

export function TurnBillingBadge(props: TurnBillingBadgeProps) {
  const t = props.t ?? defaultTranslate;
  const { sessionId } = props;
  const { turn } = props.turn;
  const startedAt = eventTime(props.turn.start);
  const endedAt = eventTime(props.turn.end);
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

  if (!active || data?.error?.code === 'NOT_BILLED') return null;

  let items: TurnUsageMetric[];
  let tooltip: string;
  let ariaLabel: string | undefined;
  let leadingSiteId: SiteId | undefined = siteId;

  if (data === undefined) {
    items = loading ? [] : [{ id: 'status', value: t('billingTurnUnavailable') }];
    tooltip = t('billingTurnTitle');
  } else {
    const incomplete =
      data.incomplete ||
      data.error?.code === 'LEDGER_UNAVAILABLE' ||
      data.error?.code === 'LEDGER_DENIED';
    const unknown =
      data.match === 'none' || (incomplete && data.transactions === 0 && data.credits === 0);
    const pendingOnly = data.unconfirmed && data.credits === 0;
    const unavailable = unknown && data.session.rows === 0;
    const estimated = data.match !== 'exact' && data.match !== 'span';
    const sessionTotalAvailable = data.sessionTotalAvailable !== false;
    const hint = tooltipOf(data, t);
    leadingSiteId = data.siteId;
    tooltip = hint;
    ariaLabel = `${t('billingTurnTitle')} ${hint}`;
    items = [
      {
        id: 'requests',
        label: `${t('billingTurnRequests')}:`,
        value:
          unknown || data.transactionsAvailable === false
            ? '--'
            : `${formatNumber(data.transactions)}${t('billingTurnRequestUnit')}`,
      },
      {
        id: 'credits',
        label: `${t('credits')}:`,
        value: pendingOnly
          ? t(data.settling ? 'billingTurnPending' : 'billingTurnUnconfirmed')
          : unavailable
            ? t('billingTurnUnavailable')
            : unknown
              ? '--'
              : formatCredits(data.credits),
        approximate: !unknown && estimated,
        ...(data.error !== undefined && !unavailable ? { tone: 'warn' as const } : {}),
      },
    ];
    if (sessionTotalAvailable) {
      items.push({
        id: 'total',
        label: `${t('billingSessionTotal')}:`,
        value: unavailable ? '--' : formatCredits(data.session.credits),
      });
    }
    if ((incomplete && !unavailable) || (data.unconfirmed && data.credits > 0)) {
      items.push({ id: 'partial', value: t('billingTurnIncomplete'), tone: 'warn' });
    }
  }

  return (
    <div style={RIGHT_ALIGN_STYLE}>
      <TurnUsageLine
        leading={leadingOf(leadingSiteId)}
        items={items}
        loading={loading}
        loadingLabel={data === undefined ? t('billingTurnPending') : undefined}
        tooltip={tooltip}
        ariaLabel={ariaLabel}
        onRefresh={() => refresh(true)}
        refreshing={loading}
        refreshLabel={t('refresh')}
      />
    </div>
  );
}
