import {
  QuotaProgressBar,
  type QuotaSegment,
  resolveQuotaTone,
  SegmentedQuotaBar,
  Stack,
} from 'dsh-provider-ui';
import type { SiteStatusResponse } from '../../shared/contracts.js';
import { quotaView } from '../display.js';
import { formatNumber, type TranslateFn } from '../i18n.js';
import { Caption } from './Layout.js';

function formatResetTime(raw: string): string {
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function QuotaBar(props: { readonly status: SiteStatusResponse; readonly t: TranslateFn }) {
  const { status, t } = props;
  const { wallets, nextResetAt } = status;
  const { remaining, total, percent, usedPercent } = quotaView(status);
  const hasRemaining = remaining !== undefined;
  const hasTotal = total !== undefined;
  const valueText = hasRemaining
    ? hasTotal && percent !== undefined
      ? t('percentRemaining', { percent })
      : formatNumber(remaining)
    : percent !== undefined
      ? t('percentRemaining', { percent })
      : '—';

  const detailText =
    hasRemaining && hasTotal
      ? `${formatNumber(remaining)} / ${formatNumber(total)}`
      : !hasRemaining && percent === undefined && usedPercent !== undefined
        ? t('percentUsed', { percent: usedPercent })
        : '';

  const daily = wallets?.dailyBalance ?? 0;
  const monthly = wallets?.monthlyBalance ?? 0;
  const longterm = wallets?.longtermBalance ?? 0;
  const walletSegments: QuotaSegment[] = [
    ...(daily > 0
      ? [
          {
            id: 'daily',
            label: t('walletDaily'),
            value: daily,
            tone: 'ok' as const,
            valueText: formatNumber(daily),
          },
        ]
      : []),
    ...(monthly > 0
      ? [
          {
            id: 'monthly',
            label: t('walletMonthly'),
            value: monthly,
            tone: 'brand' as const,
            valueText: formatNumber(monthly),
          },
        ]
      : []),
    ...(longterm > 0
      ? [
          {
            id: 'longterm',
            label: t('walletLongterm'),
            value: longterm,
            tone: 'default' as const,
            valueText: formatNumber(longterm),
          },
        ]
      : []),
  ];

  return (
    <Stack gap="10px">
      <QuotaProgressBar
        size="sm"
        label={t('credits')}
        valueText={valueText}
        subtitle={detailText !== '' ? detailText : undefined}
        percent={percent ?? null}
        tone={percent !== undefined ? resolveQuotaTone(percent) : 'idle'}
      />
      {walletSegments.length >= 2 ? (
        <SegmentedQuotaBar label={t('walletsHeading')} segments={walletSegments} showLegend />
      ) : null}
      {nextResetAt ? (
        <Caption>{t('nextResetAt', { time: formatResetTime(nextResetAt) })}</Caption>
      ) : null}
    </Stack>
  );
}
