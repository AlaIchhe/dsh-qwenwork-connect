import type { PluginSettingsSnapshot } from '../shared/contracts.js';

type UiSettings = Pick<
  PluginSettingsSnapshot,
  | 'contextWindowTier'
  | 'stallGuardEnabled'
  | 'billingSyncSessionTitle'
  | 'billingMergeMode'
  | 'billingMergeWindowMin'
>;
export type UiChanges = Partial<UiSettings>;

export const DEFAULT_UI_DRAFT: UiSettings = {
  contextWindowTier: 0,
  stallGuardEnabled: true,
  billingSyncSessionTitle: false,
  billingMergeMode: 'turn',
  billingMergeWindowMin: 15,
};

/** Keep local edits only; untouched fields always follow the latest server snapshot. */
export function settingsChanges(base: UiSettings, draft: UiChanges): UiChanges {
  return {
    ...(draft.contextWindowTier !== undefined && draft.contextWindowTier !== base.contextWindowTier
      ? { contextWindowTier: draft.contextWindowTier }
      : {}),
    ...(draft.stallGuardEnabled !== undefined && draft.stallGuardEnabled !== base.stallGuardEnabled
      ? { stallGuardEnabled: draft.stallGuardEnabled }
      : {}),
    ...(draft.billingSyncSessionTitle !== undefined &&
    draft.billingSyncSessionTitle !== base.billingSyncSessionTitle
      ? { billingSyncSessionTitle: draft.billingSyncSessionTitle }
      : {}),
    ...(draft.billingMergeMode !== undefined && draft.billingMergeMode !== base.billingMergeMode
      ? { billingMergeMode: draft.billingMergeMode }
      : {}),
    ...(draft.billingMergeWindowMin !== undefined &&
    draft.billingMergeWindowMin !== base.billingMergeWindowMin
      ? { billingMergeWindowMin: draft.billingMergeWindowMin }
      : {}),
  };
}
