/**
 * Headless CLI for QwenWork login (Device Flow / PAT), logout, status,
 * multi-identity switching, and gateway/MaaS ping diagnostics.
 * Routes every network flow through `SiteRuntime` so VPC TLS, credential
 * serialization, and enterprise `teamId` backfill stay consistent with DSH Host.
 */

import { parseArgs } from 'node:util';
import { FileCredentialStore, resolveSiteCredentialPath } from '../protocol/auth/credentials.js';
import { redactSecrets } from '../protocol/errors.js';
import { SiteRuntime } from '../runtime/site-runtime.js';
import { isKnownSite, normalizeSiteId, SITE_CN, SITE_IDS, siteOf } from '../shared/sites.js';

const VALID_COMMANDS = new Set(['login', 'logout', 'status', 'identities', 'switch', 'ping']);

function emitJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

async function main([command = 'login', ...args]: string[]): Promise<number> {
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
        '  --ca-cert <path>     指定企业 VPC 自签根证书（PEM）',
        '  --insecure-tls       受控内网下跳过 TLS 证书校验',
        '  --json               以 JSON 格式输出结构化结果',
      ].join('\n'),
    );
    return 0;
  }

  if (!VALID_COMMANDS.has(command)) {
    console.error(`未知命令: ${command}（可用: ${[...VALID_COMMANDS].join(' / ')}）`);
    return 1;
  }

  const { values: flags } = parseArgs({
    args,
    options: {
      site: { type: 'string' },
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

  try {
    if (command === 'logout') {
      const removed = await runtime.logout();
      if (jsonOutput) {
        emitJson({ ok: true, siteId, removed, credentialPath });
      } else {
        console.log(
          removed
            ? `已退出登录（${site.label}），删除 ${credentialPath}`
            : `当前未登录（${site.label}，凭据文件不存在）`,
        );
      }
      return 0;
    }

    if (command === 'ping') {
      const res = await runtime.ping();
      if (jsonOutput) {
        emitJson(res);
      } else {
        console.log(`站点: ${site.label}（${res.gateway}）`);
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
      const cred = await store.read(siteId);
      if (!cred) {
        if (jsonOutput) {
          emitJson({ status: 'signed-out', siteId, siteLabel: site.label, credentialPath });
        } else {
          console.log(`未登录（${site.label}，路径: ${credentialPath}）`);
        }
        return 0;
      }
      const [overview, models] = await Promise.all([
        runtime.fetchAccountOverviewCached(true),
        runtime.refreshCatalog(true),
      ]);
      if (jsonOutput) {
        emitJson({
          status: 'signed-in',
          siteId,
          siteLabel: site.label,
          gateway: site.gateway,
          credentialPath,
          overview,
          modelCount: models.length,
        });
        return 0;
      }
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
      return 0;
    }

    if (command === 'identities') {
      const list = await runtime.listIdentities();
      if (jsonOutput) {
        emitJson({ siteId, identities: list });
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
      const teamId = flags.team;
      const next = await runtime.switchIdentity({ target, teamId });
      if (jsonOutput) {
        emitJson({
          ok: true,
          siteId,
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
    const pat = flags.pat ?? process.env.QWENWORK_PAT;
    if (pat && pat.trim() !== '') {
      const cred = await runtime.loginWithPat(pat);
      if (jsonOutput) {
        emitJson({
          ok: true,
          method: 'pat',
          siteId,
          credentialPath,
          accountTarget: cred.accountTarget,
          user: cred.user,
          expiresAt: cred.expiresAt,
        });
      } else {
        console.log(`PAT 登录成功，已写入 ${credentialPath}`);
        console.log(`账号: ${cred.user.name ?? cred.user.id ?? '(未知)'}`);
        console.log(`到期: ${cred.expiresAt ?? '(未知)'}`);
      }
      return 0;
    }

    if (!jsonOutput) {
      console.log(`站点: ${site.label}（${site.gateway}）\n`);
      console.log('打开下面的链接，用已登录该站点的浏览器继续：\n');
    }
    const result = await runtime.loginWithDeviceFlow({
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
        credentialPath,
        accountTarget: result.credential.accountTarget,
        user: result.credential.user,
        expiresAt: result.credential.expiresAt,
      });
    } else {
      console.log(`已写入 ${credentialPath}`);
      console.log(
        `账号: ${result.credential.user.name ?? '(未知)'}${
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
