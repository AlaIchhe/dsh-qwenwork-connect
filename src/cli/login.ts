/**
 * Headless CLI for QwenWork 2.0.2 login (Device Flow / PAT), logout, status,
 * multi-identity switching, and gateway/MaaS ping diagnostics.
 */

import {
  FileCredentialStore,
  resolveSiteCredentialPath,
} from '../protocol/auth/credentials.js';
import { startDeviceLogin } from '../protocol/auth/device-flow.js';
import { redactSecrets } from '../protocol/errors.js';
import { SiteRuntime } from '../runtime/site-runtime.js';
import {
  SITE_CN,
  SITE_IDS,
  isKnownSite,
  normalizeSiteId,
  siteOf,
} from '../shared/sites.js';

const args = process.argv.slice(2);
const command = args[0] ?? 'login';

function readFlag(name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  return typeof value === 'string' && !value.startsWith('--') ? value : undefined;
}

if (command === '--help' || command === 'help' || command === '-h') {
  console.log(
    [
      '用法: dsh-qwenwork-connect <login|logout|status|identities|switch|ping> [选项]',
      '',
      '命令:',
      '  login       Device Flow 浏览器登录，或配合 --pat <token> 无头登录',
      '  logout      删除本机凭据退出登录',
      '  status      查看账号、套餐、三桶积分与 chat-modes-v2 模型数',
      '  identities  列出当前账号关联的个人/企业身份',
      '  switch      切换当前身份（--target c | --target biz --team <teamId>）',
      '  ping        探测网关 /algo/api/v1/ping 延迟与 MaaS 会话签发状态',
      '',
      '通用选项:',
      '  --site <cn|intl>     选择站点（默认 cn）',
      '  --credential <path>  覆盖凭据文件路径',
    ].join('\n'),
  );
  process.exit(0);
}

const VALID_COMMANDS = new Set(['login', 'logout', 'status', 'identities', 'switch', 'ping']);
if (!VALID_COMMANDS.has(command)) {
  console.error(`未知命令: ${command}（可用: ${[...VALID_COMMANDS].join(' / ')}）`);
  process.exit(1);
}

const rawSite = readFlag('--site');
if (rawSite !== undefined && !isKnownSite(rawSite)) {
  console.error(`未知站点: ${rawSite}（可用: ${SITE_IDS.join(' / ')}）`);
  process.exit(1);
}

const siteId = normalizeSiteId(rawSite, SITE_CN);
const site = siteOf(siteId);
const credentialPath = resolveSiteCredentialPath(siteId, readFlag('--credential'));
const store = new FileCredentialStore({ pathForSite: () => credentialPath });
const runtime = new SiteRuntime({ siteId, store, rawConfig: {} });

try {
  if (command === 'logout') {
    const removed = await runtime.logout();
    console.log(
      removed
        ? `已退出登录（${site.label}），删除 ${credentialPath}`
        : `当前未登录（${site.label}，凭据文件不存在）`,
    );
    process.exit(0);
  }

  if (command === 'ping') {
    const res = await runtime.ping();
    console.log(`站点: ${site.label}（${res.gateway}）`);
    console.log(`网关探活: ${res.ok ? `OK (${res.gatewayLatencyMs} ms)` : `FAIL (${res.error ?? 'unknown'})`}`);
    console.log(
      `MaaS 会话: ${res.maasSessionReady ? `就绪 (${res.maasBaseUrl ?? '-'})` : '未就绪'}`,
    );
    process.exit(res.ok ? 0 : 1);
  }

  if (command === 'status') {
    const cred = await store.read(siteId);
    if (!cred) {
      console.log(`未登录（${site.label}，路径: ${credentialPath}）`);
      process.exit(0);
    }
    const [overview, models] = await Promise.all([
      runtime.fetchAccountOverviewCached(true),
      runtime.refreshCatalog(true),
    ]);
    console.log(`站点: ${site.label}（${site.gateway}）`);
    console.log(`账号: ${overview.user.name ?? overview.user.username ?? '(未知)'}`);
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
    process.exit(0);
  }

  if (command === 'identities') {
    const list = await runtime.listIdentities();
    if (list.length === 0) {
      console.log('未查询到可用身份。');
      process.exit(0);
    }
    for (const item of list) {
      const mark = item.current ? '*' : ' ';
      const org = item.target === 'biz' ? `${item.orgName ?? item.orgId} / team=${item.teamId}` : '个人版';
      console.log(`${mark} [${item.target}] ${item.username} (${org}) status=${item.status} plan=${item.hasActivePlan}`);
    }
    process.exit(0);
  }

  if (command === 'switch') {
    const target = readFlag('--target');
    if (target !== 'c' && target !== 'biz') {
      console.error('请指定 --target c 或 --target biz --team <teamId>');
      process.exit(1);
    }
    const teamId = readFlag('--team');
    const next = await runtime.switchIdentity({ target, teamId });
    console.log(
      `已切换身份: ${next.user.name ?? next.user.id}（target=${next.accountTarget}${
        next.user.organizationId ? `, org=${next.user.organizationId}` : ''
      }）`,
    );
    process.exit(0);
  }

  // login
  const pat = readFlag('--pat') ?? process.env.QWENWORK_PAT;
  if (pat && pat.trim() !== '') {
    const cred = await runtime.loginWithPat(pat);
    console.log(`PAT 登录成功，已写入 ${credentialPath}`);
    console.log(`账号: ${cred.user.name ?? cred.user.id ?? '(未知)'}`);
    console.log(`到期: ${cred.expiresAt ?? '(未知)'}`);
    process.exit(0);
  }

  console.log(`站点: ${site.label}（${site.gateway}）\n`);
  console.log('打开下面的链接，用已登录该站点的浏览器继续：\n');
  const result = await startDeviceLogin({
    siteId,
    store,
    onUrl: (url) => console.log(`${url}\n`),
  });
  console.log(`已写入 ${credentialPath}`);
  console.log(
    `账号: ${result.credential.user.name ?? '(未知)'}${
      result.credential.user.organizationId ? ` / 组织 ${result.credential.user.organizationId}` : ''
    }`,
  );
  console.log(`到期: ${result.credential.expiresAt ?? '(未知)'}`);
} catch (error) {
  console.error(`操作失败: ${redactSecrets(error)}`);
  process.exit(1);
} finally {
  runtime.dispose();
}
