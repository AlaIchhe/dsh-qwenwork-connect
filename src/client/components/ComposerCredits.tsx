import { useState } from 'react';
import {
  ComposerQuotaPill,
  resolveQuotaTone,
  type DocumentPortalComponent,
  type DocumentViewport,
} from 'dsh-provider-ui';
import type { SiteStatusResponse } from '../../shared/contracts.js';
import { siteIdOfProvider } from '../../shared/sites.js';
import { formatNumber, siteLabel, type TranslateFn } from '../i18n.js';
import { fetchSiteStatus, useSiteStatus } from '../store.js';
import { PerfSection } from './PerfSection.js';
import { QuotaBar } from './QuotaBar.js';

interface ModelSelectionProjection {
  readonly next?: { readonly provider?: string };
  readonly lastUsed?: { readonly provider?: string };
}

const useNoopPortal = (): DocumentPortalComponent | undefined => undefined;
const useNoopViewport = (): DocumentViewport | undefined => undefined;

export function ComposerCredits(props: {
  readonly t: TranslateFn;
  readonly useProjection?: (key: string) => ModelSelectionProjection | undefined;
  readonly useDocumentPortal?: () => DocumentPortalComponent;
  readonly useDocumentViewport?: () => DocumentViewport;
  readonly initialState?: SiteStatusResponse | null;
}) {
  const {
    t,
    useProjection,
    useDocumentPortal = useNoopPortal,
    useDocumentViewport = useNoopViewport,
    initialState,
  } = props;
  const projection = useProjection ? useProjection('modelSelection') : undefined;
  const DocumentPortal = useDocumentPortal();
  const viewport = useDocumentViewport();
  const provider = (projection?.next ?? projection?.lastUsed)?.provider;
  const activeSite = siteIdOfProvider(provider);
  const mine = activeSite !== undefined;
  const [refreshing, setRefreshing] = useState(false);

  const state = useSiteStatus(activeSite ?? 'cn', mine, {
    initialState,
    silentError: true,
  });

  if (!mine || activeSite === undefined) return null;

  const credits = state?.remaining;
  const total = state?.total;
  const usedPercentage = state?.usedPercentage;
  const denom =
    typeof total === 'number' && total > 0
      ? total
      : typeof state?.creditBaseline === 'number' && state.creditBaseline > 0
        ? state.creditBaseline
        : undefined;
  const hasNumber = typeof credits === 'number';
  const hasUsedPct = typeof usedPercentage === 'number' && Number.isFinite(usedPercentage);
  const percent =
    hasNumber && denom !== undefined
      ? Math.max(0, Math.min(100, Math.round((credits / denom) * 100)))
      : !hasNumber && hasUsedPct
        ? Math.max(0, Math.min(100, Math.round(100 - usedPercentage)))
        : undefined;

  const value = hasNumber
    ? formatNumber(credits)
    : percent !== undefined
      ? `${percent}%`
      : state?.status === 'signed-in'
        ? t('creditsDegraded')
        : t('creditsUnavailable');

  const tone = !hasNumber && !hasUsedPct
    ? 'warn'
    : percent !== undefined
      ? resolveQuotaTone(percent)
      : 'ok';

  const siteText = siteLabel(t, activeSite);

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await fetchSiteStatus(activeSite, { force: true, silentError: true });
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <ComposerQuotaPill
      portal={DocumentPortal}
      viewport={viewport}
      label={siteText}
      value={value}
      ariaLabel={`${siteText} · ${value}`}
      title={t('composerTooltip')}
      tone={tone}
      dot={percent === undefined}
      miniBars={
        percent !== undefined
          ? [{ pct: percent, label: `${siteText} ${t('credits')}` }]
          : undefined
      }
      popoverTitle={state?.tierName ? `${siteText} · ${state.tierName}` : siteText}
      onRefresh={() => { void handleRefresh(); }}
      refreshing={refreshing}
      refreshLabel={t('refresh')}
      refreshingLabel={t('refreshing')}
      closeLabel={t('close')}
    >
      {hasNumber || hasUsedPct ? (
        <QuotaBar
          remaining={credits}
          total={total}
          usedPercentage={usedPercentage}
          baseline={state?.creditBaseline}
          wallets={state?.wallets}
          nextResetAt={state?.nextResetAt}
          t={t}
        />
      ) : (
        <div style={{ display: 'grid', gap: 4 }}>
          <span className="dpui-muted">{value}</span>
          {state?.error?.message ? (
            <span className="dpui-field-desc">{state.error.message}</span>
          ) : null}
        </div>
      )}
      {state?.perf !== undefined ? <PerfSection perf={state.perf} t={t} /> : null}
    </ComposerQuotaPill>
  );
}
