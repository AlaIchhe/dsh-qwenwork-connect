/**
 * Registry of QwenWork 2.0.2 MaaS ProtocolDrivers indexed by chat-modes-v2 `format`.
 */

import type { ApiProtocol } from '../../shared/catalog.js';
import { anthropicMessagesDriver } from './anthropic.js';
import { openAiChatDriver } from './openai-chat.js';
import { openAiResponsesDriver } from './openai-responses.js';
import type { ProtocolDriver } from './types.js';

const DRIVERS: Readonly<Record<ApiProtocol, ProtocolDriver>> = Object.freeze({
  'anthropic/messages': anthropicMessagesDriver,
  'openai/chat-completions': openAiChatDriver,
  'openai/responses': openAiResponsesDriver,
});

export function driverForProtocol(protocol: ApiProtocol): ProtocolDriver {
  return DRIVERS[protocol];
}

export {
  anthropicMessagesDriver,
  openAiChatDriver,
  openAiResponsesDriver,
};
export { countAnthropicTokens } from './anthropic.js';
export { compactResponsesHistory } from './openai-responses.js';
export type {
  DriverContentPart,
  DriverEncodedRequest,
  DriverFinishReason,
  DriverImagePart,
  DriverMessage,
  DriverRequestInput,
  DriverStreamEvent,
  DriverStreamParser,
  DriverTextPart,
  DriverToolCall,
  DriverToolSpec,
  NormalizedUsage,
  ProtocolDriver,
} from './types.js';
