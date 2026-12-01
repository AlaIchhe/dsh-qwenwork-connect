import test from 'node:test';
import assert from 'node:assert/strict';
import { SETTINGS_PATH } from '../dist/core/index.js';
import { createPluginRoutesHandler, isTrustedRequest } from '../dist/host/index.js';

function makeMockReq({ method = 'GET', url = SETTINGS_PATH, headers = {} } = {}) {
  return { method, url, headers };
}

function makeMockRes() {
  let status = 0;
  let headers = {};
  let body = '';
  return {
    writeHead(code, hdrs = {}) {
      status = code;
      headers = hdrs;
    },
    end(chunk = '') {
      body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    },
    result() {
      return {
        status,
        headers,
        json: body ? JSON.parse(body) : null,
      };
    },
  };
}

function makeDeps({ connection, webServer, rawConfig = {} } = {}) {
  const services = new Map();
  if (connection !== undefined) services.set('connection', connection);
  if (webServer !== undefined) services.set('webServer', webServer);
  return {
    rootCtx: {
      get: (name) => services.get(name),
    },
    rawConfig,
    runtimes: new Map(),
  };
}

test('DSH >= 0.2.3: trusts host-admitted owner peer across reverse-proxy Hosts without plugin trustedHosts', async () => {
  const handler = createPluginRoutesHandler(makeDeps({ rawConfig: {} }));

  const req = makeMockReq({
    headers: {
      host: '42.193.99.123',
      origin: 'https://42.193.99.123',
    },
  });
  const res = makeMockRes();
  await handler(req, res, { principal: { kind: 'owner' } });

  const out = res.result();
  assert.equal(out.status, 200);
  assert.equal(out.json?.ok, true);
});

test('DSH >= 0.2.3: rejects non-owner peer with 403 forbidden', async () => {
  const handler = createPluginRoutesHandler(makeDeps({ rawConfig: {} }));

  const req = makeMockReq({ headers: { host: '127.0.0.1:4000' } });
  const res = makeMockRes();
  await handler(req, res, { principal: { kind: 'guest' } });

  const out = res.result();
  assert.equal(out.status, 403);
  assert.equal(out.json?.error, 'forbidden');
});

test('DSH <= 0.2.2-rc.5: delegates to ctx.connection.admit() when peer is absent', async () => {
  const calls = [];
  const connection = {
    admit(req) {
      calls.push(req.headers.host);
      if (req.headers.host === '42.193.99.123' && req.headers.cookie === 'dsh=ok') {
        return { peer: { principal: { kind: 'owner' } } };
      }
      if (req.headers.host === '42.193.99.123') {
        return { rejection: 401 };
      }
      if (req.headers.host === 'guest.example.com') {
        return { peer: { principal: { kind: 'guest' } } };
      }
      return { rejection: 403 };
    },
  };

  const handler = createPluginRoutesHandler(makeDeps({ connection, rawConfig: {} }));

  // 1. Reverse-proxy host trusted by DSH host + authenticated cookie -> 200 (zero plugin trustedHosts)
  const okRes = makeMockRes();
  await handler(
    makeMockReq({ headers: { host: '42.193.99.123', cookie: 'dsh=ok' } }),
    okRes,
  );
  assert.equal(okRes.result().status, 200);

  // 2. Trusted host without auth cookie -> 401 unauthorized
  const unauthRes = makeMockRes();
  await handler(makeMockReq({ headers: { host: '42.193.99.123' } }), unauthRes);
  assert.equal(unauthRes.result().status, 401);
  assert.equal(unauthRes.result().json?.error, 'unauthorized');

  // 3. Untrusted host -> 403 with actionable hint mentioning --trusted-host
  const deniedRes = makeMockRes();
  await handler(makeMockReq({ headers: { host: 'evil.example.com' } }), deniedRes);
  const deniedOut = deniedRes.result();
  assert.equal(deniedOut.status, 403);
  assert.equal(deniedOut.json?.error, 'request-not-trusted');
  assert.equal(deniedOut.json?.host, 'evil.example.com');
  assert.match(String(deniedOut.json?.hint), /--trusted-host/);

  // 4. Non-owner peer returned by connection.admit -> 403 forbidden
  const guestRes = makeMockRes();
  await handler(makeMockReq({ headers: { host: 'guest.example.com' } }), guestRes);
  assert.equal(guestRes.result().status, 403);
  assert.equal(guestRes.result().json?.error, 'forbidden');

  assert.deepEqual(calls, [
    '42.193.99.123',
    '42.193.99.123',
    'evil.example.com',
    'guest.example.com',
  ]);
});

test('Standalone fallback (no peer, no connection): enforces loopback + bindHost + trustedHosts (including host:port) with hint', async () => {
  const handler = createPluginRoutesHandler(
    makeDeps({
      webServer: { host: '10.0.0.5', register: () => () => {} },
      rawConfig: { trustedHosts: ['proxy.example.com:8443', '42.193.99.123'] },
    }),
  );

  for (const headers of [
    { host: '127.0.0.1:4000' },
    { host: '10.0.0.5:4000' },
    { host: 'proxy.example.com:8443', origin: 'https://proxy.example.com:8443' },
    { host: '42.193.99.123:8080', origin: 'http://42.193.99.123:8080' },
  ]) {
    const res = makeMockRes();
    await handler(makeMockReq({ headers }), res);
    assert.equal(res.result().status, 200, `expected 200 for ${JSON.stringify(headers)}`);
  }

  const deniedRes = makeMockRes();
  await handler(makeMockReq({ headers: { host: 'evil.example.com' } }), deniedRes);
  const deniedOut = deniedRes.result();
  assert.equal(deniedOut.status, 403);
  assert.equal(deniedOut.json?.error, 'request-not-trusted');
  assert.equal(deniedOut.json?.host, 'evil.example.com');
  assert.match(String(deniedOut.json?.hint), /--trusted-host/);

  assert.equal(
    isTrustedRequest(
      { headers: { host: 'proxy.example.com:8443', origin: 'https://proxy.example.com:8443' } },
      ['proxy.example.com:8443'],
    ),
    true,
  );
  assert.equal(
    isTrustedRequest(
      { headers: { host: 'proxy.example.com:9000' } },
      ['proxy.example.com:8443'],
    ),
    false,
  );
});
