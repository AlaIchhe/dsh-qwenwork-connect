import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli/login.mjs', import.meta.url));
const missing = join(tmpdir(), `qw-missing-${randomUUID()}`, 'credential.json');

function invoke(...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    env: { QWENWORK_CREDENTIAL_FILE: missing, QWENWORK_INTL_CREDENTIAL_FILE: missing },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.ifError(result.error);
  return result;
}

test('CLI reports help, signed-out status, and structured --json output without requiring DSH', () => {
  const help = invoke('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /用法/);
  assert.match(help.stdout, /--json/);
  assert.match(help.stdout, /--ca-cert/);

  const status = invoke('status', '--site', 'intl', '--credential', missing);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /未登录/);
  assert.ok(status.stdout.includes(missing));

  const jsonStatus = invoke('status', '--site', 'intl', '--credential', missing, '--json');
  assert.equal(jsonStatus.status, 0, jsonStatus.stderr);
  const parsed = JSON.parse(jsonStatus.stdout) as Record<string, unknown>;
  assert.equal(parsed.status, 'signed-out');
  assert.equal(parsed.siteId, 'intl');
  assert.equal(parsed.credentialPath, missing);

  const jsonLogout = invoke('logout', '--site', 'cn', '--credential', missing, '--json');
  assert.equal(jsonLogout.status, 0, jsonLogout.stderr);
  assert.deepEqual(JSON.parse(jsonLogout.stdout), {
    ok: true,
    siteId: 'cn',
    removed: false,
    credentialPath: missing,
  });
});

test('CLI rejects malformed options instead of falling back to another site or file', () => {
  for (const args of [
    ['status', '--site'],
    ['status', '--credential'],
    ['status', '--site', 'typo'],
    ['switch', '--target', 'biz'],
    ['bogus'],
  ]) {
    const result = invoke(...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.ok(result.stderr.trim());
  }
});
