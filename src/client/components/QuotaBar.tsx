import {
  QuotaProgressBar,
  type QuotaSegment,
  resolveQuotaTone,
  SegmentedQuotaBar,
  Stack,
  Text,
} from 'dsh-provider-ui';
import { type QuotaDisplayLike, quotaView } from '../display.js';
import { formatNumber, type TranslateFn } from '../i18n.js';

function formatResetTime(raw: string): string {
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function QuotaBar(props: { readonly status: QuotaDisplayLike; readonly t: TranslateFn }) {
  const { status, t } = props;
  const { wallets, nextResetAt, enterpriseQuota: enterprise } = status;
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
  const walletSegments: QuotaSegment[] = (
    [
      ['daily', daily, 'ok', 'walletDaily'],
      ['monthly', monthly, 'brand', 'walletMonthly'],
      ['longterm', longterm, 'default', 'walletLongterm'],
    ] as const
  )
    .filter(([, value]) => value > 0)
    .map(([id, value, tone, labelKey]) => ({
      id,
      label: t(labelKey),
      value,
      tone,
      valueText: formatNumber(value),
    }));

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
      {enterprise?.exceeded ||
      enterprise?.organizationStatus === 'exhausted' ||
      enterprise?.organizationStatus === 'limited' ? (
        <Text as="div" size="xs" tone="warn">
          {enterprise.organizationStatus === 'exhausted'
            ? t('orgExhausted')
            : enterprise.exceeded
              ? t('quotaExceeded')
              : t('orgLimited', { amount: formatNumber(enterprise.organizationRemaining!) })}
        </Text>
      ) : null}
      {enterprise?.addOnRemaining != null ? (
        <Text as="div" size="xs" tone="muted">
          {t('addOnRemaining', { amount: formatNumber(enterprise.addOnRemaining) })}
        </Text>
      ) : null}
      {enterprise?.sharedRemaining != null ? (
        <Text as="div" size="xs" tone="muted">
          {t('sharedRemaining', { amount: formatNumber(enterprise.sharedRemaining) })}
        </Text>
      ) : null}
      {nextResetAt ? (
        <Text as="div" size="xs" tone="muted">
          {t('nextResetAt', { time: formatResetTime(nextResetAt) })}
        </Text>
      ) : null}
    </Stack>
  );
}
