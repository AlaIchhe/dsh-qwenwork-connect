import { KeyValueRow, QuotaProgressBar, resolveQuotaTone } from 'dsh-provider-ui';
import type { WalletBreakdown } from '../../shared/contracts.js';
import { formatNumber, type TranslateFn } from '../i18n.js';

export function QuotaBar(props: {
  readonly remaining?: number;
  readonly total?: number;
  readonly usedPercentage?: number;
  readonly baseline?: number;
  readonly wallets?: WalletBreakdown;
  readonly nextResetAt?: string;
  readonly t: TranslateFn;
}) {
  const { remaining, total, usedPercentage, baseline, wallets, nextResetAt, t } = props;
  const hasRemaining = typeof remaining === 'number' && Number.isFinite(remaining);
  const hasUsedPct = typeof usedPercentage === 'number' && Number.isFinite(usedPercentage);
  const hasRealTotal = typeof total === 'number' && total > 0;
  const denom = hasRealTotal ? total : typeof baseline === 'number' && baseline > 0 ? baseline : undefined;
  const percent =
    hasRemaining && denom !== undefined
      ? Math.max(0, Math.min(100, Math.round((remaining / denom) * 100)))
      : !hasRemaining && hasUsedPct
        ? Math.max(0, Math.min(100, Math.round(100 - usedPercentage)))
        : undefined;
  const roundedUsedPct = hasUsedPct ? Math.max(0, Math.min(100, Math.round(usedPercentage))) : undefined;

  const rightLabel =
    hasRemaining
      ? hasRealTotal && percent !== undefined
        ? t('percentRemaining', { percent })
        : percent !== undefined
          ? t('peakLevel', { percent })
          : ''
      : percent !== undefined
        ? t('percentRemaining', { percent })
        : '';

  const detailText = hasRemaining
    ? hasRealTotal
      ? t('exactRemaining', { remain: formatNumber(remaining), size: formatNumber(total!) })
      : t('creditBalance', { value: formatNumber(remaining) })
    : roundedUsedPct !== undefined
      ? t('percentUsed', { percent: roundedUsedPct })
      : '';

  const hasWalletBuckets =
    wallets !== undefined &&
    ((wallets.dailyBalance ?? 0) > 0 ||
      (wallets.monthlyBalance ?? 0) > 0 ||
      (wallets.longtermBalance ?? 0) > 0);

  return (
    <div style={{ display: 'grid', gap: 6, paddingTop: 6, borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.18))' }}>
      <KeyValueRow
        label={<strong>{t('credits')}</strong>}
        value={rightLabel || (hasRemaining ? formatNumber(remaining) : '—')}
      />
      {percent !== undefined ? (
        <QuotaProgressBar
          pct={percent}
          tone={resolveQuotaTone(percent)}
          label={t('credits')}
        />
      ) : null}
      {detailText !== '' ? (
        <div className="dpui-field-desc" style={{ fontVariantNumeric: 'tabular-nums' }}>
          {detailText}
        </div>
      ) : null}
      {hasWalletBuckets && wallets !== undefined ? (
        <div className="dpui-field-desc" style={{ fontVariantNumeric: 'tabular-nums' }}>
          {t('walletsHeading')}: {t('walletDaily')} {formatNumber(wallets.dailyBalance ?? 0)} ·{' '}
          {t('walletMonthly')} {formatNumber(wallets.monthlyBalance ?? 0)} ·{' '}
          {t('walletLongterm')} {formatNumber(wallets.longtermBalance ?? 0)}
        </div>
      ) : null}
      {nextResetAt ? (
        <div className="dpui-field-desc">
          {t('nextResetAt', { time: nextResetAt })}
        </div>
      ) : null}
    </div>
  );
}
