/** Opt-in, single GET against a known historical CN turn. No vault access or model calls. */
import {
  billingSessionPath,
  buildGatewayClientHeaders,
  isRecord,
  QwenError,
  requestJson,
  siteOf,
} from 'dsh-qwenwork-connect/core';

const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export async function checkTurnCredit(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch) {
  const {
    QWENWORK_BILLING_SESSION: session,
    QWENWORK_BILLING_TURN: turn,
    QWENWORK_BILLING_TOKEN: token,
    QWENWORK_BILLING_MODE: mode = 'standard',
  } = env;
  if (
    !session ||
    !UUID.test(session) ||
    !turn ||
    !UUID.test(turn) ||
    !token?.trim() ||
    !['standard', 'general'].includes(mode)
  ) {
    return { state: 'invalid-input' };
  }
  const site = siteOf('cn');
  const headers = buildGatewayClientHeaders(site, { token, appModeId: mode });
  delete headers['User-Agent'];
  try {
    const { data: body, response } = await requestJson({
      label: 'turn-credit',
      operation: '读取历史轮次详情',
      url: `${site.billing}${billingSessionPath(session)}/turns/${turn}/details`,
      init: { method: 'GET', headers, redirect: 'error' },
      fetchImpl,
      timeoutMs: 5000,
    });
    const status = response.status;
    if (!isRecord(body) || body.code !== 'ok' || !isRecord(body.data))
      return { mode, status, state: 'invalid-response' };
    const data = body.data;
    if (data.session_id !== session || data.turn_id !== turn)
      return { mode, status, state: 'identity-mismatch' };
    const value = data.transaction_amount;
    if (
      (typeof value !== 'string' && typeof value !== 'number') ||
      String(value).length > 64 ||
      !/^-?\d+(?:\.\d+)?$/.test(String(value))
    )
      return { mode, status, state: 'invalid-amount' };
    const ready = String(value).startsWith('-') && /[1-9]/.test(String(value));
    return { mode, status, state: ready ? 'ready' : 'pending' };
  } catch (error) {
    const status = error instanceof QwenError ? error.status : undefined;
    const state =
      status === 401 || status === 403 ? 'denied' : status === 404 ? 'pending' : 'unavailable';
    return { mode, status, state };
  }
}

if (import.meta.main) {
  const result = await checkTurnCredit(process.env);
  console.log(JSON.stringify(result));
  if (result.state !== 'ready') process.exitCode = 1;
}
