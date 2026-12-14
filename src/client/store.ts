import { useCallback, useSyncExternalStore } from 'react';
import type { SiteStatusResponse } from '../shared/contracts.js';
import type { SiteId } from '../shared/sites.js';
import { createStatusStore } from './status-store.js';

const store = createStatusStore();
export const fetchSiteStatus = store.refresh;
export const patchSiteStatus = store.patch;

export function useSiteStatus(
  siteId: SiteId,
  active: boolean,
  opts: {
    initialState?: SiteStatusResponse | null;
    silentError?: boolean;
    errorPrefix?: string;
  } = {},
): SiteStatusResponse | null {
  const { initialState, silentError, errorPrefix } = opts;
  const subscribe = useCallback(
    (listener: () => void) =>
      active ? store.subscribe(siteId, listener, { silentError, errorPrefix }) : () => {},
    [siteId, active, silentError, errorPrefix],
  );
  const snapshot = () => (active ? store.snapshot(siteId, initialState) : null);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
