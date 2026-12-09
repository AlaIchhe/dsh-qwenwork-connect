/**
 * Async JSONL diagnostic request tracer (disabled by default).
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface DebugTraceConfig {
  readonly enabled: boolean;
  readonly logPath: string;
}

export class DebugTracer {
  private readonly getConfig: () => DebugTraceConfig;
  private queue: Promise<void> = Promise.resolve();

  constructor(getConfig: () => DebugTraceConfig) {
    this.getConfig = getConfig;
  }

  record(event: string, data: Record<string, unknown>): void {
    const cfg = this.getConfig();
    if (!cfg.enabled) return;
    const targetPath =
      cfg.logPath !== '' ? cfg.logPath : path.join(os.homedir(), '.dsh', 'logs', 'qwenwork-trace.log');
    const line = `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`;
    this.queue = this.queue
      .catch(() => undefined)
      .then(async () => {
        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        await fs.appendFile(targetPath, line, { mode: 0o600 });
      })
      .catch(() => undefined);
  }
}
