import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { Loader } from '@deepseek-ai/cordis-plugin-loader';
import {
  Config,
  defaultSettingsSnapshot,
  nextSettingsRawConfig,
  readPluginConfig,
  settingsSnapshotOf,
} from 'dsh-qwenwork-connect';

const defaults = { maxConcurrency: 1, minIntervalMs: 0, maxRetries: 1, totalTimeoutMs: 25_000 };

test('web search defaults are independent of model retry, intervals and aliases', () => {
  const modelConfig = {
    retry: { maxDelayMs: 180_000 },
    pacing: {
      enabled: false,
      minIntervalMs: 10_000,
      cooldownBufferMs: 755,
      targetIntervalsMs: { 'web-search': 20_000 },
      targetAliases: { 'web-search': 'flash' },
    },
  };
  for (const raw of [{}, { webSearch: {} }, modelConfig]) {
    assert.deepEqual(readPluginConfig(raw).webSearch, defaults);
    assert.deepEqual(readPluginConfig(Config(raw)).webSearch, defaults);
  }
  const config = readPluginConfig(Config({ ...modelConfig, webSearch: { maxRetries: 0 } }));
  assert.deepEqual(config.webSearch, { ...defaults, maxRetries: 0 });
  assert.deepEqual(config.retry, modelConfig.retry);
  assert.deepEqual(config.pacing, modelConfig.pacing);
});

test('web search numeric fields are rounded, bounded and defaulted individually', () => {
  const resolve = (webSearch: unknown) => readPluginConfig({ webSearch }).webSearch;
  assert.deepEqual(
    resolve({ maxConcurrency: 0, minIntervalMs: -1, maxRetries: -1, totalTimeoutMs: 999 }),
    { maxConcurrency: 1, minIntervalMs: 0, maxRetries: 0, totalTimeoutMs: 1_000 },
  );
  assert.deepEqual(
    resolve({ maxConcurrency: 9, minIntervalMs: 60_001, maxRetries: 2, totalTimeoutMs: 120_001 }),
    { maxConcurrency: 8, minIntervalMs: 60_000, maxRetries: 1, totalTimeoutMs: 120_000 },
  );
  assert.deepEqual(
    resolve({ maxConcurrency: 2.8, minIntervalMs: '1', maxRetries: NaN, totalTimeoutMs: Infinity }),
    { ...defaults, maxConcurrency: 3 },
  );
});

test('settings panel patches preserve the manual web search policy without exposing it', () => {
  const webSearch = { maxConcurrency: 3, minIntervalMs: 250, maxRetries: 0, totalTimeoutMs: 8_000 };
  const current = { webSearch };
  const snapshot = defaultSettingsSnapshot();
  assert.deepEqual(settingsSnapshotOf(current), snapshot);
  const next = nextSettingsRawConfig(current, { maxOutputTokens: 2048 });
  assert.deepEqual(next.webSearch, webSearch);
  assert.deepEqual(settingsSnapshotOf(next), { ...snapshot, maxOutputTokens: 2048 });
});

test('Cordis Loader applies and resets web search policy without remounting', async (t) => {
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
  });
  await ctx.plugin(Loader).await();
  let live: unknown;
  let mounts = 0;
  ctx.loader.builtins.searchconfig = {
    Config,
    apply(_ctx: Context, config: unknown) {
      live = config;
      mounts++;
    },
  };
  const id = await ctx.loader.root.create({ name: 'cordis:searchconfig', config: {} });
  const entry = ctx.loader.store[id]!;
  await entry.fiber!.await();
  assert.deepEqual(readPluginConfig(live).webSearch, defaults);
  const webSearch = {
    maxConcurrency: 2,
    minIntervalMs: 3_000,
    maxRetries: 0,
    totalTimeoutMs: 9_000,
  };
  await entry.update({ config: { webSearch } });
  assert.deepEqual(readPluginConfig(live).webSearch, webSearch);
  await entry.update({ config: {} });
  assert.deepEqual(readPluginConfig(live).webSearch, defaults);
  assert.equal(mounts, 1);
});
