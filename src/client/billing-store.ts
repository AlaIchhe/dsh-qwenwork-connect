/**
 * Browser-side cache + settle policy for per-turn credit reads.
 *
 * The vendor ledger keeps appending transactions after a turn ends, so a finished turn is
 * re-read a few times and then left alone. Reads are keyed per session+turn and shared
 * between mounts; an in-flight read is never duplicated by a second subscriber.
 */

import { useEffect, useRef, useState } from 'react';
import {
  BILLING_CACHE_TTL_MS,
  BILLING_SETTLE_INTERVAL_MS,
  BILLING_SETTLE_WINDOW_MS,
  BILLING_TURN_PATH,
  SETTINGS_PATH,
  type TurnBillingResponse,
} from '../shared/contracts.js';
import type { SiteId } from '../shared/sites.js';
import { requestJson } from './request.js';

const MAX_SETTLE_TRIES = 4;
const FLAGS_TTL_MS = 30_000;

/** One ticker for every mounted badge: the flags do not change per turn. */
const flagWatchers = new Set<(value: boolean) => void>();
let flagTicker: ReturnType<typeof setInterval> | undefined;

function watchBillingFlags(watch: (value: boolean) => void): () => void {
  flagWatchers.add(watch);
  if (flagTicker === undefined) {
    flagTicker = setInterval(() => {
      void readBillingFlags(true).then((value) => {
        for (const watcher of flagWatchers) watcher(value);
      });
    }, FLAGS_TTL_MS);
  }
  return () => {
    flagWatchers.delete(watch);
    if (flagWatchers.size === 0 && flagTicker !== undefined) {
      clearInterval(flagTicker);
      flagTicker = undefined;
    }
  };
}

interface FlagsCache {
  perTurn: boolean;
  at: number;
}

let flags: FlagsCache | undefined;

/** Plugin-level switch (`billing.perTurn`), read once per half-minute from the host. */
export function readBillingFlags(force = false): Promise<boolean> {
  if (!force && flags !== undefined && Date.now() - flags.at < FLAGS_TTL_MS) {
    return Promise.resolve(flags.perTurn);
  }
  return requestJson<{ settings?: { billingPerTurn?: boolean } }>(SETTINGS_PATH)
    .then((body) => {
      const perTurn = body.settings?.billingPerTurn !== false;
      flags = { perTurn, at: Date.now() };
      return perTurn;
    })
    .catch(() => flags?.perTurn ?? true);
}

export function useBillingPerTurn(): boolean {
  const [enabled, setEnabled] = useState(flags?.perTurn ?? true);
  useEffect(() => {
    let cancelled = false;
    void readBillingFlags().then((value) => {
      if (!cancelled) setEnabled(value);
    });
    const stop = watchBillingFlags((value) => {
      if (!cancelled) setEnabled(value);
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, []);
  return enabled;
}

interface CacheEntry {
  data: TurnBillingResponse;
  at: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<TurnBillingResponse>>();

/** Highest turn seen per session; only that row keeps auto-re-reading. */
const frontierTurn = new Map<string, number>();

function isFrontierTurn(sessionId: string, turn: number): boolean {
  const seen = frontierTurn.get(sessionId) ?? 0;
  if (turn > seen) {
    frontierTurn.set(sessionId, turn);
    return true;
  }
  return turn === seen;
}

export interface TurnBillingKey {
  readonly siteId?: SiteId;
  readonly sessionId: string;
  readonly turn: number;
  /** Turn window as the Chat location reports it (epoch ms); sharpens host-side attribution. */
  readonly startedAt?: number;
  readonly endedAt?: number;
}

function keyOf(params: TurnBillingKey): string {
  const { siteId, sessionId, turn, startedAt, endedAt } = params;
  return `${siteId ?? 'auto'}|${sessionId}|${turn}|${startedAt ?? '-'}|${endedAt ?? '-'}`;
}

function urlOf(params: TurnBillingKey, force: boolean): string {
  const query = new URLSearchParams({ sessionId: params.sessionId, turn: String(params.turn) });
  if (params.siteId !== undefined) query.set('site', params.siteId);
  if (params.startedAt !== undefined) query.set('startedAt', String(params.startedAt));
  if (params.endedAt !== undefined) query.set('endedAt', String(params.endedAt));
  if (force) query.set('force', '1');
  return `${BILLING_TURN_PATH}?${query}`;
}

/** Cached read of one turn's credits. Errors come back inside the payload, never as throws. */
export function readTurnBilling(
  params: TurnBillingKey,
  force = false,
): Promise<TurnBillingResponse> {
  const key = keyOf(params);
  const entry = cache.get(key);
  if (!force && entry && Date.now() - entry.at < BILLING_CACHE_TTL_MS) {
    return Promise.resolve(entry.data);
  }
  const pending = inflight.get(key);
  if (pending) return pending;
  const task = requestJson<TurnBillingResponse>(urlOf(params, force))
    .then((data) => {
      cache.set(key, { data, at: Date.now() });
      return data;
    })
    .catch((error: unknown) => {
      const data: TurnBillingResponse = {
        ok: true,
        siteId: params.siteId ?? 'cn',
        sessionId: params.sessionId,
        turn: params.turn,
        mergeMode: entry?.data.mergeMode ?? 'turn',
        match: 'none',
        credits: 0,
        transactions: 0,
        rows: [],
        turns: [],
        subtaskCount: 0,
        settling: entry !== undefined && Date.now() - entry.at < BILLING_SETTLE_WINDOW_MS,
        session: entry?.data.session ?? { credits: 0, rows: 0 },
        fetchedAt: Date.now(),
        error: {
          code: 'FETCH_FAILED',
          message: error instanceof Error ? error.message : String(error),
          retryable: true,
        },
      };
      // Keep showing the last known number instead of blanking the row out.
      if (entry !== undefined)
        cache.set(key, { data: { ...data, ...entry.data, error: data.error }, at: Date.now() });
      else cache.set(key, { data, at: Date.now() });
      return cache.get(key)?.data ?? data;
    })
    .finally(() => {
      if (inflight.get(key) === task) inflight.delete(key);
    });
  inflight.set(key, task);
  return task;
}

export function cachedTurnBilling(params: TurnBillingKey): TurnBillingResponse | undefined {
  return cache.get(keyOf(params))?.data;
}

export interface TurnBillingState {
  readonly data?: TurnBillingResponse;
  readonly loading: boolean;
  readonly refresh: (force?: boolean) => void;
}

/**
 * Subscribe to one turn's credits. Re-reads while the ledger may still settle
 * (`settling`) or while the last attempt failed, bounded by tries and a time window.
 */
export function useTurnBilling(params: TurnBillingKey, enabled: boolean): TurnBillingState {
  const { siteId, sessionId, turn, startedAt, endedAt } = params;
  const key = keyOf(params);
  const [data, setData] = useState<TurnBillingResponse | undefined>(() =>
    enabled ? cachedTurnBilling(params) : undefined,
  );
  const [loading, setLoading] = useState(enabled && cachedTurnBilling(params) === undefined);
  const generation = useRef(key);
  generation.current = key;

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attemptAt = Date.now();
    // Older rows are settled already; let only the newest turn keep re-reading.
    const frontier = isFrontierTurn(sessionId, turn);
    // `params` is a fresh object every render; the primitive fields are the real inputs.
    const target: TurnBillingKey = { siteId, sessionId, turn, startedAt, endedAt };

    const load = async (force: boolean): Promise<void> => {
      const result = await readTurnBilling(target, force);
      if (cancelled || generation.current !== key) return;
      setData(result);
      setLoading(false);
      const retryable = result.error !== undefined;
      const worthRetrying = result.settling || retryable;
      if (!frontier || !worthRetrying || tries >= MAX_SETTLE_TRIES) return;
      if (Date.now() - attemptAt > BILLING_SETTLE_WINDOW_MS) return;
      tries += 1;
      timer = setTimeout(() => void load(false), BILLING_SETTLE_INTERVAL_MS);
    };

    setLoading(cachedTurnBilling(target) === undefined);
    void load(false);
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [enabled, key, siteId, sessionId, turn, startedAt, endedAt]);

  const refresh = (force = true) => {
    if (!enabled) return;
    setLoading(true);
    void readTurnBilling({ siteId, sessionId, turn, startedAt, endedAt }, force).then((result) => {
      if (generation.current !== key) return;
      setData(result);
      setLoading(false);
    });
  };

  return { data, loading, refresh };
}
