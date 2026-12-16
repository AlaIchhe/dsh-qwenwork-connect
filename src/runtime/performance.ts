import type { PerfSummary } from '../shared/contracts.js';

const PERF_WINDOW = 20;

export interface PerfSample {
  readonly ttftMs: number;
  readonly charsPerSec: number;
  readonly totalMs: number;
  readonly outputChars: number;
}

function append(samples: PerfSample[], sample: PerfSample): void {
  samples.push(sample);
  if (samples.length > PERF_WINDOW) samples.shift();
}

/** Independent rolling windows for the site and each model. */
export class SitePerformance {
  private readonly all: PerfSample[] = [];
  private readonly byModel = new Map<string, PerfSample[]>();

  record(modelId: string, sample: PerfSample): void {
    append(this.all, sample);
    const samples = this.byModel.get(modelId) ?? [];
    append(samples, sample);
    this.byModel.set(modelId, samples);
  }

  summary(modelId?: string): PerfSummary | undefined {
    const samples = modelId !== undefined ? this.byModel.get(modelId) : this.all;
    if (samples === undefined || samples.length === 0) return undefined;
    const count = samples.length;
    const sumTtft = samples.reduce((acc, s) => acc + s.ttftMs, 0);
    const sumSpeed = samples.reduce((acc, s) => acc + s.charsPerSec, 0);
    const sumTotal = samples.reduce((acc, s) => acc + s.totalMs, 0);
    const last = samples[count - 1]!;
    return {
      samples: count,
      ttftMs: Math.round(sumTtft / count),
      charsPerSec: Number((sumSpeed / count).toFixed(1)),
      totalMs: Math.round(sumTotal / count),
      lastTtftMs: Math.round(last.ttftMs),
      lastCharsPerSec: Number(last.charsPerSec.toFixed(1)),
    };
  }
}
