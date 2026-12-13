/**
 * Registers the `/qwenwork` slash command into DSH's native `ctx.commands` registry
 * (`@deepseek-ai/dsh-commands`) for quick status, catalog refresh, and connectivity checks.
 */

import { redactSecrets } from '../protocol/errors.js';
import type { SiteRuntime } from '../runtime/site-runtime.js';
import { parseSiteId, type SiteId } from '../shared/sites.js';
import type {
  HostContext,
  LoggerLike,
  OptionalCommandDefinition,
  OptionalCommandResult,
  OptionalCommandsService,
} from './dsh-services.js';

export const QWENWORK_COMMAND_NAME = 'qwenwork';

const HELP_TEXT = [
  '用法：/qwenwork [status|refresh|ping|help] [cn|intl]',
  '  status  查看千问办公登录态、余额、三桶钱包与已加载模型数（默认）',
  '  refresh 强制刷新 chat-modes-v2 模型目录与账户概览',
  '  ping    探测网关与 MaaS 连通性',
].join('\n');

function formatCredits(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return Math.round(value).toLocaleString('en-US');
}

function targetSites(
  runtimes: ReadonlyMap<SiteId, SiteRuntime>,
  siteArg: string | undefined,
): SiteRuntime[] {
  if (siteArg !== undefined) {
    const parsed = parseSiteId(siteArg);
    if (parsed !== undefined) {
      const rt = runtimes.get(parsed);
      return rt !== undefined ? [rt] : [];
    }
  }
  return [...runtimes.values()];
}

export function createQwenWorkCommand(params: {
  readonly runtimes: ReadonlyMap<SiteId, SiteRuntime>;
  readonly onModelsChanged?: (siteId: SiteId) => void;
}): OptionalCommandDefinition {
  const { runtimes, onModelsChanged } = params;

  return {
    name: QWENWORK_COMMAND_NAME,
    description: '查看千问办公账号额度、刷新模型目录或探测 MaaS 连通性',
    input: { hint: '[status|refresh|ping|help] [cn|intl]' },
    async handler(invocation): Promise<OptionalCommandResult> {
      const tokens = invocation.rawInput.trim().split(/\s+/).filter(Boolean);
      let action = (tokens[0] ?? 'status').toLowerCase();
      let siteArg = tokens[1];

      if (parseSiteId(action) !== undefined) {
        siteArg = action;
        action = 'status';
      }

      if (action === 'help' || action === '-h' || action === '--help') {
        return { kind: 'success', text: HELP_TEXT };
      }

      const targets = targetSites(runtimes, siteArg);
      if (targets.length === 0) {
        return { kind: 'error', text: '未启用对应的千问办公站点。' };
      }

      if (action === 'ping') {
        const lines: string[] = [];
        for (const rt of targets) {
          const result = await rt.ping();
          const gw = `${result.gatewayLatencyMs}ms`;
          const maas = result.maasSessionReady
            ? `maas 就绪${result.maasBaseUrl ? ` (${result.maasBaseUrl})` : ''}`
            : 'maas 未就绪';
          const err = result.error ? ` · ${result.error}` : '';
          lines.push(`${rt.site.label}: ${result.ok ? 'OK' : 'DEGRADED'} · gateway ${gw} · ${maas}${err}`);
        }
        return { kind: 'success', text: lines.join('\n') };
      }

      if (action === 'refresh' || action === 'status') {
        const force = action === 'refresh';
        const lines: string[] = [];
        for (const rt of targets) {
          try {
            const st = await rt.buildStatusResponse(force);
            if (force) onModelsChanged?.(rt.siteId);
            if (st.status !== 'signed-in') {
              lines.push(`${rt.site.label}: 未登录`);
              continue;
            }
            const who = st.nickname ?? st.account ?? '已登录';
            const plan = st.tierName ? ` (${st.tierName})` : '';
            const credits =
              st.remaining !== undefined
                ? `余额 ${formatCredits(st.remaining)}${st.total !== undefined ? ` / ${formatCredits(st.total)}` : ''}`
                : st.usedPercentage !== undefined
                  ? `已用 ${st.usedPercentage}%`
                  : '余额暂不可用';
            const walletParts: string[] = [];
            if (st.wallets?.dailyBalance !== null && st.wallets?.dailyBalance !== undefined) {
              walletParts.push(`日 ${formatCredits(st.wallets.dailyBalance)}`);
            }
            if (st.wallets?.monthlyBalance !== null && st.wallets?.monthlyBalance !== undefined) {
              walletParts.push(`月 ${formatCredits(st.wallets.monthlyBalance)}`);
            }
            if (st.wallets?.longtermBalance !== null && st.wallets?.longtermBalance !== undefined) {
              walletParts.push(`长期 ${formatCredits(st.wallets.longtermBalance)}`);
            }
            const walletSuffix = walletParts.length > 0 ? ` [${walletParts.join(' · ')}]` : '';
            const models = st.models ?? [];
            const enabledCount = models.filter((m) => m.enabled).length;
            lines.push(
              `${rt.site.label}: ${who}${plan} · ${credits}${walletSuffix} · 模型 ${enabledCount}/${models.length}`,
            );
          } catch (error) {
            lines.push(`${rt.site.label}: 查询失败（${redactSecrets(error, 120)}）`);
          }
        }
        return { kind: 'success', text: lines.join('\n') };
      }

      return { kind: 'error', text: `未知子命令 "${action}"。\n${HELP_TEXT}` };
    },
  };
}

export function registerQwenWorkCommand(
  cmdCtx: HostContext,
  params: {
    readonly runtimes: ReadonlyMap<SiteId, SiteRuntime>;
    readonly onModelsChanged?: (siteId: SiteId) => void;
    readonly logger?: LoggerLike;
  },
): void {
  const commands = cmdCtx.get?.<OptionalCommandsService>('commands') ?? cmdCtx.commands;
  if (commands === undefined || typeof commands.register !== 'function') return;
  try {
    const dispose = commands.register(createQwenWorkCommand(params));
    cmdCtx.effect(() => dispose, 'dsh-qwenwork-connect: /qwenwork command');
  } catch (error) {
    params.logger?.warn?.('dsh-qwenwork-connect: /qwenwork command registration failed', error);
  }
}
