/**
 * Per-turn credit line rendered under each finished turn (`conversation.chat.turnTail`).
 *
 * Inline, right-aligned, never collapsed into a panel: billed requests, the turn's net credits and
 * the session cumulative, plus a manual refresh. Numbers come from the vendor ledger attributed
 * host-side by wall-clock span; delegated subagent rows are folded in. Confidence is still shown,
 * just in the tooltip instead of a detail panel: `≈` marks an estimate (no live span).
 */

import { Button, Row, UiProvider, UiRoot, type UiThemeMode } from 'dsh-provider-ui';
import type { TurnBillingResponse } from '../../shared/contracts.js';
import { useBillingPerTurn, useTurnBilling } from '../billing-store.js';
import { buildUiMessages, formatNumber, getClientTranslator, type TranslateFn } from '../i18n.js';

/** The parts of a `turn/start` / `turn/end` Session event this line reads. */
interface TurnEventLike {
  readonly time?: number;
}

/**
 * `TurnLocation` as published by `dsh-client-ui-conversation`. The turnTail slot passes the
 * whole location object (`TurnTailOwnerProps.turn`), not a number: `turn` is the 1-based index,
 * `status` closes when the turn ends, and `start`/`end` carry the authoritative wall-clock times.
 */
interface TurnLocationLike {
  readonly turn?: number;
  readonly status?: 'open' | 'closed' | 'unknown';
  readonly start?: TurnEventLike;
  readonly end?: TurnEventLike;
}

/** Slot props as delivered by DSH; every accessor is optional so a prop change cannot crash. */
export interface TurnTailProps {
  /** Session-scoped standard kit (`SessionStandardProps.sessionId`). */
  readonly sessionId?: string;
  readonly turn?: TurnLocationLike | number;
  /** Closing sequence of the turn, from the slot owner props. */
  readonly seq?: number;
  readonly openFile?: (path: string) => void;
  readonly turnPhase?: string;
  readonly t?: TranslateFn;
  readonly useDocumentPortal?: () => Parameters<typeof UiProvider>[0]['portal'];
  readonly useDocumentViewport?: () => Parameters<typeof UiProvider>[0]['viewport'];
  readonly useTheme?: (
    selector: (snapshot: { active: { colorScheme: string } }) => string,
  ) => string;
  readonly useMobile?: () => boolean;
}

const LINE_STYLE = {
  alignItems: 'center',
  fontSize: 12,
  justifyContent: 'flex-end',
  opacity: 0.85,
  width: '100%',
} as const;

const MUTED_STYLE = { opacity: 0.7 } as const;

function formatCredits(value: number): string {
  const rounded = Math.abs(value) < 0.005 ? 0 : value;
  return rounded.toFixed(Math.abs(rounded) >= 100 ? 0 : 2);
}

/** Turn index from either the published location object or a bare number. */
function turnIndex(turn: TurnTailProps['turn']): number {
  if (typeof turn === 'number') return Number.isFinite(turn) ? turn : 0;
  const value = turn?.turn;
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function locationOf(turn: TurnTailProps['turn']): TurnLocationLike | undefined {
  return typeof turn === 'object' && turn !== null ? turn : undefined;
}

/** Everything that qualifies the numbers, kept in the tooltip since there is no detail panel. */
function lineHint(data: TurnBillingResponse, t: TranslateFn): string {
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

export function TurnBillingBadge(props: TurnTailProps) {
  const t = props.t ?? getClientTranslator();
  const sessionId = props.sessionId ?? '';
  const location = locationOf(props.turn);
  const turn = turnIndex(props.turn);
  const startedAt = location?.start?.time;
  const endedAt = location?.end?.time;
  // Only a turn the Chat location still reports as open is mid-flight; `unknown` (evidence not
  // loaded) still gets a read, because the window below decides what the number means.
  const streaming = location?.status === 'open' || props.turnPhase === 'streaming';
  const perTurn = useBillingPerTurn();
  const { data, loading, refresh } = useTurnBilling(
    {
      sessionId,
      turn,
      ...(typeof startedAt === 'number' && Number.isFinite(startedAt) ? { startedAt } : {}),
      ...(typeof endedAt === 'number' && Number.isFinite(endedAt) ? { endedAt } : {}),
    },
    perTurn && sessionId !== '' && turn > 0 && !streaming,
  );

  if (!perTurn || sessionId === '' || turn <= 0 || streaming) return null;

  if (data === undefined) {
    return (
      <Row gap="8px" wrap style={LINE_STYLE} title={t('billingTurnTitle')}>
        <span style={MUTED_STYLE}>
          {loading ? t('billingTurnPending') : t('billingTurnUnavailable')}
        </span>
        <Button variant="subtle" size="sm" onClick={() => refresh(true)}>
          {loading ? t('refreshing') : t('refresh')}
        </Button>
      </Row>
    );
  }

  const unavailable = data.match === 'none' && data.session.rows === 0;
  // The session has billed rows but none lands on this turn: show `--`, never a `0` that
  // reads like "this turn was free".
  const unattributed = data.match === 'none' && data.session.rows > 0;
  const estimated = data.match !== 'span';
  const hint = lineHint(data, t);

  return (
    <Row
      gap="10px"
      wrap
      style={LINE_STYLE}
      title={hint}
      aria-label={`${t('billingTurnTitle')} ${hint}`}
    >
      <span>
        <span style={MUTED_STYLE}>{t('billingTurnRequests')}: </span>
        {unattributed ? '--' : formatNumber(data.transactions)}
        {t('billingTurnRequestUnit')}
      </span>
      <span>
        <span style={MUTED_STYLE}>{t('credits')}: </span>
        {unavailable
          ? t('billingTurnUnavailable')
          : unattributed
            ? '--'
            : `${estimated ? '≈ ' : ''}${formatCredits(data.credits)}`}
      </span>
      <span>
        <span style={MUTED_STYLE}>{t('billingSessionTotal')}: </span>
        {unavailable ? '--' : formatCredits(data.session.credits)}
      </span>
      <Button variant="subtle" size="sm" onClick={() => refresh(true)} disabled={loading}>
        {loading ? t('refreshing') : t('refresh')}
      </Button>
    </Row>
  );
}

/** Styled bridge for the raw slot registration (mirrors the dsh-provider-ui slot adapter). */
export function TurnBillingSlot(props: TurnTailProps) {
  const portal = props.useDocumentPortal?.();
  const viewport = props.useDocumentViewport?.();
  const scheme = props.useTheme?.((snapshot) => snapshot.active.colorScheme);
  const theme: UiThemeMode | undefined =
    scheme === 'dark' || scheme === 'light' ? scheme : undefined;
  const isMobile = props.useMobile?.() ?? false;
  return (
    <UiRoot contents theme={theme}>
      <UiProvider
        portal={portal}
        viewport={viewport}
        theme={theme}
        isMobile={isMobile}
        embedded={false}
        messages={buildUiMessages(getClientTranslator())}
      >
        <TurnBillingBadge {...props} />
      </UiProvider>
    </UiRoot>
  );
}
