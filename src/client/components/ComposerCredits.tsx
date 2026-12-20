import {
  Button,
  ComposerQuotaPill,
  type DshComposerSlotProps,
  resolveQuotaTone,
  Stack,
} from 'dsh-provider-ui';
import { useState } from 'react';
import type { SiteStatusResponse } from '../../shared/contracts.js';
import { SITE_CN, type SiteId, siteIdOfProvider } from '../../shared/sites.js';
import { quotaView } from '../display.js';
import { useAbortableActions } from '../hooks.js';
import { formatNumber, getClientTranslator, siteLabel, type TranslateFn } from '../i18n.js';
import { fetchSiteStatus, useSiteStatus } from '../store.js';
import { Caption } from './Layout.js';
import { QuotaBar } from './QuotaBar.js';

interface ModelSelectionProjection {
  readonly next?: { readonly provider?: string };
  readonly lastUsed?: { readonly provider?: string };
}

const useNoopProjection = (_key: string): ModelSelectionProjection | undefined => undefined;

/**
 * `ComposerQuotaPill` always renders a close button in the popover head and puts the refresh
 * action in a bordered footer row. Both are redundant here: the popover already closes on an
 * outside pointer, on a second click of the pill and on Escape. The rules below drop the close
 * button and let the head's title row carry the refresh button in its place, so the popover
 * shows one control where it used to show two. They are scoped to `POPOVER_CLASS` and mounted
 * with the popover itself, so nothing leaks into other bundles' popovers.
 */
const POPOVER_CLASS = 'qwenwork-credits-pop';
const POPOVER_TITLE_CLASS = 'qwenwork-credits-pop-title';
const POPOVER_CSS = [
  `.${POPOVER_CLASS} .dp2-overlay-close{display:none}`,
  `.${POPOVER_CLASS} .dp2-overlay-title{flex:1 1 auto;display:flex;align-items:center;justify-content:space-between;gap:10px}`,
  `.${POPOVER_CLASS} .${POPOVER_TITLE_CLASS}{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`,
].join('\n');

export interface ComposerCreditsProps extends DshComposerSlotProps {
  readonly t?: TranslateFn;
  readonly useProjection?: (key: string) => ModelSelectionProjection | undefined;
  readonly initialState?: SiteStatusResponse | null;
}

export function ComposerCredits(props: ComposerCreditsProps) {
  const { t = getClientTranslator(), useProjection = useNoopProjection, initialState } = props;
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
      label={`${siteText} · ${value}`}
      title={
        <>
          <span className={POPOVER_TITLE_CLASS}>
            {state?.tierName ? `${siteText} · ${state.tierName}` : siteText}
          </span>
          <Button
            size="sm"
            variant="subtle"
            loading={refreshing}
            onClick={() => {
              void handleRefresh();
            }}
          >
            {refreshing ? t('refreshing') : t('refresh')}
          </Button>
        </>
      }
      percent={percent ?? null}
      tone={tone}
      unavailable={!hasQuota}
      ariaLabel={`${siteText} · ${value}`}
      popoverClassName={POPOVER_CLASS}
    >
      <style>{POPOVER_CSS}</style>
      {hasQuota && state ? (
        <QuotaBar status={state} t={t} />
      ) : (
        <Stack gap="4px">
          <Caption>{value}</Caption>
          {state?.error?.message ? <Caption>{state.error.message}</Caption> : null}
        </Stack>
      )}
    </ComposerQuotaPill>
  );
}
