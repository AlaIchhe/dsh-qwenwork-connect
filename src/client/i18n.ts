import type { UiMessages } from 'dsh-provider-ui';
import { SITE_CN, type SiteId } from '../shared/sites.js';

export type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

export const zh: Record<string, string> = {
  title: '千问办公',
  siteCn: '国内版 .cn',
  siteIntl: '国际版 .ai',
  siteSwitchAria: '选择千问办公站点',
  accountHeading: '账号',
  notSignedIn: '未登录',
  statusUnavailable: '状态暂不可用',
  signedIn: '已登录',
  loading: '正在读取状态…',
  refresh: '刷新',
  refreshing: '刷新中…',
  login: '浏览器登录',
  signInAction: '登录',
  loggingIn: '等待授权…',
  loginHint: '跳转至浏览器完成登录',
  loginWaiting: '已打开授权页，等待你在浏览器里完成授权…',
  openAuthPage: '重新打开授权页',
  loginTimeout: '登录超时，请重试',
  loginFailed: '登录失败',
  patPlaceholder: '输入 Personal Access Token（PAT）',
  patLogin: 'PAT 登录',
  patLoggingIn: '正在验证…',
  logout: '退出登录',
  loggingOut: '正在退出…',
  logoutFailed: '退出登录失败',
  credits: '积分',
  creditsHeading: '额度',
  walletsHeading: '额度明细',
  walletDaily: '每日',
  walletMonthly: '每月',
  walletLongterm: '长期',
  nextResetAt: '下次重置：{time}',
  identitiesHeading: '多身份',
  identitiesRowTitle: '切换当前身份',
  identitiesEmpty: '暂无可切换的身份',
  loadIdentities: '加载身份列表',
  loadingIdentities: '正在读取…',
  identityPersonal: '个人版',
  identityCurrent: '当前',
  identityUnavailable: '不可用',
  identitySwitch: '切换',
  identitySwitching: '切换中…',
  identitySwitchFailed: '切换身份失败',
  requestFailed: '读取状态失败',
  percentRemaining: '剩余 {percent}%',
  percentUsed: '已用 {percent}%',
  toggleFailed: '模型开关保存失败',
  badgeDefault: '默认',
  visionLabel: '视觉',
  freeRate: '免费',
  creditsUnavailable: '未登录',
  creditsDegraded: '积分暂不可用',
  settingsHeading: '对话偏好',
  settingsContextTier: '上下文窗口档位',
  settingsContextTierHint: '调低可减少长对话积分消耗',
  settingsContextDefault: '模型默认',
  settingsStallGuard: '「只说不做」自动续跑',
  settingsStallGuardHint: '模型声明下一步却未调用工具时自动提醒继续',
  settingsBillingHeading: '账单记录',
  settingsBillingTitleSync: '同步会话名称',
  settingsBillingTitleSyncHint:
    '默认关闭。开启并保存即授权向千问办公发送 DSH 会话名称，包括自动标题、首条消息片段生成的回退标题及子智能体名称。两站共用，独立于账号数据共享设置。',
  settingsBillingMerge: '账单归集方式',
  settingsBillingMergeHint: '默认按 DSH 任务轮次归集，无法识别轮次时逐请求记录。',
  settingsBillingTurn: '按轮次',
  settingsBillingWindow: '固定窗口',
  settingsBillingWindowLength: '窗口时长',
  settingsBillingWindowHint:
    '同一计费会话在固定时间段内共用标识，可能合并不同轮次或拆分跨窗口的任务。',
  settingsBillingMergeOff: '不合并',
  settingsBillingMergeMinutes: '{minutes} 分钟',
  settingsBillingMergeHours: '{hours} 小时',
  privacyHeading: '账号隐私',
  privacyDataSharing: '数据共享',
  privacyDataSharingSwitch: '共享对话数据',
  privacyDataSharingHint:
    '开启后，你的提示词、上下文及使用数据将用于模型和产品改进；关闭后，数据仅用于提供更个性化的体验，不会用于模型训练和产品改进。设置从下一个任务开始生效。',
  privacyModePrivate: '隐私保护',
  privacyModeShared: '允许共享',
  privacyTeamManaged: '由企业管理员统一管控',
  privacySaveFailed: '更新数据共享策略失败',
  settingsSave: '保存设置',
  settingsSaving: '保存中…',
  settingsSaved: '设置已保存并生效',
  settingsSaveFailed: '保存设置失败',
  tabAccount: '账号与额度',
  tabModels: '模型',
  tabAdvanced: '高级设置',
  confirmLogout: '确认退出',
  confirm: '确认',
  close: '关闭',
  discard: '放弃修改',
  noModels: '暂无可用模型',
  noMatches: '未找到匹配的模型',
  searchModels: '搜索模型…',
  showSecret: '显示',
  hideSecret: '隐藏',
  clear: '清空',
  enabledLabel: '已启用',
  disabledLabel: '已禁用',
  staleLabel: '数据可能已过期',
  unsavedChanges: '有未保存的更改',
};

export const en: Record<string, string> = {
  title: 'QwenWork',
  siteCn: 'China (.cn)',
  siteIntl: 'Global (.ai)',
  siteSwitchAria: 'Select QwenWork site',
  accountHeading: 'Account',
  notSignedIn: 'Not signed in',
  statusUnavailable: 'Status unavailable',
  signedIn: 'Signed in',
  loading: 'Reading status…',
  refresh: 'Refresh',
  refreshing: 'Refreshing…',
  login: 'Browser Sign-in',
  signInAction: 'Sign in',
  loggingIn: 'Waiting for authorization…',
  loginHint: 'Sign in using your browser',
  loginWaiting: 'Authorization page opened; waiting for you to finish in the browser…',
  openAuthPage: 'Open sign-in page',
  loginTimeout: 'Sign-in timed out. Please try again.',
  loginFailed: 'Sign-in failed',
  patPlaceholder: 'Enter Personal Access Token (PAT)',
  patLogin: 'PAT Sign-in',
  patLoggingIn: 'Verifying…',
  logout: 'Sign out',
  loggingOut: 'Signing out…',
  logoutFailed: 'Sign-out failed',
  credits: 'Credits',
  creditsHeading: 'Quota',
  walletsHeading: 'Breakdown',
  walletDaily: 'Daily',
  walletMonthly: 'Monthly',
  walletLongterm: 'Long-term',
  nextResetAt: 'Next reset: {time}',
  identitiesHeading: 'Identities',
  identitiesRowTitle: 'Switch active identity',
  identitiesEmpty: 'No switchable identities found',
  loadIdentities: 'Load identities',
  loadingIdentities: 'Loading…',
  identityPersonal: 'Personal',
  identityCurrent: 'Current',
  identityUnavailable: 'Unavailable',
  identitySwitch: 'Switch',
  identitySwitching: 'Switching…',
  identitySwitchFailed: 'Failed to switch identity',
  requestFailed: 'Failed to load status',
  percentRemaining: '{percent}% remaining',
  percentUsed: '{percent}% used',
  toggleFailed: 'Failed to save the model switch',
  badgeDefault: 'Default',
  visionLabel: 'Vision',
  freeRate: 'Free',
  creditsUnavailable: 'Signed out',
  creditsDegraded: 'Quota unavailable',
  settingsHeading: 'Chat Preferences',
  settingsContextTier: 'Context window tier',
  settingsContextTierHint: 'Lower tiers reduce credit usage in long chats',
  settingsContextDefault: 'Model default',
  settingsStallGuard: 'Auto-continue on stall',
  settingsStallGuardHint:
    'Prompt the model to continue when it states a next step without calling tools',
  settingsBillingHeading: 'Billing records',
  settingsBillingTitleSync: 'Sync session names',
  settingsBillingTitleSyncHint:
    'Off by default. Enabling and saving authorizes sending DSH titles to QwenWork, including generated titles, fallback text from your first message, and subagent names. Applies to both sites independently of account data sharing.',
  settingsBillingMerge: 'Billing grouping',
  settingsBillingMergeHint:
    'Group by DSH turn by default. Requests without a known turn use separate IDs.',
  settingsBillingTurn: 'Per turn',
  settingsBillingWindow: 'Fixed window',
  settingsBillingWindowLength: 'Window length',
  settingsBillingWindowHint:
    'Requests in the same billing session share an ID within each fixed interval. This may combine turns or split a turn at a boundary.',
  settingsBillingMergeOff: 'Off',
  settingsBillingMergeMinutes: '{minutes} min',
  settingsBillingMergeHours: '{hours} h',
  privacyHeading: 'Account Privacy',
  privacyDataSharing: 'Data sharing',
  privacyDataSharingSwitch: 'Share conversations',
  privacyDataSharingHint:
    'When enabled, your prompts, context, and usage data are used to improve models and products. When disabled, your data is used only to provide a more personalized experience and is not used for model training or product improvement. Changes take effect from the next task.',
  privacyModePrivate: 'Private',
  privacyModeShared: 'Shared',
  privacyTeamManaged: 'Managed by organization admin',
  privacySaveFailed: 'Failed to update data sharing policy',
  settingsSave: 'Save settings',
  settingsSaving: 'Saving…',
  settingsSaved: 'Settings saved and applied',
  settingsSaveFailed: 'Failed to save settings',
  tabAccount: 'Account & Quota',
  tabModels: 'Models',
  tabAdvanced: 'Advanced',
  confirmLogout: 'Confirm sign out',
  confirm: 'Confirm',
  close: 'Close',
  discard: 'Discard',
  noModels: 'No models available',
  noMatches: 'No matching models',
  searchModels: 'Search models…',
  showSecret: 'Show',
  hideSecret: 'Hide',
  clear: 'Clear',
  enabledLabel: 'Enabled',
  disabledLabel: 'Disabled',
  staleLabel: 'Stale',
  unsavedChanges: 'Unsaved changes',
};

const fallbackTranslate: TranslateFn = (key, params) => {
  let text = zh[key] ?? en[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
};

let activeTranslator: TranslateFn | null = null;

export function setClientTranslator(translator: TranslateFn | null): void {
  activeTranslator = translator;
}

export function getClientTranslator(): TranslateFn {
  return activeTranslator ?? fallbackTranslate;
}

export function buildUiMessages(t: TranslateFn): Partial<UiMessages> {
  return {
    showSecret: t('showSecret'),
    hideSecret: t('hideSecret'),
    confirm: t('confirm'),
    close: t('close'),
    save: t('settingsSave'),
    discard: t('discard'),
    saving: t('settingsSaving'),
    unsavedChanges: t('unsavedChanges'),
    refresh: t('refresh'),
    refreshing: t('refreshing'),
    searchModels: t('searchModels'),
    noModels: t('noModels'),
    noMatches: t('noMatches'),
    clear: t('clear'),
    enabled: t('enabledLabel'),
    disabled: t('disabledLabel'),
    stale: t('staleLabel'),
    unavailable: t('creditsDegraded'),
  };
}

export function siteLabel(t: TranslateFn, siteId: SiteId): string {
  return siteId === SITE_CN ? t('siteCn') : t('siteIntl');
}

export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return Number.isInteger(value)
    ? value.toLocaleString()
    : value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}
