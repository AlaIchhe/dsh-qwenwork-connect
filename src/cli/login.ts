/**
 * Headless CLI for QwenWork login (Device Flow / PAT), multi-account management,
 * logout, status, multi-identity switching, and gateway/MaaS ping diagnostics.
 * Routes every network flow through `SiteRuntime` so VPC TLS, credential
 * serialization, and enterprise `teamId` backfill stay consistent with DSH Host.
 */

import { parseArgs } from 'node:util';
import {
  activeAccountOf,
  FileCredentialStore,
  findAccountInVault,
  resolveSiteCredentialPath,
} from '../protocol/auth/credentials.js';
import { redactSecrets } from '../protocol/errors.js';
import { SiteRuntime } from '../runtime/site-runtime.js';
import { isKnownSite, normalizeSiteId, SITE_CN, SITE_IDS, siteOf } from '../shared/sites.js';

const VALID_COMMANDS = new Set([
  'login',
  'logout',
  'status',
  'accounts',
  'identities',
  'switch',
  'ping',
]);

function emitJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

async function main([command = 'login', ...args]: string[]): Promise<number> {
  if (command === '--help' || command === 'help' || command === '-h') {
    console.log(
      [
        '用法: dsh-qwenwork-connect <login|logout|status|accounts|identities|switch|ping> [选项]',
        '',
        '命令:',
        '  login       Device Flow 浏览器登录，或配合 --pat <token> 无头登录（支持同站追加多账号）',
        '  logout      退出指定或当前活动账号（不再清空同站其他账号）',
        '  status      查看账号、套餐、三桶积分与 chat-modes-v2 模型数',
        '  accounts    管理同站已保存账号: list | use <id|alias> | rename <id|alias> <alias> | remove <id|alias>',
        '  identities  列出指定/当前账号关联的个人/企业身份',
        '  switch      切换指定/当前账号的个人/企业身份（--target c | --target biz --team <teamId>）',
        '  ping        探测网关 /algo/api/v1/ping 延迟与 MaaS 会话签发状态',
        '',
        '通用选项:',
        '  --site <cn|intl>         选择站点（默认 cn）',
        '  --account <id|alias>     指定同站已保存账号 ID 或别名（默认当前活动账号）',
        '  --alias <name>           登录时为账号设置备注别名',
        '  --credential <path>      覆盖凭据文件路径（自动兼容旧单账号 v3 与多账号 v4 文件）',
        '  --ca-cert <path>         指定企业 VPC 自签根证书（PEM）',
        '  --insecure-tls           受控内网下跳过 TLS 证书校验',
        '  --json                   以 JSON 格式输出结构化结果',
      ].join('\n'),
    );
    return 0;
  }

  if (!VALID_COMMANDS.has(command)) {
    console.error(`未知命令: ${command}（可用: ${[...VALID_COMMANDS].join(' / ')}）`);
    return 1;
  }

  const { values: flags, positionals } = parseArgs({
    args,
    allowPositionals: command === 'accounts',
    options: {
      site: { type: 'string' },
      account: { type: 'string' },
      alias: { type: 'string' },
      credential: { type: 'string' },
      target: { type: 'string' },
      team: { type: 'string' },
      pat: { type: 'string' },
      'ca-cert': { type: 'string' },
      'insecure-tls': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });

  const jsonOutput = flags.json === true;
  const rawSite = flags.site;
  if (rawSite !== undefined && !isKnownSite(rawSite)) {
    console.error(`未知站点: ${rawSite}（可用: ${SITE_IDS.join(' / ')}）`);
    return 1;
  }

  const siteId = normalizeSiteId(rawSite, SITE_CN);
  const site = siteOf(siteId);
  const credentialPath = resolveSiteCredentialPath(siteId, flags.credential);
  const store = new FileCredentialStore({ pathForSite: () => credentialPath });
  const caCertPath = flags['ca-cert'] ?? process.env.QWENWORK_VPC_CA_CERT ?? '';
  const insecureTls =
    flags['insecure-tls'] === true || process.env.QWENWORK_VPC_INSECURE_TLS === '1';

  const runtime = new SiteRuntime({
    siteId,
    store,
    rawConfig: {
      vpc: {
        caCertPath,
        insecureTls,
      },
    },
  });

  const resolveSelectedAccountId = async (
    selector: string | undefined,
  ): Promise<string | undefined> => {
    if (selector === undefined) return undefined;
    const trimmed = selector.trim();
    if (trimmed === '') {
      throw new Error('请提供有效的 --account 账号 ID 或别名。');
    }
    const found = await runtime.resolveAccountId(trimmed);
    if (found === undefined) {
      throw new Error(`未在 ${site.label} 找到账号 "${trimmed}"。`);
    }
    return found;
  };

  try {
    if (command === 'accounts') {
      const subcommand = positionals[0] ?? 'list';
      if (subcommand === 'list') {
        const vault = await store.readVault(siteId);
        const accounts = (vault?.accounts ?? []).map((entry) => ({
          id: entry.id,
          ...(entry.alias !== undefined ? { alias: entry.alias } : {}),
          active: entry.id === vault?.activeAccountId,
          accountTarget: entry.credential.accountTarget,
          loginMethod: entry.credential.loginMethod,
          user: entry.credential.user,
          createdAt: entry.createdAt,
        }));
        if (jsonOutput) {
          emitJson({
            siteId,
            siteLabel: site.label,
            credentialPath,
            activeAccountId: vault?.activeAccountId ?? null,
            accounts,
          });
          return 0;
        }
        if (accounts.length === 0) {
          console.log(`未保存任何账号（${site.label}，路径: ${credentialPath}）`);
          return 0;
        }
        for (const item of accounts) {
          const mark = item.active ? '*' : ' ';
          const label = item.alias ? `${item.alias} (${item.id})` : item.id;
          const user = item.user.name ?? item.user.username ?? item.user.email ?? '(未知)';
          console.log(`${mark} ${label}  ${user} [${item.accountTarget}]`);
        }
        return 0;
      }

      if (subcommand === 'use') {
        const selector = positionals[1] ?? flags.account;
        if (!selector) {
          console.error('用法: dsh-qwenwork-connect accounts use <id|alias>');
          return 1;
        }
        const targetId = await resolveSelectedAccountId(selector);
        const res = await runtime.activateAccount(targetId!);
        if (jsonOutput) {
          emitJson({ ok: true, siteId, activeAccountId: res.activeAccountId, credentialPath });
        } else {
          console.log(`已切换 ${site.label} 当前账号: ${res.activeAccountId}`);
        }
        return 0;
      }

      if (subcommand === 'rename') {
        const selector = positionals[1] ?? flags.account;
        const nextAlias = positionals[2] ?? flags.alias ?? '';
        if (!selector) {
          console.error('用法: dsh-qwenwork-connect accounts rename <id|alias> [newAlias]');
          return 1;
        }
        const targetId = await resolveSelectedAccountId(selector);
        const res = await runtime.renameAccount(targetId!, nextAlias);
        if (jsonOutput) {
          emitJson({
            ok: true,
            siteId,
            accountId: res.accountId,
            ...(res.alias !== undefined ? { alias: res.alias } : {}),
            credentialPath,
          });
        } else {
          console.log(
            res.alias
              ? `已更新账号 ${res.accountId} 备注: ${res.alias}`
              : `已清除账号 ${res.accountId} 备注`,
          );
        }
        return 0;
      }

      if (subcommand === 'remove') {
        const selector = positionals[1] ?? flags.account;
        if (!selector) {
          console.error('用法: dsh-qwenwork-connect accounts remove <id|alias>');
          return 1;
        }
        const targetId = await resolveSelectedAccountId(selector);
        const res = await runtime.removeAccount(targetId!);
        if (jsonOutput) {
          emitJson({ ok: true, siteId, ...res, credentialPath });
        } else {
          console.log(`已移除账号 ${res.removedId}（${site.label}）`);
        }
        return 0;
      }

      console.error(`未知 accounts 子命令: ${subcommand}（可用: list / use / rename / remove）`);
      return 1;
    }

    if (command === 'logout') {
      const targetId = await resolveSelectedAccountId(flags.account);
      const res = await runtime.removeAccount(targetId);
      if (jsonOutput) {
        emitJson({
          ok: true,
          siteId,
          removed: res.removed,
          ...(res.removedId !== null ? { removedId: res.removedId } : {}),
          ...(res.activeAccountId !== null ? { activeAccountId: res.activeAccountId } : {}),
          credentialPath,
        });
      } else {
        console.log(
          res.removed
            ? `已退出账号 ${res.removedId}（${site.label}），凭据路径 ${credentialPath}`
            : `当前未登录（${site.label}，凭据文件不存在）`,
        );
      }
      return 0;
    }

    if (command === 'ping') {
      const targetId = await resolveSelectedAccountId(flags.account);
      const res = await runtime.ping(undefined, targetId);
      if (jsonOutput) {
        emitJson(res);
      } else {
        console.log(`站点: ${site.label}（${res.gateway}）`);
        if (res.accountId) console.log(`账号 ID: ${res.accountId}`);
        console.log(
          `网关探活: ${res.ok ? `OK (${res.gatewayLatencyMs} ms)` : `FAIL (${res.error ?? 'unknown'})`}`,
        );
        console.log(
          `MaaS 会话: ${res.maasSessionReady ? `就绪 (${res.maasBaseUrl ?? '-'})` : '未就绪'}`,
        );
      }
      return res.ok ? 0 : 1;
    }

    if (command === 'status') {
      const vault = await store.readVault(siteId);
      const selected = flags.account
        ? findAccountInVault(vault, flags.account)
        : activeAccountOf(vault);
      if (flags.account && !selected) {
        console.error(`未在 ${site.label} 找到账号 "${flags.account}"。`);
        return 1;
      }
      if (!selected) {
        if (jsonOutput) {
          emitJson({ status: 'signed-out', siteId, siteLabel: site.label, credentialPath });
        } else {
          console.log(`未登录（${site.label}，路径: ${credentialPath}）`);
        }
        return 0;
      }
      const [overview, models] = await Promise.all([
        runtime.fetchAccountOverviewCached(true, selected.id),
        runtime.refreshCatalog(true, selected.id),
      ]);
      if (jsonOutput) {
        emitJson({
          status: 'signed-in',
          siteId,
          siteLabel: site.label,
          accountId: selected.id,
          ...(selected.alias !== undefined ? { alias: selected.alias } : {}),
          accountCount: vault?.accounts.length ?? 1,
          gateway: site.gateway,
          credentialPath,
          overview,
          modelCount: models.length,
        });
        return 0;
      }
      console.log(`站点: ${site.label}（${site.gateway}）`);
      console.log(
        `账号: ${selected.alias ? `${selected.alias} · ` : ''}${overview.user.name ?? overview.user.username ?? '(未知)'} (${selected.id})`,
      );
      if (overview.user.organizationName) console.log(`组织: ${overview.user.organizationName}`);
      if (overview.plan.name) console.log(`套餐: ${overview.plan.name}`);
      if (overview.quota.remaining !== null) {
        console.log(
          `剩余积分: ${overview.quota.remaining}${overview.quota.total ? ` / ${overview.quota.total}` : ''}`,
        );
      }
      const w = overview.wallets;
      if (w.dailyBalance !== null || w.monthlyBalance !== null || w.longtermBalance !== null) {
        console.log(
          `钱包分桶: 每日 ${w.dailyBalance ?? 0} / 每月 ${w.monthlyBalance ?? 0} / 长期 ${w.longtermBalance ?? 0}`,
        );
      }
      if (overview.quota.nextResetAt) console.log(`下次额度重置: ${overview.quota.nextResetAt}`);
      console.log(`可用模型: ${models.length} 个（chat-modes-v2）`);
      return 0;
    }

    if (command === 'identities') {
      const targetId = await resolveSelectedAccountId(flags.account);
      const list = await runtime.listIdentities(undefined, targetId);
      if (jsonOutput) {
        emitJson({
          siteId,
          ...(targetId !== undefined ? { accountId: targetId } : {}),
          identities: list,
        });
        return 0;
      }
      if (list.length === 0) {
        console.log('未查询到可用身份。');
        return 0;
      }
      for (const item of list) {
        const mark = item.current ? '*' : ' ';
        const org =
          item.target === 'biz' ? `${item.orgName ?? item.orgId} / team=${item.teamId}` : '个人版';
        console.log(
          `${mark} [${item.target}] ${item.username} (${org}) status=${item.status} plan=${item.hasActivePlan}`,
        );
      }
      return 0;
    }

    if (command === 'switch') {
      const target = flags.target;
      if (target !== 'c' && (target !== 'biz' || !flags.team?.trim())) {
        console.error('请指定 --target c 或 --target biz --team <teamId>');
        return 1;
      }
      const targetId = await resolveSelectedAccountId(flags.account);
      const teamId = flags.team;
      const next = await runtime.switchIdentity({ target, teamId }, undefined, targetId);
      if (jsonOutput) {
        emitJson({
          ok: true,
          siteId,
          ...(targetId !== undefined ? { accountId: targetId } : {}),
          accountTarget: next.accountTarget,
          user: next.user,
          expiresAt: next.expiresAt,
        });
      } else {
        console.log(
          `已切换身份: ${next.user.name ?? next.user.id}（target=${next.accountTarget}${
            next.user.organizationId ? `, org=${next.user.organizationId}` : ''
          }）`,
        );
      }
      return 0;
    }

    // login
    const reloginAccountId = flags.account
      ? await resolveSelectedAccountId(flags.account)
      : undefined;
    const loginMode = reloginAccountId ? ('relogin' as const) : ('add' as const);
    const pat = flags.pat ?? process.env.QWENWORK_PAT;
    if (pat && pat.trim() !== '') {
      const cred = await runtime.loginWithPat(pat, {
        mode: loginMode,
        ...(reloginAccountId ? { accountId: reloginAccountId } : {}),
        ...(flags.alias !== undefined ? { alias: flags.alias } : {}),
      });
      const resolvedId = reloginAccountId ?? runtime.activeAccountId();
      if (jsonOutput) {
        emitJson({
          ok: true,
          method: 'pat',
          siteId,
          ...(resolvedId ? { accountId: resolvedId } : {}),
          credentialPath,
          accountTarget: cred.accountTarget,
          user: cred.user,
          expiresAt: cred.expiresAt,
        });
      } else {
        console.log(`PAT 登录成功，已写入 ${credentialPath}`);
        console.log(
          `账号: ${cred.user.name ?? cred.user.id ?? '(未知)'}${resolvedId ? ` (${resolvedId})` : ''}`,
        );
        console.log(`到期: ${cred.expiresAt ?? '(未知)'}`);
      }
      return 0;
    }

    if (!jsonOutput) {
      console.log(`站点: ${site.label}（${site.gateway}）\n`);
      console.log('打开下面的链接，用已登录该站点的浏览器继续：\n');
    }
    const result = await runtime.loginWithDeviceFlow({
      mode: loginMode,
      ...(reloginAccountId ? { accountId: reloginAccountId } : {}),
      ...(flags.alias !== undefined ? { alias: flags.alias } : {}),
      onUrl: (url) => {
        if (jsonOutput) {
          console.error(url);
        } else {
          console.log(`${url}\n`);
        }
      },
    });
    if (jsonOutput) {
      emitJson({
        ok: true,
        method: 'device-flow',
        siteId,
        accountId: result.accountId,
        ...(result.alias !== undefined ? { alias: result.alias } : {}),
        credentialPath,
        accountTarget: result.credential.accountTarget,
        user: result.credential.user,
        expiresAt: result.credential.expiresAt,
      });
    } else {
      console.log(`已写入 ${credentialPath}`);
      console.log(
        `账号: ${result.credential.user.name ?? '(未知)'} (${result.accountId})${
          result.credential.user.organizationId
            ? ` / 组织 ${result.credential.user.organizationId}`
            : ''
        }`,
      );
      console.log(`到期: ${result.credential.expiresAt ?? '(未知)'}`);
    }
    return 0;
  } finally {
    runtime.dispose();
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(`操作失败: ${redactSecrets(error)}`);
  process.exitCode = 1;
}
