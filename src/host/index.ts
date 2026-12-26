/**
 * DSH Host plugin entry point for dsh-qwenwork-connect (0.3 / 0.4).
 *
 * Registers:
 * - Per-site SiteRuntime instances (cn & intl, MaaS + chat-modes-v2)
 * - Native QwenWorkLlmAdapter (Anthropic Messages / OpenAI Chat / Responses / Gemini)
 * - Configurable provider directory entries
 * - Unified WebServer prefix routes (`/plugins/dsh-qwenwork-connect/*`)
 * - Managed MaaS web search provider (`ctx.web`)
 * - Session-projection-backed stall guard
 */

import type { LlmConfigurableProvider } from '@deepseek-ai/dsh-llm';
import { SiteRuntime } from '../runtime/site-runtime.js';
import { PLUGIN_CORDIS_NAME } from '../shared/contracts.js';
import type { SiteId } from '../shared/sites.js';
import { QwenWorkLlmAdapter } from './adapter.js';
import { Config, readPluginConfig, unwrapVolatileConfig } from './config.js';
import { DshCredentialStore } from './dsh-credential-store.js';
import type {
  HostContext,
  OptionalAttachmentsService,
  OptionalCredentialsService,
  OptionalFsService,
} from './dsh-services.js';
import { registerPluginRoutes } from './routes.js';
import { installSessionTitleSync } from './session-title-sync.js';
import { installStallGuard } from './stall-guard.js';
import { DebugTracer } from './trace.js';
import { registerQwenWorkWebSearch } from './web-search-provider.js';

export const name = PLUGIN_CORDIS_NAME;
export const inject = ['llm'] as const;
export { Config };

export function apply(ctx: HostContext, config?: unknown): void {
  const initialConfig = readPluginConfig(config);
  const readPlainConfig = () => unwrapVolatileConfig(config);

  const credentialStore = new DshCredentialStore(() =>
    ctx.get<OptionalCredentialsService>('credentials'),
  );
  const tracer = new DebugTracer(() => readPluginConfig(config).debugTrace);

  let directoryHandle: { replace?: (entries: readonly LlmConfigurableProvider[]) => void } | null =
    null;
  const directoryEntries: LlmConfigurableProvider[] = [];

  const publishModelsChanged = (siteId?: SiteId) => {
    try {
      directoryHandle?.replace?.(directoryEntries);
      if (siteId !== undefined) {
        const provider = runtimes.get(siteId)?.site.provider;
        if (provider !== undefined) {
          ctx.emit('llm/models-updated', provider);
        }
      }
    } catch (error) {
      ctx.logger?.warn?.('dsh-qwenwork-connect: 目录刷新通知失败', error);
    }
  };

  const settingsNs = ctx.fiber?.entry?.options?.id ?? name;
  let skipInitialCredentialsReady =
    ctx.get<OptionalCredentialsService>('credentials') !== undefined;

  const runtimes = new Map<SiteId, SiteRuntime>();
  for (const siteId of initialConfig.enabledSites) {
    try {
      const runtime = new SiteRuntime({
        siteId,
        store: credentialStore,
        rawConfig: readPlainConfig,
        logger: ctx.logger,
        onCatalogChanged: publishModelsChanged,
      });
      runtime.startBackgroundCatalogSync();
      runtimes.set(siteId, runtime);
      directoryEntries.push({
        provider: runtime.site.provider,
        displayName: runtime.site.label,
        settingsNs,
        settingsPath: [],
      });
    } catch (error) {
      ctx.logger?.error?.(`dsh-qwenwork-connect: 站点 ${siteId} 初始化失败`, error);
    }
  }

  ctx.effect(
    () => () => {
      for (const runtime of runtimes.values()) {
        try {
          runtime.dispose();
        } catch {
          /* ignore cleanup errors */
        }
      }
      runtimes.clear();
    },
    'dsh-qwenwork-connect: site runtimes',
  );

  const sessionTitleSync = installSessionTitleSync(ctx, {
    runtimes,
    logger: ctx.logger,
  });
  ctx.effect(() => () => sessionTitleSync.dispose(), 'dsh-qwenwork-connect: session title sync');

  const providers = [...runtimes.values()].map((r) => r.site.provider);
  if (providers.length > 0) {
    try {
      const adapter = new QwenWorkLlmAdapter({
        runtimes,
        getAttachments: () => ctx.get<OptionalAttachmentsService>('attachments'),
        getFs: () => ctx.get<OptionalFsService>('fs'),
        tracer,
        onSessionUsed: sessionTitleSync.remember,
        getActiveTurn: sessionTitleSync.activeTurn,
      });

      const releaseAdapter = ctx.llm.registerAdapter(providers, adapter);
      let releaseDirectory: (() => void) & {
        replace?: (entries: readonly LlmConfigurableProvider[]) => void;
      };
      try {
        releaseDirectory = ctx.llm.registerConfigurableProviders(directoryEntries);
      } catch (error) {
        releaseAdapter();
        throw error;
      }

      directoryHandle = releaseDirectory;
      // DSH captures the retry policy on route registration. Loader commits
      // all volatile refs before notifying this fiber; keep the same adapter.
      ctx.on('loader/volatile-update', (paths: readonly (readonly string[])[]) => {
        if (paths.some(([key]) => key === 'retry')) releaseAdapter.replace(providers);
        if (paths.some(([key]) => key === 'pacing' || key === 'webSearch')) {
          for (const runtime of runtimes.values()) runtime.reconfigureScheduling();
        }
      });
      ctx.effect(
        () => () => {
          directoryHandle = null;
          releaseAdapter();
          releaseDirectory();
        },
        'dsh-qwenwork-connect: llm adapter & directory',
      );

      ctx.logger?.info?.(
        `dsh-qwenwork-connect: native MaaS LlmAdapter registered (${providers.join(', ')})`,
      );
    } catch (error) {
      ctx.logger?.error?.('dsh-qwenwork-connect: LLM adapter registration failed', error);
    }
  }

  ctx.inject(['credentials'], () => {
    if (skipInitialCredentialsReady) {
      skipInitialCredentialsReady = false;
      return;
    }
    for (const runtime of runtimes.values()) {
      runtime.onCredentialsReady();
    }
  });

  ctx.inject(['webServer'], (webCtx) => {
    registerPluginRoutes(webCtx, {
      rootCtx: ctx,
      rawConfig: config,
      runtimes,
      onModelsChanged: publishModelsChanged,
      billing: {
        turnHistory: sessionTitleSync.turnHistory,
        billingIds: sessionTitleSync.billingIds,
      },
      logger: ctx.logger,
    });
  });

  if (runtimes.size > 0) {
    ctx.inject(['web'], (webCtx) => {
      registerQwenWorkWebSearch(webCtx, runtimes, ctx.logger);
    });
    ctx.inject(['sessionProjections'], (guardCtx) => {
      try {
        guardCtx.effect(
          () => installStallGuard(guardCtx, { rawConfig: config, providers, logger: ctx.logger }),
          'dsh-qwenwork-connect: stall-guard',
        );
      } catch (error) {
        ctx.logger?.warn?.('dsh-qwenwork-connect: stall-guard installation failed', error);
      }
    });
  }
}

export type { AttributionInput, BillingIds, TurnHistory, TurnSpan } from './billing-ledger.js';
export { attributeTurn, readTurnBilling } from './billing-ledger.js';
export {
  defaultSettingsSnapshot,
  nextSettingsRawConfig,
  readPluginConfig,
  SETTINGS_BOUNDS,
  settingsSnapshotOf,
  validateSettingsPatch,
} from './config.js';
export type { HostContext } from './dsh-services.js';
export { createPluginRoutesHandler } from './routes.js';
export type { StallProjectionState } from './stall-guard.js';
export {
  createQwenWorkWebSearchProvider,
  QWENWORK_WEB_SEARCH_PROVIDER_ID,
} from './web-search-provider.js';
export { DshCredentialStore, installStallGuard, QwenWorkLlmAdapter, SiteRuntime };
