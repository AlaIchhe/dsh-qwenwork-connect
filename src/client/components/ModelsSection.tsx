import { type ModelItem, ModelList, type ModelTagSpec } from 'dsh-provider-ui';
import type { CardModelItem } from '../../shared/contracts.js';
import { modelSpecs } from '../display.js';
import type { TranslateFn } from '../i18n.js';

export function ModelsSection(props: {
  readonly models: readonly CardModelItem[];
  readonly loading?: boolean;
  readonly refreshing?: boolean;
  readonly onRefresh?: () => void;
  readonly onToggle: (model: CardModelItem, enabled: boolean) => void;
  readonly t: TranslateFn;
}) {
  const { models, loading, refreshing, onRefresh, onToggle, t } = props;
  const enabledIds = models.filter((m) => m.enabled !== false).map((m) => m.id);
  const byId = new Map(models.map((m) => [m.id, m]));

  const items: ModelItem[] = models.map((model) => {
    const tags: ModelTagSpec[] = [];
    if (model.promotionBadge) tags.push({ label: model.promotionBadge, tone: 'ok' });
    if (model.isDefault) tags.push({ label: t('badgeDefault'), tone: 'brand' });
    const specs = modelSpecs(model, t);

    return {
      id: model.id,
      name: model.name,
      meta: specs !== '' ? specs : undefined,
      tags: tags.length > 0 ? tags : undefined,
    };
  });

  return (
    <ModelList
      models={items}
      enabledIds={enabledIds}
      loading={loading}
      searchable
      showEnabledFilter
      enabledOnlyLabel={t('enabledOnlyLabel')}
      searchPlaceholder={t('searchModels')}
      emptyState={t('noModels')}
      noMatchesState={t('noMatches')}
      onRefresh={onRefresh}
      refreshing={refreshing}
      refreshLabel={t('refresh')}
      refreshingLabel={t('refreshing')}
      clearLabel={t('clear')}
      onToggle={(id, enabled) => {
        const target = byId.get(id);
        if (target) onToggle(target, enabled);
      }}
    />
  );
}
