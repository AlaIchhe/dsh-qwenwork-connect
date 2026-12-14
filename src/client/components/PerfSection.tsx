import { KeyValueRow } from 'dsh-provider-ui';
import type { PerfSummary } from '../../shared/contracts.js';
import type { TranslateFn } from '../i18n.js';
import { Caption, DividedBlock } from './Layout.js';

export function PerfSection(props: { readonly perf: PerfSummary; readonly t: TranslateFn }) {
  const { perf, t } = props;
  return (
    <DividedBlock gap={4}>
      <KeyValueRow label={t('ttft')} value={t('ms', { value: perf.ttftMs })} />
      <KeyValueRow label={t('speed')} value={t('charsPerSec', { value: perf.charsPerSec })} />
      <Caption>{t('perfSampleNote', { count: perf.samples })}</Caption>
    </DividedBlock>
  );
}
