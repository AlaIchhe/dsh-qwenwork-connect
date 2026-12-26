import {
  ComposerQuotaPill,
  type DshComposerSlotProps,
  resolveQuotaTone,
  Stack,
  Text,
} from 'dsh-provider-ui';
import { useState } from 'react';
import type { SiteStatusResponse } from '../../shared/contracts.js';
import { SITE_CN, type SiteId, siteIdOfProvider } from '../../shared/sites.js';
import { quotaView } from '../display.js';
import { useAbortableActions } from '../hooks.js';
import { formatNumber, getClientTranslator, siteLabel, type TranslateFn } from '../i18n.js';
import { fetchSiteStatus, useSiteStatus } from '../store.js';
import { QuotaBar } from './QuotaBar.js';

interface ModelSelectionProjection {
  readonly next?: { readonly provider?: string };
  readonly lastUsed?: { readonly provider?: string };
}

const useNoopProjection = (_key: string): ModelSelectionProjection | undefined => undefined;

export interface ComposerCreditsProps extends DshComposerSlotProps {
  readonly t?: TranslateFn;
  readonly useProjection?: (key: string) => ModelSelectionProjection | undefined;
  readonly onOpenSettings?: () => void;
  readonly initialState?: SiteStatusResponse | null;
}

export function ComposerCredits(props: ComposerCreditsProps) {
  const {
    t = getClientTranslator(),
    useProjection = useNoopProjection,
    onOpenSettings,
    initialState,
  } = props;
  const actions = useAbortableActions();
  const projection = useProjection('modelSelection');
  const provider = (projection?.next ?? projection?.lastUsed)?.provider;
  const activeSite = siteIdOfProvider(provider);
  const [refreshSite, setRefreshSite] = useState<SiteId | null>(null);

  const state = useSiteStatus(activeSite ?? SITE_CN, activeSite !== undefined, {
    initialState,
    silentError: true,
  });

  if (activeSite === undefined) return null;

  const refreshing = refreshSite === activeSite;
  const { remaining: credits, percent } = quotaView(state);
  const hasQuota = credits !== undefined || percent !== undefined;

  const value =
    credits !== undefined
      ? formatNumber(credits)
      : percent !== undefined
        ? `${percent}%`
        : state === null
          ? '…'
          : state.status === 'signed-out'
            ? t('creditsUnavailable')
            : t('creditsDegraded');

  const tone =
    state === null
      ? 'idle'
      : !hasQuota
        ? 'warn'
        : percent !== undefined
          ? resolveQuotaTone(percent)
          : 'ok';
  const siteText = siteLabel(t, activeSite);
  const showAccountTag =
    (state?.accounts?.length ?? 0) > 1 ||
    (typeof state?.accountAlias === 'string' && state.accountAlias.trim() !== '');
  const accountTag = showAccountTag
    ? (state?.accountAlias ?? state?.nickname ?? state?.account)
    : undefined;
  const displayPrefix = accountTag ? `${siteText} · ${accountTag}` : siteText;

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshSite(activeSite);
    try {
      await fetchSiteStatus(activeSite, { force: true, silentError: true });
    } finally {
      if (actions.isMounted()) {
        setRefreshSite((site) => (site === activeSite ? null : site));
      }
    }
  };

  return (
    <ComposerQuotaPill
      label={`${displayPrefix} · ${value}`}
      title={state?.tierName ? `${displayPrefix} · ${state.tierName}` : displayPrefix}
      percent={percent ?? null}
      tone={tone}
      unavailable={!hasQuota}
      compact="auto"
      ariaLabel={`${displayPrefix} · ${value}`}
      onRefresh={() => {
        void handleRefresh();
      }}
      refreshing={refreshing}
      refreshLabel={t('refresh')}
      refreshPlacement="header"
      onOpenSettings={onOpenSettings}
      settingsLabel={t('openSettings')}
      showClose={false}
    >
      {hasQuota && state ? (
        <QuotaBar status={state} t={t} />
      ) : (
        <Stack gap="4px">
          <Text as="div" size="xs" tone="muted">
            {value}
          </Text>
          {state?.error?.message ? (
            <Text as="div" size="xs" tone="muted">
              {state.error.message}
            </Text>
          ) : null}
        </Stack>
      )}
    </ComposerQuotaPill>
  );
}
