/**
 * DSH Host plugin entry point for dsh-qwenwork-connect (v2.0.0).
 *
 * Registers:
 * - Per-site SiteRuntime instances (cn & intl, pure QwenWork 2.0.2 MaaS + chat-modes-v2)
 * - Native QwenWorkLlmAdapter (direct Anthropic Messages / OpenAI Chat / Responses streaming)
 * - Configurable provider directory entries
 * - Unified WebServer prefix routes (`/plugins/dsh-qwenwork-connect/*`)
 * - Session-projection-backed stall guard
 */

import type { LlmConfigurableProvider } from '@deepseek-ai/dsh-llm';
import { SiteRuntime } from '../runtime/site-runtime.js';
import { PLUGIN_CORDIS_NAME } from '../shared/contracts.js';
import type { SiteId } from '../shared/sites.js';
import { QwenWorkLlmAdapter } from './adapter.js';
import { registerQwenWorkCommand } from './commands.js';
import { Config, readPluginConfig } from './config.js';
import { DshCredentialStore } from './dsh-credential-store.js';
import type {
  HostContext,
  OptionalAttachmentsService,
  OptionalCredentialsService,
  OptionalFsService,
} from './dsh-services.js';
import { registerPluginRoutes } from './routes.js';
import { installStallGuard } from './stall-guard.js';
import { DebugTracer } from './trace.js';
import { registerQwenWorkWebSearch } from './web-search-provider.js';

export const name = PLUGIN_CORDIS_NAME;
export const inject = ['llm'] as const;
export { Config };

export function apply(ctx: HostContext, config?: unknown): void {
  const initialConfig = readPluginConfig(config);

  const credentialStore = new DshCredentialStore(
    () => ctx.get?.<OptionalCredentialsService>('credentials'),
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
          (ctx as { emit?: (event: string, ...args: unknown[]) => void }).emit?.(
            'llm/models-updated',
            provider,
          );
        }
      }
    } catch (error) {
      ctx.logger?.warn?.('dsh-qwenwork-connect: 目录刷新通知失败', error);
    }
  };

  const settingsNs = ctx.fiber?.entry?.options?.id ?? name;
  let skipInitialCredentialsReady =
    ctx.get?.<OptionalCredentialsService>('credentials') !== undefined;

  const runtimes = new Map<SiteId, SiteRuntime>();
  for (const siteId of initialConfig.enabledSites) {
    try {
      const runtime = new SiteRuntime({
        siteId,
        store: credentialStore,
        rawConfig: config,
        logger: ctx.logger,
        onCatalogChanged: (changedSiteId) => publishModelsChanged(changedSiteId),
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

  ctx.effect(() => () => {
    for (const runtime of runtimes.values()) {
      try {
        runtime.dispose();
      } catch {
        /* ignore cleanup errors */
      }
    }
    runtimes.clear();
  }, 'dsh-qwenwork-connect: site runtimes');

  const providers = [...runtimes.values()].map((r) => r.site.provider);
  if (providers.length > 0) {
    try {
      const adapter = new QwenWorkLlmAdapter({
        runtimes,
        rawConfig: config,
        getAttachments: () => {
          const svc = ctx.get?.<OptionalAttachmentsService>('attachments');
          return svc !== undefined && typeof svc.readImageRequest === 'function' ? svc : undefined;
        },
        getFs: () => ctx.get?.<OptionalFsService>('fs'),
        tracer,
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
      ctx.effect(() => () => {
        directoryHandle = null;
        releaseAdapter();
        releaseDirectory();
      }, 'dsh-qwenwork-connect: llm adapter & directory');

      ctx.logger?.info?.(
        `dsh-qwenwork-connect v2: native MaaS LlmAdapter registered (${providers.join(', ')})`,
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
      onModelsChanged: (changedSiteId) => publishModelsChanged(changedSiteId),
      logger: ctx.logger,
    });
  });

  if (runtimes.size > 0) {
    ctx.inject(['web'], (webCtx) => {
      registerQwenWorkWebSearch(webCtx, runtimes, ctx.logger);
    });
    ctx.inject(['commands'], (cmdCtx) => {
      registerQwenWorkCommand(cmdCtx, {
        runtimes,
        onModelsChanged: (changedSiteId) => publishModelsChanged(changedSiteId),
        logger: ctx.logger,
      });
    });
  }

  if (providers.length > 0) {
    try {
      const disposeGuard = installStallGuard(ctx, {
        rawConfig: config,
        providers,
        logger: ctx.logger,
      });
      ctx.effect(() => disposeGuard, 'dsh-qwenwork-connect: stall-guard');
    } catch (error) {
      ctx.logger?.warn?.('dsh-qwenwork-connect: stall-guard installation failed', error);
    }
  }
}

export {
  QwenWorkLlmAdapter,
  SiteRuntime,
  DshCredentialStore,
  installStallGuard,
};
export { createPluginRoutesHandler } from './routes.js';
export {
  QWENWORK_WEB_SEARCH_PROVIDER_ID,
  createQwenWorkWebSearchProvider,
} from './web-search-provider.js';
export {
  QWENWORK_COMMAND_NAME,
  createQwenWorkCommand,
} from './commands.js';
export {
  SETTINGS_BOUNDS,
  defaultSettingsSnapshot,
  nextSettingsRawConfig,
  readPluginConfig,
  settingsSnapshotOf,
  validateSettingsPatch,
} from './config.js';
