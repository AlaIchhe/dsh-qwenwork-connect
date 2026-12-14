/**
 * Bounded async JSONL diagnostic request tracer (disabled by default).
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from '../protocol/errors.js';

const MAX_PENDING_WRITES = 256;

export interface DebugTraceConfig {
  readonly enabled: boolean;
  readonly logPath: string;
}

function sanitizeTraceData(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    out[key] = typeof value === 'string' ? redactSecrets(value, 512) : value;
  }
  return out;
}

export class DebugTracer {
  private readonly getConfig: () => DebugTraceConfig;
  private readonly ensuredDirs = new Set<string>();
  private queue: Promise<void> = Promise.resolve();
  private pending = 0;

  constructor(getConfig: () => DebugTraceConfig) {
    this.getConfig = getConfig;
  }

  record(event: string, data: Record<string, unknown>): void {
    const cfg = this.getConfig();
    if (!cfg.enabled || this.pending >= MAX_PENDING_WRITES) return;
    const targetPath =
      cfg.logPath !== ''
        ? cfg.logPath
        : path.join(os.homedir(), '.dsh', 'logs', 'qwenwork-trace.log');
    const dir = path.dirname(targetPath);
    const line = `${JSON.stringify({
      ts: new Date().toISOString(),
      event,
      ...sanitizeTraceData(data),
    })}\n`;

    this.pending += 1;
    this.queue = this.queue
      .catch(() => undefined)
      .then(async () => {
        if (!this.ensuredDirs.has(dir)) {
          await fs.mkdir(dir, { recursive: true });
          this.ensuredDirs.add(dir);
        }
        await fs.appendFile(targetPath, line, { mode: 0o600 });
      })
      .catch(() => {
        this.ensuredDirs.delete(dir);
      })
      .finally(() => {
        this.pending = Math.max(0, this.pending - 1);
      });
  }
}
