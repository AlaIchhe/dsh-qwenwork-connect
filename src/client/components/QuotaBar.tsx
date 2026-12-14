import {
  QuotaProgressBar,
  type QuotaSegment,
  resolveQuotaTone,
  SegmentedQuotaBar,
} from 'dsh-provider-ui';
import type { SiteStatusResponse } from '../../shared/contracts.js';
import { quotaView } from '../display.js';
import { formatNumber, type TranslateFn } from '../i18n.js';
import { Caption, DividedBlock } from './Layout.js';

export function QuotaBar(props: { readonly status: SiteStatusResponse; readonly t: TranslateFn }) {
  const { status, t } = props;
  const { wallets, nextResetAt } = status;
  const { remaining, total, percent, usedPercent } = quotaView(status);
  const hasRemaining = remaining !== undefined;
  const rightLabel =
    percent === undefined
      ? ''
      : t(hasRemaining && total === undefined ? 'peakLevel' : 'percentRemaining', { percent });

  const detailText = hasRemaining
    ? total !== undefined
      ? t('exactRemaining', { remain: formatNumber(remaining), size: formatNumber(total) })
      : t('creditBalance', { value: formatNumber(remaining) })
    : usedPercent !== undefined
      ? t('percentUsed', { percent: usedPercent })
      : '';

  const daily = wallets?.dailyBalance ?? 0;
  const monthly = wallets?.monthlyBalance ?? 0;
  const longterm = wallets?.longtermBalance ?? 0;
  const hasWalletBuckets = wallets !== undefined && (daily > 0 || monthly > 0 || longterm > 0);

  const walletSegments: QuotaSegment[] = hasWalletBuckets
    ? [
        {
          id: 'daily',
          label: t('walletDaily'),
          value: daily,
          tone: 'ok',
          valueText: formatNumber(daily),
        },
        {
          id: 'monthly',
          label: t('walletMonthly'),
          value: monthly,
          tone: 'brand',
          valueText: formatNumber(monthly),
        },
        {
          id: 'longterm',
          label: t('walletLongterm'),
          value: longterm,
          tone: 'default',
          valueText: formatNumber(longterm),
        },
      ]
    : [];

  return (
    <DividedBlock gap={8}>
      <QuotaProgressBar
        size="sm"
        label={t('credits')}
        valueText={rightLabel || (hasRemaining ? formatNumber(remaining) : '—')}
        subtitle={detailText !== '' ? detailText : undefined}
        percent={percent ?? null}
        tone={percent !== undefined ? resolveQuotaTone(percent) : 'ok'}
      />
      {hasWalletBuckets ? (
        <SegmentedQuotaBar label={t('walletsHeading')} segments={walletSegments} showLegend />
      ) : null}
      {nextResetAt ? <Caption>{t('nextResetAt', { time: nextResetAt })}</Caption> : null}
    </DividedBlock>
  );
}
