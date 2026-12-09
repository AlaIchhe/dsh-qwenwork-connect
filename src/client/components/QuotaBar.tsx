import { KeyValueRow, QuotaProgressBar, resolveQuotaTone } from 'dsh-provider-ui';
import { formatNumber, type TranslateFn } from '../i18n.js';

export function QuotaBar(props: {
  readonly remaining?: number;
  readonly total?: number;
  readonly usedPercentage?: number;
  readonly baseline?: number;
  readonly t: TranslateFn;
}) {
  const { remaining, total, usedPercentage, baseline, t } = props;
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
    </div>
  );
}
