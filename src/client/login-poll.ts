import {
  LOGIN_POLL_INTERVAL_MS,
  LOGIN_STATUS_PATH,
  LOGIN_WAIT_TIMEOUT_MS,
  type LoginStatusResponse,
} from '../shared/contracts.js';
import type { SiteId } from '../shared/sites.js';
import { requestJson } from './request.js';

/** Poll at most once per tick and enforce the deadline even if a request stalls. */
export function pollLogin(siteId: SiteId, finish: (result: LoginStatusResponse | null) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const body = await requestJson<LoginStatusResponse>(LOGIN_STATUS_PATH, { siteId, signal });
      if (!signal.aborted && (body.phase === 'ready' || body.phase === 'failed')) {
        stop();
        finish(body);
      }
    } catch {
      // Transient read failures are retried until the login deadline.
    } finally {
      busy = false;
    }
  }, LOGIN_POLL_INTERVAL_MS);
  const deadline = setTimeout(() => {
    stop();
    finish(null);
  }, LOGIN_WAIT_TIMEOUT_MS);
  function stop() {
    controller.abort();
    clearInterval(timer);
    clearTimeout(deadline);
  }
  return stop;
}
