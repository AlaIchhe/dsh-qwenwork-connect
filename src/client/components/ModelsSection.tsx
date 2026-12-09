import { ModelList, type ModelBadge, type ModelListItem } from 'dsh-provider-ui';
import {
  formatBillingRate,
  formatContextWindow,
  protocolShortLabel,
} from '../../shared/catalog.js';
import type { CardModelItem } from '../../shared/contracts.js';
import type { TranslateFn } from '../i18n.js';

export function ModelsSection(props: {
  readonly models: readonly CardModelItem[];
  readonly busy: boolean;
  readonly refreshing?: boolean;
  readonly onRefresh?: () => void;
  readonly onToggle: (model: CardModelItem) => void;
  readonly t: TranslateFn;
}) {
  const { models, busy, refreshing, onRefresh, onToggle, t } = props;
  const enabledCount = models.filter((m) => m.enabled !== false).length;
  const byId = new Map(models.map((m) => [m.id, m]));

  const items: ModelListItem[] = models.map((model) => {
    const enabled = model.enabled !== false;
    const canToggle = !enabled || enabledCount > 1;
    const badges: ModelBadge[] = [
      {
        label: protocolShortLabel(model.format),
        tone:
          model.format === 'anthropic/messages' || model.format === 'gemini'
            ? 'brand'
            : 'default',
      },
    ];
    if (model.promotionBadge) badges.push({ label: model.promotionBadge, tone: 'ok' });
    if (model.isDefault) badges.push({ label: t('badgeDefault'), tone: 'brand' });
    if (model.isFrontier) badges.push({ label: t('badgeFrontier'), tone: 'warn' });
    if (model.isNew) badges.push({ label: t('badgeNew'), tone: 'ok' });

    const rateLabel = formatBillingRate(model.rate);
    const meta = [
      formatContextWindow(model.contextWindow),
      model.supportsImages ? 'VL' : undefined,
      rateLabel || undefined,
      model.description || undefined,
    ]
      .filter((part): part is string => typeof part === 'string' && part !== '')
      .join(' · ');

    return {
      id: model.id,
      name: model.name,
      description: meta || undefined,
      enabled,
      disabled: !canToggle || busy,
      title: canToggle ? t('modelSwitchHint') : model.id,
      badges,
    };
  });

  return (
    <ModelList
      items={items}
      disabled={busy}
      hint={t('modelSwitchHint')}
      emptyText={t('noModels')}
      searchPlaceholder={t('searchModels')}
      onRefresh={onRefresh}
      refreshing={refreshing}
      refreshLabel={t('refresh')}
      refreshingLabel={t('refreshing')}
      switchAriaSuffix={t('modelSwitchLabel')}
      onToggle={(id) => {
        const target = byId.get(id);
        if (target && !busy) onToggle(target);
      }}
    />
  );
}
