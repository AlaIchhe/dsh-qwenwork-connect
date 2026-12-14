import { type ModelItem, ModelList, type ModelTagSpec, Stack } from 'dsh-provider-ui';
import { protocolShortLabel } from '../../shared/catalog.js';
import type { CardModelItem } from '../../shared/contracts.js';
import { modelMeta } from '../display.js';
import type { TranslateFn } from '../i18n.js';
import { Caption } from './Layout.js';

export function ModelsSection(props: {
  readonly models: readonly CardModelItem[];
  readonly busy: boolean;
  readonly refreshing?: boolean;
  readonly onRefresh?: () => void;
  readonly onToggle: (model: CardModelItem) => void;
  readonly t: TranslateFn;
}) {
  const { models, busy, refreshing, onRefresh, onToggle, t } = props;
  const enabledIds = models.filter((m) => m.enabled !== false).map((m) => m.id);
  const enabledCount = enabledIds.length;
  const byId = new Map(models.map((m) => [m.id, m]));

  const items: ModelItem[] = models.map((model) => {
    const enabled = model.enabled !== false;
    const canToggle = !enabled || enabledCount > 1;
    const tags: ModelTagSpec[] = [
      {
        label: protocolShortLabel(model.format),
        tone:
          model.format === 'anthropic/messages' || model.format === 'gemini' ? 'brand' : 'default',
      },
    ];
    if (model.promotionBadge) tags.push({ label: model.promotionBadge, tone: 'ok' });
    if (model.isDefault) tags.push({ label: t('badgeDefault'), tone: 'brand' });
    if (model.isFrontier) tags.push({ label: t('badgeFrontier'), tone: 'warn' });
    if (model.isNew) tags.push({ label: t('badgeNew'), tone: 'ok' });

    return {
      id: model.id,
      name: model.name,
      description: modelMeta(model, t),
      tags,
      disabled: !canToggle || busy,
    };
  });

  return (
    <Stack gap="8px">
      <Caption>{t('modelSwitchHint')}</Caption>
      <ModelList
        models={items}
        enabledIds={enabledIds}
        searchable
        searchPlaceholder={t('searchModels')}
        emptyState={t('noModels')}
        noMatchesState={t('noMatches')}
        onRefresh={onRefresh}
        refreshing={refreshing}
        refreshLabel={t('refresh')}
        refreshingLabel={t('refreshing')}
        clearLabel={t('clear')}
        onToggle={(id) => {
          const target = byId.get(id);
          if (target && !busy) onToggle(target);
        }}
      />
    </Stack>
  );
}
