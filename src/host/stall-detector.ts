/**
 * Pure stall detector for "announced next step without executing any tool calls".
 */

export interface StallDetectionResult {
  readonly stalled: boolean;
  readonly reason?: string;
}

const QUESTION_ENDING = /[?？]\s*$/;
const WAIT_FOR_USER_PATTERNS: readonly RegExp[] = [
  /(?:请你|请您|麻烦你|需要你|等你|请先|请确认|请提供|请选择|请告知|告诉我|回复我|你来决定|是否需要|要不要|想让我)/,
  /\b(?:please confirm|let me know|would you like|do you want|should i|which option|waiting for your|need your input)\b/i,
];

const ANNOUNCED_ACTION_PATTERNS: readonly RegExp[] = [
  /(?:接下来|下面|现在|马上|立刻|随后|先来|我先|我去|我将|我会|准备|开始|继续)(?:为你|帮你|给您)?(?:查看|检查|读取|搜索|查找|分析|修改|编辑|编写|创建|更新|运行|执行|测试|验证|排查|修复|安装|部署|构建|重启)/,
  /(?:让我(?:先|来)?|我来(?:先|帮)?)(?:查看|检查|读取|搜索|查找|分析|修改|编辑|编写|创建|运行|执行|测试|验证|排查|修复)/,
  /\b(?:let me|i(?:'ll| will|'m going to)|next,?\s+i(?:'ll| will)|now\s+i(?:'ll| will))\s+(?:check|read|inspect|search|find|edit|modify|write|create|update|run|execute|test|verify|fix|install|build)\b/i,
];

export function detectStall(text: string, toolCallCount: number): StallDetectionResult {
  if (toolCallCount > 0) return { stalled: false };
  const trimmed = text.trim();
  if (trimmed === '' || trimmed.length > 600) return { stalled: false };
  if (QUESTION_ENDING.test(trimmed)) return { stalled: false };

  for (const pattern of WAIT_FOR_USER_PATTERNS) {
    if (pattern.test(trimmed)) return { stalled: false };
  }

  for (const pattern of ANNOUNCED_ACTION_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { stalled: true, reason: 'announced-next-step-without-tool-call' };
    }
  }

  return { stalled: false };
}
