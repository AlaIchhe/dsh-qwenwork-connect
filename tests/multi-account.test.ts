import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { CredentialKey, CredentialRecord } from '@deepseek-ai/dsh-credentials';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol';
import {
  createPluginRoutesHandler,
  DshCredentialStore,
  QwenWorkLlmAdapter,
  readTurnBilling,
} from 'dsh-qwenwork-connect';
import {
  ACCOUNTS_ACTIVATE_PATH,
  ACCOUNTS_PATH,
  ACCOUNTS_REMOVE_PATH,
  ACCOUNTS_RENAME_PATH,
  CREDENTIAL_SCHEMA_VERSION,
  CREDENTIAL_VAULT_SCHEMA_VERSION,
  DATA_POLICY_PATH,
  deterministicTurnRequestId,
  FileCredentialStore,
  isValidAccountId,
  LOGIN_CANCEL_PATH,
  LOGIN_PAT_PATH,
  LOGIN_START_PATH,
  LOGOUT_PATH,
  normalizeDesktopSessionUuid,
  normalizeSiteVault,
  type SiteId,
  SiteRuntime,
  STATUS_PATH,
  type StoredCredential,
  upsertAccountInVault,
} from 'dsh-qwenwork-connect/core';
import { createMemoryStore, fakeJwt } from './helpers/fixtures.ts';

const execFileAsync = promisify(execFile);
const CLI_ENTRY = fileURLToPath(new URL('../dist/cli/login.mjs', import.meta.url));
const OWNER = { principal: { kind: 'owner' } } as unknown as PeerScope;

function makeCredential(opts: {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly tokenTag: string;
  readonly refreshToken?: string;
  readonly expiresAt?: string;
}): StoredCredential {
  const token = fakeJwt({
    sub: opts.userId,
    user_id: opts.userId,
    username: opts.name,
    email: opts.email,
    tag: opts.tokenTag,
    exp: Math.floor(Date.now() / 1000) + 7200,
  });
  return {
    schemaVersion: CREDENTIAL_SCHEMA_VERSION,
    siteId: 'cn',
    token,
    refreshToken: opts.refreshToken ?? `rt-${opts.tokenTag}`,
    expiresAt: opts.expiresAt ?? new Date(Date.now() + 7200_000).toISOString(),
    refreshTokenExpiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(),
    loginDeviceId: `dev-${opts.tokenTag}`,
    loginMethod: 'pat',
    accountTarget: 'c',
    user: {
      id: opts.userId,
      name: opts.name,
      username: opts.name,
      email: opts.email,
      organizationId: null,
      teamId: null,
      dataPolicyAgreed: true,
    },
  };
}

function createFakeDshCredentials() {
  const records = new Map<string, CredentialRecord>();
  return {
    records,
    service: {
      async readRecord(key: CredentialKey) {
        return records.get(key);
      },
      async modifyRecord(
        key: CredentialKey,
        mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
      ) {
        const current = records.get(key);
        const next = await mutate(current);
        if (next !== undefined) records.set(key, next);
        return records.get(key);
      },
      async deleteRecord(key: CredentialKey) {
        records.delete(key);
      },
    },
  };
}

async function invokeRoute(
  handler: ReturnType<typeof createPluginRoutesHandler>,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const req = Readable.from(raw === '' ? [] : [Buffer.from(raw)]) as unknown as IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = body === undefined ? {} : { 'content-type': 'application/json' };

  let status = 200;
  const chunks: Buffer[] = [];
  const listeners = new Map<string, Set<() => void>>();
  const res = {
    writableEnded: false,
    destroyed: false,
    writeHead(code: number) {
      status = code;
      return res;
    },
    end(payload?: string | Buffer) {
      if (payload !== undefined) {
        chunks.push(Buffer.isBuffer(payload) ? payload : Buffer.from(payload));
      }
      res.writableEnded = true;
      for (const fn of listeners.get('close') ?? []) fn();
    },
    on(event: string, fn: () => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
      return res;
    },
    off(event: string, fn: () => void) {
      listeners.get(event)?.delete(fn);
      return res;
    },
  };

  await handler(req, res as unknown as ServerResponse, OWNER);
  const text = Buffer.concat(chunks).toString('utf8');
  return { status, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

test('v3 single-account records migrate seamlessly to v4 vault with deterministic DSH-safe IDs', async () => {
  const dsh = createFakeDshCredentials();
  const legacy = makeCredential({
    userId: 'u-legacy',
    name: 'LegacyUser',
    email: 'legacy@example.com',
    tokenTag: 'legacy-1',
  });
  dsh.records.set('llm-qwenwork/cn', { kind: 'grant', payload: legacy });

  const store = new DshCredentialStore(() => dsh.service);
  const vault1 = await store.readVault('cn');
  const vault2 = await store.readVault('cn');
  assert.ok(vault1 && vault2);
  assert.equal(vault1.schemaVersion, CREDENTIAL_VAULT_SCHEMA_VERSION);
  assert.equal(vault1.accounts.length, 1);
  assert.equal(vault1.activeAccountId, vault1.accounts[0]!.id);
  assert.equal(vault1.activeAccountId, vault2.activeAccountId);
  assert.equal(isValidAccountId(vault1.activeAccountId), true);
  assert.equal((await store.read('cn'))?.user.id, 'u-legacy');

  // Legacy file store also reads v3 transparently and cleans up on last account removal.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qw-v3-migrate-'));
  const filePath = path.join(tmpDir, 'qwenwork-desktop.json');
  await fs.writeFile(filePath, JSON.stringify(legacy), 'utf8');
  try {
    const fileStore = new FileCredentialStore({ pathForSite: () => filePath });
    const fromFile = await fileStore.readVault('cn');
    assert.equal(fromFile?.accounts.length, 1);
    assert.equal(fromFile?.accounts[0]?.id, vault1.accounts[0]?.id);
    assert.equal(normalizeSiteVault(legacy, 'cn').accounts[0]?.id, vault1.accounts[0]?.id);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('external identity change in vault resets account runtime and bumps identityEpoch', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qw-identity-sync-'));
  const store = new FileCredentialStore({ pathForSite: () => path.join(dir, 'vault.json') });
  const makeCred = (userId: string) =>
    makeCredential({
      userId,
      name: userId,
      email: `${userId}@example.com`,
      tokenTag: userId,
    });
  await store.writeVault('cn', {
    schemaVersion: CREDENTIAL_VAULT_SCHEMA_VERSION,
    siteId: 'cn',
    activeAccountId: 'acc-1111aaaa',
    accounts: [{ id: 'acc-1111aaaa', createdAt: 1, credential: makeCred('u-first') }],
  });
  let calls = 0;
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: {},
    fetchImpl: async (url) => {
      calls++;
      const [, sessionId, turnId] = String(url).match(
        /\/sessions\/([^/]+)\/turns\/([^/]+)\/details$/,
      )!;
      return Response.json({
        code: 'ok',
        data: { session_id: sessionId, turn_id: turnId, transaction_amount: '-0.5' },
      });
    },
  });
  try {
    assert.equal(await runtime.hasCredential(), true);
    const epochBefore = runtime.identityEpoch;
    await runtime.readTurnCreditUsage('session-1', 'turn-1', 'acc-1111aaaa');
    assert.equal(calls, 1);
    // Cached hit before identity changes.
    await runtime.readTurnCreditUsage('session-1', 'turn-1', 'acc-1111aaaa');
    assert.equal(calls, 1);

    // Another client switches identity inside the same account slot.
    await store.writeVault('cn', {
      schemaVersion: CREDENTIAL_VAULT_SCHEMA_VERSION,
      siteId: 'cn',
      activeAccountId: 'acc-1111aaaa',
      accounts: [{ id: 'acc-1111aaaa', createdAt: 1, credential: makeCred('u-second') }],
    });
    assert.equal(await runtime.hasCredential(), true);
    assert.ok(runtime.identityEpoch > epochBefore);
    // Billing cache was cleared by resetIdentity(), so it fetches fresh data.
    await runtime.readTurnCreditUsage('session-1', 'turn-1', 'acc-1111aaaa');
    assert.equal(calls, 2);
  } finally {
    runtime.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('relogin requires a verifiable user on the original gateway', () => {
  const vault = normalizeSiteVault({ token: 'old', user: { id: 'u-a' } }, 'cn');
  const entry = vault.accounts[0]!;
  const opts = { mode: 'relogin', targetAccountId: entry.id } as const;
  const next = { ...entry.credential, token: 'new' };
  for (const invalid of [
    { ...next, gatewayOrigin: 'https://other.example.test' },
    { ...next, user: { ...next.user, id: null } },
    { ...next, user: { ...next.user, id: 'unknown-user' } },
  ]) {
    assert.throws(() => upsertAccountInVault(vault, 'cn', invalid, opts), { code: 'API_ERROR' });
  }
  assert.equal(upsertAccountInVault(vault, 'cn', next, opts).entry.credential.token, 'new');
});

test('legacy stores enforce the same relogin check behind their public account ID', async (t) => {
  const cred = makeCredential({
    userId: 'u-a',
    name: 'Alice',
    email: 'a@example.com',
    tokenTag: 'original',
  });
  const store = createMemoryStore(cred);
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: {},
    fetchImpl: async (url, init) => {
      if (String(url).includes('/api/desktop/chat-modes'))
        return Response.json({ schema_version: 2, catalog: [] });
      const user = JSON.parse(String(init?.body)).personal_token;
      return Response.json({ data: { access_token: fakeJwt({ sub: user }), expires_in: 7200 } });
    },
  });
  t.after(() => runtime.dispose());
  const opts = { mode: 'relogin', accountId: runtime.activeAccountId()! } as const;
  await assert.rejects(runtime.loginWithPat('u-b', opts), { code: 'API_ERROR' });
  assert.equal(store.value, cred);
  await runtime.loginWithPat('u-a', opts);
  assert.equal(store.value?.token, fakeJwt({ sub: 'u-a' }));
  assert.equal(runtime.activeAccountId(), opts.accountId);
});

test('background catalog sync contains vault errors, redacts logs and can retry', async (t) => {
  const warnings: string[] = [];
  let reads = 0;
  const store = new DshCredentialStore(() => ({
    ...createFakeDshCredentials().service,
    async readRecord() {
      if (++reads <= 2) throw new Error('read failed: Bearer sensitive-test-value');
      return undefined;
    },
  }));
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: {},
    logger: { warn: (message) => warnings.push(String(message)) },
  });
  t.after(() => runtime.dispose());
  runtime.startBackgroundCatalogSync();
  await new Promise<void>((resolve) => setImmediate(resolve));
  runtime.onCredentialsReady();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(warnings.length, 2);
  for (const message of warnings) {
    assert.match(message, /read failed/);
    assert.doesNotMatch(message, /sensitive-test-value/);
  }
  assert.deepEqual(await runtime.refreshCatalog(), []);
  assert.equal(reads, 3);
});

test('SiteRuntime supports dual accounts on one site with isolated caches, refresh, identity switch, dedupe, and logout', async () => {
  const dsh = createFakeDshCredentials();
  const store = new DshCredentialStore(() => dsh.service);
  const credA = makeCredential({
    userId: 'u-a',
    name: 'Alice',
    email: 'alice@example.com',
    tokenTag: 'a1',
  });
  const credA2 = makeCredential({
    userId: 'u-a',
    name: 'Alice',
    email: 'alice@example.com',
    tokenTag: 'a2',
  });
  const credB = makeCredential({
    userId: 'u-b',
    name: 'Bob',
    email: 'bob@example.com',
    tokenTag: 'b1',
  });

  const catalogChanges: string[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const u = String(url);
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const isB = auth.includes(credB.token);

    if (u.endsWith('/api/v1/jobToken/exchange')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { personal_token?: string };
      const picked =
        body.personal_token === 'pat-b' ? credB : body.personal_token === 'pat-a2' ? credA2 : credA;
      return Response.json({
        code: 0,
        data: {
          access_token: picked.token,
          refresh_token: picked.refreshToken,
          expires_in: 7200,
          user_id: picked.user.id,
          username: picked.user.name,
        },
      });
    }
    if (u.includes('/api/desktop/chat-modes')) {
      return Response.json({
        schema_version: 2,
        catalog: [
          {
            key: isB ? 'model-b' : 'model-a',
            i18n: {
              display_name: { en: isB ? 'Model B' : 'Model A', zh: isB ? 'Model B' : 'Model A' },
            },
            enable: true,
            format: 'openai/chat-completions',
            max_input_tokens: 200000,
          },
        ],
      });
    }
    if (u.includes('/api/v1/adapter/user/account-context')) {
      return Response.json({
        code: 0,
        data: {
          user: {
            id: isB ? 'u-b' : 'u-a',
            name: isB ? 'Bob' : 'Alice',
            username: isB ? 'Bob' : 'Alice',
            email: isB ? 'bob@example.com' : 'alice@example.com',
          },
          plan: {
            name: isB ? 'Pro' : 'Free',
            pid: isB ? 'pro' : 'free',
            is_personal_version: true,
          },
          quota: { remaining: isB ? 800 : 120, total: 1000, used: isB ? 200 : 880 },
        },
      });
    }
    if (u.includes('/api/v1/adapter/user/wallets')) {
      return Response.json({
        code: 0,
        data: {
          daily_balance: isB ? 800 : 120,
          monthly_balance: 0,
          longterm_balance: 0,
        },
      });
    }
    if (u.includes('/api/v1/adapter/auth/switch')) {
      const bizToken = fakeJwt({
        sub: 'u-a',
        user_id: 'u-a',
        username: 'Alice',
        email: 'alice@example.com',
        biz_org_id: 'org-1',
        team_id: 'team-1',
        exp: Math.floor(Date.now() / 1000) + 7200,
      });
      return Response.json({
        code: 0,
        data: {
          access_token: bizToken,
          refresh_token: 'rt-a-biz',
          identity: { org_id: 'org-1', team_id: 'team-1' },
        },
      });
    }
    return Response.json({ code: 0, data: {} });
  };

  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: {},
    fetchImpl,
    onCatalogChanged: (siteId) => catalogChanges.push(siteId),
  });

  try {
    // 1. Add account A with alias
    await runtime.loginWithPat('pat-a1', { alias: '个人号' });
    const idA = runtime.activeAccountId();
    assert.ok(idA && isValidAccountId(idA));
    assert.deepEqual(
      runtime.allModels().map((m) => m.id),
      ['model-a'],
    );

    // 2. Add independent account B — does NOT overwrite A
    await runtime.loginWithPat('pat-b', { alias: '工作号' });
    const idB = runtime.activeAccountId();
    assert.ok(idB && idB !== idA);
    assert.deepEqual(
      runtime.allModels().map((m) => m.id),
      ['model-b'],
    );

    const statusB = await runtime.buildStatusResponse(true);
    assert.equal(statusB.status, 'signed-in');
    assert.equal(statusB.activeAccountId, idB);
    assert.equal(statusB.accountAlias, '工作号');
    assert.equal(statusB.remaining, 800);
    assert.equal(statusB.accounts?.length, 2);
    const cardA = statusB.accounts?.find((a) => a.id === idA);
    const cardB = statusB.accounts?.find((a) => a.id === idB);
    assert.equal(cardA?.alias, '个人号');
    assert.equal(cardA?.remaining, 120);
    assert.equal(cardA?.active, false);
    assert.equal(cardB?.alias, '工作号');
    assert.equal(cardB?.remaining, 800);
    assert.equal(cardB?.active, true);

    // A different browser/PAT identity must not overwrite A or silently remove B.
    const beforeRelogin = await store.readVault('cn');
    await assert.rejects(runtime.loginWithPat('pat-b', { mode: 'relogin', accountId: idA }), {
      code: 'API_ERROR',
    });
    assert.deepEqual(await store.readVault('cn'), beforeRelogin);
    assert.equal(runtime.activeAccountId(), idB);
    await runtime.loginWithPat('pat-a2', { mode: 'relogin', accountId: idA });
    assert.equal(runtime.activeAccountId(), idB);
    assert.equal((await runtime.getValidCredential({ accountId: idA })).token, credA2.token);

    // 3. Re-adding same upstream user A updates A in place and preserves alias (no duplicate entry)
    await runtime.loginWithPat('pat-a2');
    assert.equal(runtime.activeAccountId(), idA);
    const vaultAfterDedupe = await store.readVault('cn');
    assert.equal(vaultAfterDedupe?.accounts.length, 2);
    assert.equal(vaultAfterDedupe?.accounts.find((e) => e.id === idA)?.alias, '个人号');
    assert.equal(
      vaultAfterDedupe?.accounts.find((e) => e.id === idA)?.credential.token,
      credA2.token,
    );

    // 4. Switch identity inside account A does NOT affect account B
    const switchedA = await runtime.switchIdentity({ target: 'biz', teamId: 'team-1' });
    assert.equal(switchedA.accountTarget, 'biz');
    const vaultAfterSwitch = await store.readVault('cn');
    assert.equal(
      vaultAfterSwitch?.accounts.find((e) => e.id === idA)?.credential.accountTarget,
      'biz',
    );
    assert.equal(
      vaultAfterSwitch?.accounts.find((e) => e.id === idB)?.credential.accountTarget,
      'c',
    );

    // 5. Switch active account back to B and rename it
    await runtime.activateAccount(idB);
    assert.equal(runtime.activeAccountId(), idB);
    await runtime.renameAccount(idB, '主力企业号');
    assert.equal(runtime.accountLabel(idB), '主力企业号');

    // 6. Logout active account B only removes B and falls back to A
    const removedB = await runtime.logout();
    assert.equal(removedB, true);
    assert.equal(runtime.activeAccountId(), idA);
    assert.equal((await store.readVault('cn'))?.accounts.length, 1);

    // 7. Logout final account A removes the DSH credential record cleanly
    const removedA = await runtime.logout();
    assert.equal(removedA, true);
    assert.equal(runtime.activeAccountId(), null);
    assert.equal(dsh.records.has('llm-qwenwork/cn'), false);
    assert.ok(catalogChanges.length >= 2);
  } finally {
    runtime.dispose();
  }
});

test('in-flight stream stays pinned to its starting account and 429 pacing is isolated per account', async () => {
  const dsh = createFakeDshCredentials();
  const store = new DshCredentialStore(() => dsh.service);
  const credA = makeCredential({
    userId: 'u-a',
    name: 'Alice',
    email: 'a@example.com',
    tokenTag: 'a-live',
  });
  const credB = makeCredential({
    userId: 'u-b',
    name: 'Bob',
    email: 'b@example.com',
    tokenTag: 'b-live',
  });

  await store.writeVault('cn', {
    schemaVersion: CREDENTIAL_VAULT_SCHEMA_VERSION,
    siteId: 'cn',
    activeAccountId: 'acc-aaaa1111',
    accounts: [
      { id: 'acc-aaaa1111', alias: 'A号', createdAt: 1, credential: credA },
      { id: 'acc-bbbb2222', alias: 'B号', createdAt: 2, credential: credB },
    ],
  });

  const streamGate = Promise.withResolvers<void>();
  const maasTokensSeen: string[] = [];
  let failAccountA429 = false;

  const fetchImpl: typeof fetch = async (url, init) => {
    const u = String(url);
    const auth = new Headers(init?.headers).get('authorization') ?? '';

    if (u.includes('/api/desktop/chat-modes')) {
      return Response.json({
        schema_version: 2,
        catalog: [
          {
            key: 'qwen-test',
            i18n: { display_name: { en: 'Qwen Test', zh: 'Qwen Test' } },
            enable: true,
            format: 'openai/chat-completions',
            max_input_tokens: 200000,
          },
        ],
      });
    }
    if (u.endsWith('/api/desktop-sessions')) {
      const reqBody = JSON.parse(String(init?.body ?? '{}')) as { session_id?: string };
      const isA = auth.includes(credA.token);
      return Response.json({
        session_id: reqBody.session_id ?? '11111111-1111-4111-8111-111111111111',
        access_token: isA ? 't2-token-a' : 't2-token-b',
        base_url: 'https://maas.example.test',
        expires_in: 3600,
      });
    }
    if (u.endsWith('/v1/chat/completions')) {
      maasTokensSeen.push(auth);
      if (auth === 'Bearer t2-token-a' && failAccountA429) {
        return new Response(JSON.stringify({ error: { message: 'rpm limited' } }), {
          status: 429,
          headers: { 'retry-after': '10' },
        });
      }
      const isA = auth === 'Bearer t2-token-a';
      const stream = new ReadableStream({
        async start(controller) {
          const enc = new TextEncoder();
          if (isA) {
            controller.enqueue(
              enc.encode('data: {"choices":[{"delta":{"content":"from-A"}}]}\n\n'),
            );
            await streamGate.promise;
          } else {
            controller.enqueue(
              enc.encode('data: {"choices":[{"delta":{"content":"from-B"}}]}\n\n'),
            );
          }
          controller.enqueue(
            enc.encode(
              'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            ),
          );
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    return Response.json({ code: 0, data: {} });
  };

  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: {
      pacing: { enabled: true, minIntervalMs: 0, cooldownBufferMs: 200 },
    },
    fetchImpl,
  });
  const adapter = new QwenWorkLlmAdapter({ runtimes: new Map([['cn', runtime]]) });

  try {
    await runtime.refreshCatalog(true);

    // Start stream on A; pause mid-stream, switch active account to B, and stream on B.
    const sid = (id: string) => id as GenerateOptions['sessionId'];
    const iterA = adapter
      .stream({
        provider: 'qwenwork',
        model: 'qwen-test',
        sessionId: sid('sess-1'),
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi A' }] }],
      })
      [Symbol.asyncIterator]();

    let firstDelta = '';
    while (firstDelta === '') {
      const next = await iterA.next();
      if (next.done) break;
      if (next.value.type === 'text-delta') firstDelta = next.value.text;
    }
    assert.equal(firstDelta, 'from-A');

    await runtime.activateAccount('acc-bbbb2222');
    await runtime.refreshCatalog(true);

    let textB = '';
    for await (const chunk of adapter.stream({
      provider: 'qwenwork',
      model: 'qwen-test',
      sessionId: sid('sess-2'),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi B' }] }],
    })) {
      if (chunk.type === 'text-delta') textB += chunk.text;
    }
    assert.equal(textB, 'from-B');

    // Release A and verify it completes cleanly and records perf on A (not B)
    streamGate.resolve();
    while (!(await iterA.next()).done) {
      /* drain */
    }
    assert.equal(maasTokensSeen[0], 'Bearer t2-token-a');
    assert.equal(maasTokensSeen[1], 'Bearer t2-token-b');
    assert.ok(runtime.perfSummary('qwen-test', 'acc-aaaa1111')?.samples === 1);
    assert.ok(runtime.perfSummary('qwen-test', 'acc-bbbb2222')?.samples === 1);

    // Trigger 429 on A; B must NOT be blocked by A's 10s cooldown
    await runtime.activateAccount('acc-aaaa1111');
    failAccountA429 = true;
    await assert.rejects(async () => {
      for await (const _chunk of adapter.stream({
        provider: 'qwenwork',
        model: 'qwen-test',
        sessionId: sid('sess-3'),
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hit 429' }] }],
      })) {
        /* drain */
      }
    });

    await runtime.activateAccount('acc-bbbb2222');
    const started = Date.now();
    let quickB = '';
    for await (const chunk of adapter.stream({
      provider: 'qwenwork',
      model: 'qwen-test',
      sessionId: sid('sess-4'),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'fast B' }] }],
    })) {
      if (chunk.type === 'text-delta') quickB += chunk.text;
    }
    assert.equal(quickB, 'from-B');
    assert.ok(Date.now() - started < 2000, 'account B must not wait on account A 429 cooldown');
  } finally {
    runtime.dispose();
  }
});

test('readTurnBilling combines native per-turn credits across accounts on the same site', async () => {
  const dsh = createFakeDshCredentials();
  const store = new DshCredentialStore(() => dsh.service);
  const credA = makeCredential({
    userId: 'u-a',
    name: 'Alice',
    email: 'a@example.com',
    tokenTag: 'bill-a',
  });
  const credB = makeCredential({
    userId: 'u-b',
    name: 'Bob',
    email: 'b@example.com',
    tokenTag: 'bill-b',
  });

  // Active account is B, simulating user switched from A -> B after turn 1
  await store.writeVault('cn', {
    schemaVersion: CREDENTIAL_VAULT_SCHEMA_VERSION,
    siteId: 'cn',
    activeAccountId: 'acc-bbbb2222',
    accounts: [
      { id: 'acc-aaaa1111', alias: '旧账号A', createdAt: 1, credential: credA },
      { id: 'acc-bbbb2222', alias: '新账号B', createdAt: 2, credential: credB },
    ],
  });

  const sessionId = 'session-cross-account';
  const turn1Id = deterministicTurnRequestId('cn', sessionId, sessionId, 1)!;
  const turn2Id = deterministicTurnRequestId('cn', sessionId, sessionId, 2)!;
  const t1 = Date.parse('2026-12-24T10:00:00Z');
  const t2 = Date.parse('2026-12-24T10:05:00Z');
  const vendorId = normalizeDesktopSessionUuid(sessionId)!;
  let sharedTurn = false;
  let unavailableA = false;

  const nativeReply = (turnId: string, amount: string, transactions: number) =>
    Response.json({
      code: 'ok',
      data: {
        session_id: vendorId,
        turn_id: turnId,
        transaction_amount: amount,
        details: [{ transaction_count: transactions }],
        details_pagination: {
          transaction_count: transactions,
          total_transactions: transactions,
          has_more: false,
        },
      },
    });
  const fetchImpl: typeof fetch = async (url, init) => {
    const target = String(url);
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const requestedTurn = target.match(/\/turns\/([^/]+)\/details$/)?.[1];
    if (!requestedTurn || !target.includes(`/sessions/${vendorId}/turns/`)) {
      return new Response(null, { status: 404 });
    }
    if (auth.includes(credA.token)) {
      if (unavailableA) return new Response(null, { status: 503 });
      const chargedTurn = sharedTurn ? turn2Id : turn1Id;
      return requestedTurn === chargedTurn
        ? nativeReply(chargedTurn, '-12.5', 2)
        : new Response(null, { status: 404 });
    }
    return requestedTurn === turn2Id
      ? nativeReply(turn2Id, '-4.25', 1)
      : new Response(null, { status: 404 });
  };

  const runtime = new SiteRuntime({ siteId: 'cn', store, rawConfig: {}, fetchImpl });
  try {
    const deps = {
      runtimes: new Map<SiteId, SiteRuntime>([['cn', runtime]]),
      turnHistory: async () => ({
        turnCount: 2,
        spans: [
          { turn: 1, startedAt: t1, endedAt: t1 + 10_000 },
          { turn: 2, startedAt: t2, endedAt: t2 + 10_000 },
        ],
        turnSites: new Map([
          [1, ['cn' as const]],
          [2, ['cn' as const]],
        ]),
      }),
      billingIds: () => ({ siteId: 'cn' as const, root: sessionId, subtasks: [] }),
    };

    const res1 = await readTurnBilling(deps, { siteId: 'cn', sessionId, turn: 1 });
    assert.equal(res1.match, 'exact');
    assert.equal(res1.credits, 12.5);
    assert.equal(res1.accountId, 'acc-aaaa1111');
    assert.equal(res1.accountLabel, '旧账号A');
    assert.equal(res1.sessionTotalAvailable, false);
    assert.deepEqual(res1.session, { credits: 0, rows: 0 });

    // The first account checked has only a timestamp hit, not this turn's ID.
    await runtime.activateAccount('acc-aaaa1111');
    const res2 = await readTurnBilling(deps, { siteId: 'cn', sessionId, turn: 2 });
    assert.equal(res2.match, 'exact');
    assert.equal(res2.credits, 4.25);
    assert.equal(res2.accountId, 'acc-bbbb2222');
    assert.equal(res2.accountLabel, '新账号B');

    sharedTurn = true;
    const combined = await readTurnBilling(deps, { siteId: 'cn', sessionId, turn: 2, force: true });
    assert.equal(combined.match, 'exact');
    assert.equal(combined.credits, 16.75);
    assert.equal(combined.transactions, 3);
    assert.equal(combined.accountId, undefined);
    assert.equal(combined.accountLabel, '旧账号A + 新账号B');
    assert.equal(combined.sessionTotalAvailable, false);
    assert.deepEqual(combined.session, { credits: 0, rows: 0 });
    assert.equal(combined.error, undefined);

    unavailableA = true;
    const stale = await readTurnBilling(deps, { siteId: 'cn', sessionId, turn: 2, force: true });
    assert.equal(stale.credits, 4.25);
    assert.equal(stale.accountId, 'acc-bbbb2222');
    assert.equal(stale.incomplete, true);
    assert.equal(stale.error?.code, 'LEDGER_UNAVAILABLE');
    assert.equal(stale.error?.retryable, true);
    assert.equal(
      (await readTurnBilling(deps, { siteId: 'cn', sessionId, turn: 2 })).incomplete,
      true,
    );
    runtime.invalidateCaches();
    const partial = await readTurnBilling(deps, { siteId: 'cn', sessionId, turn: 2 });
    assert.equal(partial.credits, 4.25);
    assert.equal(partial.accountId, 'acc-bbbb2222');
    assert.equal(partial.error?.code, 'LEDGER_UNAVAILABLE');
    assert.equal(partial.error?.retryable, true);
    assert.equal(partial.incomplete, true);
    unavailableA = false;
    sharedTurn = false;
    const historical = await readTurnBilling(deps, {
      siteId: 'cn',
      sessionId,
      turn: 1,
      force: true,
    });
    assert.equal(historical.match, 'exact');
    assert.equal(historical.credits, 12.5);
    assert.equal(historical.accountId, 'acc-aaaa1111');
    assert.equal(historical.sessionTotalAvailable, false);
  } finally {
    runtime.dispose();
  }
});

test('readTurnBilling surfaces native ledger failures without snapshot fallback', async () => {
  const dsh = createFakeDshCredentials();
  const store = new DshCredentialStore(() => dsh.service);
  const credA = makeCredential({
    userId: 'u-gap-a',
    name: 'Alice',
    email: 'gap-a@example.com',
    tokenTag: 'gap-a',
  });
  const credB = makeCredential({
    userId: 'u-gap-b',
    name: 'Bob',
    email: 'gap-b@example.com',
    tokenTag: 'gap-b',
  });
  await store.writeVault('cn', {
    schemaVersion: CREDENTIAL_VAULT_SCHEMA_VERSION,
    siteId: 'cn',
    activeAccountId: 'acc-bbbb2222',
    accounts: [
      { id: 'acc-aaaa1111', alias: '归属账号A', createdAt: 1, credential: credA },
      { id: 'acc-bbbb2222', alias: '其他账号B', createdAt: 2, credential: credB },
    ],
  });

  const sessionId = 'session-partial-gap';
  const gapSubtaskId = '11111111-2222-4333-8444-555555555555';
  const vendorRoot = normalizeDesktopSessionUuid(sessionId)!;
  const vendorSub = normalizeDesktopSessionUuid(gapSubtaskId)!;
  const rootTurn = deterministicTurnRequestId('cn', sessionId, sessionId, 1)!;
  const subTurn = deterministicTurnRequestId('cn', gapSubtaskId, sessionId, 1)!;
  const t1 = Date.parse('2026-12-27T09:00:00Z');
  let failureStatus = 0;
  let failedRequests = 0;
  let deniedSubtaskA = false;
  const subtasks: string[] = [];
  const nativeSubtasks: Array<{
    billingId: string;
    siteId: SiteId;
    sessionId: string;
    turn: number;
    rootTurn: number;
  }> = [];
  const warnings: unknown[] = [];

  const nativeZero = (session: string, turn: string) =>
    Response.json({
      code: 'ok',
      data: { session_id: session, turn_id: turn, transaction_amount: '0' },
    });

  const fetchImpl: typeof fetch = async (url, init) => {
    const target = String(url);
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const isRoot = target.includes(`/sessions/${vendorRoot}/turns/${rootTurn}/details`);
    const isSub = target.includes(`/sessions/${vendorSub}/turns/${subTurn}/details`);
    if (!isRoot && !isSub) return new Response(null, { status: 404 });
    if (auth.includes(credA.token)) {
      if (failureStatus) {
        failedRequests++;
        return new Response(JSON.stringify({ code: 'forbidden', msg: 'Access denied' }), {
          status: failureStatus,
          headers: { 'content-type': 'application/json', 'retry-after': '60' },
        });
      }
      if (isSub && deniedSubtaskA) return new Response(null, { status: 503 });
      return isSub ? nativeZero(vendorSub, subTurn) : nativeZero(vendorRoot, rootTurn);
    }
    if (isSub) return new Response(null, { status: 404 });
    return nativeZero(vendorRoot, rootTurn);
  };

  const runtime = new SiteRuntime({ siteId: 'cn', store, rawConfig: {}, fetchImpl });
  const deps = {
    runtimes: new Map<SiteId, SiteRuntime>([['cn', runtime]]),
    turnHistory: async () => ({
      turnCount: 1,
      spans: [{ turn: 1, startedAt: t1, endedAt: t1 + 10_000 }],
      turnSites: new Map([[1, ['cn' as const]]]),
    }),
    billingIds: () => ({
      siteId: 'cn' as const,
      root: sessionId,
      subtasks,
      native: { rootSessionId: sessionId, subtasks: nativeSubtasks },
    }),
    logger: { warn: (...args: unknown[]) => warnings.push(args) },
  };

  try {
    const confirmed = await readTurnBilling(deps, {
      siteId: 'cn',
      sessionId,
      turn: 1,
      force: true,
    });
    assert.equal(confirmed.incomplete, undefined);
    assert.equal(confirmed.error, undefined);
    assert.equal(confirmed.credits, 0);
    assert.equal(confirmed.unconfirmed, true);
    assert.equal(confirmed.match, 'exact');
    assert.equal(confirmed.sessionTotalAvailable, false);

    failureStatus = 503;
    const partial = await readTurnBilling(deps, {
      siteId: 'cn',
      sessionId,
      turn: 1,
      force: true,
    });
    assert.equal(partial.incomplete, true);
    assert.equal(partial.match, 'exact');
    assert.equal(partial.error?.code, 'LEDGER_UNAVAILABLE');
    assert.equal(partial.error?.retryable, true);
    assert.ok(
      warnings.some((entry) => String((entry as unknown[])[0]).includes('账单实时读取失败')),
      'a native billing read failure must leave a log line',
    );

    for (const status of [401, 403]) {
      failureStatus = status;
      const denied = await readTurnBilling(deps, { siteId: 'cn', sessionId, turn: 1, force: true });
      assert.equal(denied.error?.code, 'LEDGER_DENIED');
      assert.equal(denied.error?.retryable, false);
      assert.equal(denied.incomplete, true);
      const previous = failedRequests;
      await readTurnBilling(deps, { siteId: 'cn', sessionId, turn: 1 });
      assert.equal(failedRequests, previous);
    }

    warnings.length = 0;
    runtime.invalidateCaches();
    failureStatus = 403;
    const cold = await readTurnBilling(deps, {
      siteId: 'cn',
      sessionId,
      turn: 1,
      force: true,
    });
    assert.equal(cold.incomplete, true);
    assert.equal(cold.credits, 0);
    assert.equal(cold.error?.code, 'LEDGER_DENIED');
    assert.deepEqual(warnings, [
      [
        'dsh-qwenwork-connect: 账单实时读取失败',
        { siteId: 'cn', scope: 'root', status: 403, retryable: false },
      ],
    ]);

    failureStatus = 0;
    const recovered = await readTurnBilling(deps, {
      siteId: 'cn',
      sessionId,
      turn: 1,
      force: true,
    });
    assert.equal(recovered.incomplete, undefined);
    assert.equal(recovered.match, 'exact');
    assert.equal(recovered.credits, 0);

    failureStatus = 429;
    const limited = await readTurnBilling(deps, {
      siteId: 'cn',
      sessionId,
      turn: 1,
      force: true,
    });
    assert.equal(limited.incomplete, true);
    assert.equal(limited.error?.code, 'LEDGER_UNAVAILABLE');
    assert.equal(limited.error?.retryable, true);
    const limitedFetches = failedRequests;
    await readTurnBilling(deps, { siteId: 'cn', sessionId, turn: 1 });
    assert.equal(failedRequests, limitedFetches);

    failureStatus = 0;
    deniedSubtaskA = true;
    subtasks.push(gapSubtaskId);
    nativeSubtasks.push({ billingId: gapSubtaskId, siteId: 'cn', sessionId, turn: 1, rootTurn: 1 });
    warnings.length = 0;
    runtime.invalidateCaches();
    const subtaskGap = await readTurnBilling(deps, {
      siteId: 'cn',
      sessionId,
      turn: 1,
      force: true,
    });
    assert.equal(subtaskGap.incomplete, true);
    assert.equal(subtaskGap.error?.code, 'LEDGER_UNAVAILABLE');
    assert.ok(
      warnings.some((entry) => {
        const meta = (entry as unknown[])[1] as { scope?: string } | undefined;
        return meta?.scope === 'subtask';
      }),
      'subtask ledger failure must be identifiable without exposing session IDs',
    );
    assert.doesNotMatch(
      JSON.stringify(warnings),
      /session-partial-gap|11111111-2222|acc-aaaa1111|Access denied/,
    );
  } finally {
    runtime.dispose();
  }
});

test('HTTP routes expose multi-account CRUD, activate, rename, remove, and login cancel', async () => {
  const dsh = createFakeDshCredentials();
  const store = new DshCredentialStore(() => dsh.service);
  const credA = makeCredential({
    userId: 'u-ra',
    name: 'RouteA',
    email: 'ra@example.com',
    tokenTag: 'ra',
  });
  const credB = makeCredential({
    userId: 'u-rb',
    name: 'RouteB',
    email: 'rb@example.com',
    tokenTag: 'rb',
  });

  const fetchImpl: typeof fetch = async (url, init) => {
    const u = String(url);
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const isB = auth.includes(credB.token);
    if (u.endsWith('/api/v1/jobToken/exchange')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { personal_token?: string };
      const picked = body.personal_token === 'pat-b' ? credB : credA;
      return Response.json({
        code: 0,
        data: {
          access_token: picked.token,
          refresh_token: picked.refreshToken,
          expires_in: 7200,
          user_id: picked.user.id,
          username: picked.user.name,
        },
      });
    }
    if (u.includes('/api/v1/deviceToken/poll')) {
      return new Response('', { status: 404 });
    }
    if (u.includes('/api/v1/adapter/user/account-settings')) {
      assert.equal(auth, `Bearer ${credA.token}`);
      return Response.json({ code: 0, data: { data_sharing_mode: 'shared' } });
    }
    if (u.includes('/api/desktop/chat-modes')) {
      return Response.json({ schema_version: 2, catalog: [] });
    }
    if (u.includes('/api/v1/adapter/user/account-context')) {
      return Response.json({
        code: 0,
        data: {
          user: { id: isB ? 'u-rb' : 'u-ra', name: isB ? 'RouteB' : 'RouteA' },
          plan: { name: 'Standard', is_personal_version: true },
          quota: { remaining: isB ? 500 : 100, total: 1000, used: isB ? 500 : 900 },
        },
      });
    }
    if (u.includes('/api/v1/adapter/user/wallets')) {
      return Response.json({
        code: 0,
        data: { daily_balance: isB ? 500 : 100, monthly_balance: 0, longterm_balance: 0 },
      });
    }
    return Response.json({ code: 0, data: {} });
  };

  const runtime = new SiteRuntime({ siteId: 'cn', store, rawConfig: {}, fetchImpl });
  const handler = createPluginRoutesHandler({
    rootCtx: { get: () => undefined } as never,
    rawConfig: {},
    runtimes: new Map([['cn', runtime]]),
  });

  try {
    const addA = await invokeRoute(handler, 'POST', LOGIN_PAT_PATH, {
      personalToken: 'pat-a',
      alias: '一号',
    });
    assert.equal(addA.status, 200);
    const idA = String(addA.json.accountId);
    assert.equal(isValidAccountId(idA), true);

    const addB = await invokeRoute(handler, 'POST', LOGIN_PAT_PATH, {
      personalToken: 'pat-b',
      alias: '二号',
    });
    assert.equal(addB.status, 200);
    const idB = String(addB.json.accountId);
    assert.notEqual(idA, idB);

    const list = await invokeRoute(handler, 'GET', ACCOUNTS_PATH);
    assert.equal(list.status, 200);
    assert.equal(list.json.activeAccountId, idB);
    assert.equal((list.json.accounts as unknown[]).length, 2);

    const statusRes = await invokeRoute(handler, 'GET', STATUS_PATH);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.activeAccountId, idB);
    assert.equal((statusRes.json.accounts as unknown[]).length, 2);

    const policy = await invokeRoute(handler, 'POST', DATA_POLICY_PATH, {
      accountId: idA,
      mode: 'shared',
    });
    assert.equal(policy.status, 200);
    assert.equal(policy.json.accountId, idA);
    assert.equal(runtime.activeAccountId(), idB);

    const act = await invokeRoute(handler, 'POST', ACCOUNTS_ACTIVATE_PATH, { accountId: idA });
    assert.equal(act.status, 200);
    assert.equal(act.json.activeAccountId, idA);

    const badAct = await invokeRoute(handler, 'POST', ACCOUNTS_ACTIVATE_PATH, {
      accountId: 'INVALID_ID',
    });
    assert.equal(badAct.status, 400);

    const renamed = await invokeRoute(handler, 'POST', ACCOUNTS_RENAME_PATH, {
      accountId: idA,
      alias: '主账号',
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.json.alias, '主账号');

    const started = await invokeRoute(handler, 'POST', LOGIN_START_PATH, { mode: 'add' });
    assert.equal(started.status, 200);
    assert.equal(started.json.phase, 'pending');
    const cancelled = await invokeRoute(handler, 'POST', LOGIN_CANCEL_PATH);
    assert.equal(cancelled.status, 200);
    assert.equal((cancelled.json.login as { phase?: string }).phase, 'idle');

    // Removing non-active account B keeps A active
    const removed = await invokeRoute(handler, 'POST', ACCOUNTS_REMOVE_PATH, { accountId: idB });
    assert.equal(removed.status, 200);
    assert.equal(removed.json.removed, true);
    assert.equal(removed.json.activeAccountId, idA);

    // Default logout removes remaining active account A
    const loggedOut = await invokeRoute(handler, 'POST', LOGOUT_PATH);
    assert.equal(loggedOut.status, 200);
    assert.equal(loggedOut.json.removed, true);
    assert.equal(loggedOut.json.activeAccountId, null);
  } finally {
    runtime.dispose();
  }
});

test('CLI accounts subcommands manage multi-account vault files and preserve v3 compatibility', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qw-cli-multi-'));
  const credFile = path.join(tmpDir, 'cn-vault.json');
  const credA = makeCredential({
    userId: 'u-cli-a',
    name: 'CliAlice',
    email: 'cli-a@example.com',
    tokenTag: 'ca',
  });
  const credB = makeCredential({
    userId: 'u-cli-b',
    name: 'CliBob',
    email: 'cli-b@example.com',
    tokenTag: 'cb',
  });

  await fs.writeFile(
    credFile,
    JSON.stringify({
      schemaVersion: CREDENTIAL_VAULT_SCHEMA_VERSION,
      siteId: 'cn',
      activeAccountId: 'acc-1111aaaa',
      accounts: [
        { id: 'acc-1111aaaa', alias: 'Alpha', createdAt: 1, credential: credA },
        { id: 'acc-2222bbbb', alias: 'Beta', createdAt: 2, credential: credB },
      ],
    }),
    'utf8',
  );

  const runCli = (args: string[]) =>
    execFileAsync(process.execPath, [CLI_ENTRY, ...args, '--credential', credFile, '--json']);

  try {
    const listed = JSON.parse((await runCli(['accounts', 'list'])).stdout) as {
      activeAccountId: string;
      accounts: Array<{ id: string; alias?: string; active: boolean }>;
    };
    assert.equal(listed.activeAccountId, 'acc-1111aaaa');
    assert.equal(listed.accounts.length, 2);

    // Intercept the child process's network calls; only Beta may be queried.
    const mockFetch = `globalThis.fetch = async (url, init) => {
      if (new Headers(init.headers).get('authorization') !== ${JSON.stringify(`Bearer ${credB.token}`)}) {
        throw new Error('wrong account');
      }
      if (String(url).includes('/api/desktop/chat-modes')) {
        return Response.json({ schema_version: 2, catalog: [
          { key: 'beta-only', enable: true, format: 'openai/chat-completions', max_input_tokens: 200000 }
        ] });
      }
      return Response.json({ code: 0, data: { user: { id: 'u-cli-b', name: 'CliBob' },
        plan: { is_personal_version: true }, quota: { remaining: 500 }, daily_balance: 500 } });
    };`;
    const status = await execFileAsync(process.execPath, [
      '--import',
      `data:text/javascript,${encodeURIComponent(mockFetch)}`,
      CLI_ENTRY,
      'status',
      '--account',
      'Beta',
      '--credential',
      credFile,
      '--json',
    ]);
    const result = JSON.parse(status.stdout);
    assert.equal(result.accountId, 'acc-2222bbbb');
    assert.equal(result.modelCount, 1);
    assert.equal(
      JSON.parse((await runCli(['accounts', 'list'])).stdout).activeAccountId,
      'acc-1111aaaa',
    );

    const used = JSON.parse((await runCli(['accounts', 'use', 'Beta'])).stdout) as {
      activeAccountId: string;
    };
    assert.equal(used.activeAccountId, 'acc-2222bbbb');

    const renamed = JSON.parse(
      (await runCli(['accounts', 'rename', 'acc-2222bbbb', 'BetaRenamed'])).stdout,
    ) as { alias: string };
    assert.equal(renamed.alias, 'BetaRenamed');

    const removed = JSON.parse((await runCli(['logout', '--account', 'BetaRenamed'])).stdout) as {
      removed: boolean;
      removedId: string;
      activeAccountId: string;
    };
    assert.equal(removed.removed, true);
    assert.equal(removed.removedId, 'acc-2222bbbb');
    assert.equal(removed.activeAccountId, 'acc-1111aaaa');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
