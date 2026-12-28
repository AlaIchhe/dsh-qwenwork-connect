import { describeModel, formatBillingRate, formatContextWindow } from '../shared/catalog.js';
import type {
  CardModelItem,
  SiteAccountItem,
  SiteStatusResponse,
  WalletBreakdown,
} from '../shared/contracts.js';
import type { TranslateFn } from './i18n.js';

export type QuotaDisplayLike = Pick<
  SiteStatusResponse | SiteAccountItem,
  | 'remaining'
  | 'total'
  | 'usedPercentage'
  | 'creditBaseline'
  | 'wallets'
  | 'nextResetAt'
  | 'enterpriseQuota'
> & {
  readonly wallets?: WalletBreakdown;
};

function roundedPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function finite(value?: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** An observed peak is a display baseline, not a purchased quota. */
export function quotaView(status?: QuotaDisplayLike | null) {
  const remaining = finite(status?.remaining);
  const total = finite(status?.total);
  const used = finite(status?.usedPercentage);
  const hasRealTotal = total !== undefined && total > 0;
  const denominator = hasRealTotal ? total : finite(status?.creditBaseline);
  const percent =
    remaining !== undefined && denominator !== undefined && denominator > 0
      ? roundedPercent((remaining / denominator) * 100)
      : remaining === undefined && used !== undefined
        ? roundedPercent(100 - used)
        : undefined;
  return {
    remaining,
    total: hasRealTotal ? total : undefined,
    percent,
    usedPercent: used === undefined ? undefined : roundedPercent(used),
  };
}

export function modelMeta(model: CardModelItem, t: TranslateFn): string {
  const context = formatContextWindow(model.contextWindow);
  const rate = formatBillingRate(model.rate);
  // Host fallback descriptions already contain the metadata shown in the card.
  const fallback = describeModel({ ...model, billingRate: model.rate });
  return [
    context,
    model.supportsImages ? 'VL' : undefined,
    model.rate === 0 ? t('freeRate') : rate,
    model.description === fallback ? undefined : model.description,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function modelSpecs(model: CardModelItem, t: TranslateFn): string {
  const context = formatContextWindow(model.contextWindow);
  const rate = formatBillingRate(model.rate);
  return [
    context,
    model.supportsImages ? t('visionLabel') : undefined,
    model.rate === 0 ? t('freeRate') : rate,
  ]
    .filter(Boolean)
    .join(' · ');
}
