import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  SiteRuntime,
  createPluginRoutesHandler,
  defaultSettingsSnapshot,
  nextSettingsRawConfig,
  validateSettingsPatch,
} from '../dist/host/index.js';
import {
  PING_PATH,
  SETTINGS_PATH,
  STATUS_PATH,
} from '../dist/core/index.js';

function mockReq(method, url, body) {
  const stream = Readable.from(body !== undefined ? [JSON.stringify(body)] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = { host: '127.0.0.1:3000' };
  return stream;
}

function mockRes() {
  let status = 200;
  let headers = {};
  let raw = '';
  return {
    writeHead(s, h) {
      status = s;
      headers = h ?? {};
    },
    end(chunk) {
      if (chunk) raw += String(chunk);
    },
    result() {
      return { status, headers, json: raw ? JSON.parse(raw) : null };
    },
  };
}

test('routes strictly require DSH host admission (zero trustedHosts fallback)', async () => {
  const store = {
    async read() { return undefined; },
    async write() {},
    async update(_s, m) { return m(undefined); },
    async clear() { return false; },
  };
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: {},
    fetchImpl: async () => new Response('ok', { status: 200 }),
  });

  try {
    const handler = createPluginRoutesHandler({
      rootCtx: { get: () => undefined },
      rawConfig: {},
      runtimes: new Map([['cn', runtime]]),
    });

    // Without peer or ctx.connection, returns 503
    const resDenied = mockRes();
    await handler(mockReq('GET', STATUS_PATH), resDenied, undefined);
    assert.equal(resDenied.result().status, 503);

    // Non-owner peer gets 403
    const resGuest = mockRes();
    await handler(mockReq('GET', STATUS_PATH), resGuest, { principal: { kind: 'guest' } });
    assert.equal(resGuest.result().status, 403);

    // Owner peer succeeds
    const resOk = mockRes();
    await handler(mockReq('GET', STATUS_PATH), resOk, { principal: { kind: 'owner' } });
    assert.equal(resOk.result().status, 200);
    assert.equal(resOk.result().json.status, 'signed-out');

    // Ping endpoint works
    const resPing = mockRes();
    await handler(mockReq('GET', PING_PATH), resPing, { principal: { kind: 'owner' } });
    assert.equal(resPing.result().status, 200);
    assert.equal(resPing.result().json.ok, true);

    // Settings GET returns defaults
    const resSettings = mockRes();
    await handler(mockReq('GET', SETTINGS_PATH), resSettings, { principal: { kind: 'owner' } });
    assert.equal(resSettings.result().status, 200);
    assert.deepEqual(resSettings.result().json.settings, defaultSettingsSnapshot());
  } finally {
    runtime.dispose();
  }
});

test('validateSettingsPatch validates bounds and cross-field image limits', () => {
  const defaults = defaultSettingsSnapshot();
  const ok = validateSettingsPatch({ maxOutputTokens: 0, headerTimeoutSec: 120 }, defaults);
  assert.equal(ok.ok, true);

  const next = nextSettingsRawConfig({}, ok.patch);
  assert.equal(next.generation.maxOutputTokens, 0);
  assert.equal(next.timeouts.headerMs, 120_000);

  const badImg = validateSettingsPatch({ imageMaxPerImageMiB: 10, imageMaxTotalMiB: 4 }, defaults);
  assert.equal(badImg.ok, false);
});
