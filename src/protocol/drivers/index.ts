/**
 * Registry of QwenWork 2.8.0 MaaS ProtocolDrivers indexed by chat-modes-v2 protocol/format.
 */

import type { ApiProtocol } from '../../shared/catalog.js';
import { anthropicMessagesDriver } from './anthropic.js';
import { geminiGenerateContentDriver } from './gemini.js';
import { openAiChatDriver } from './openai-chat.js';
import { openAiResponsesDriver } from './openai-responses.js';
import type { ProtocolDriver } from './types.js';

const DRIVERS: Readonly<Record<ApiProtocol, ProtocolDriver>> = Object.freeze({
  'anthropic/messages': anthropicMessagesDriver,
  'openai/chat-completions': openAiChatDriver,
  'openai/responses': openAiResponsesDriver,
  gemini: geminiGenerateContentDriver,
});

export function driverForProtocol(protocol: ApiProtocol): ProtocolDriver {
  return DRIVERS[protocol];
}

export { GEMINI_CONTENTS_PATH } from './gemini.js';
export { convertJsonSchemaToGeminiOpenApiSchema } from './gemini-schema.js';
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
export {
  anthropicMessagesDriver,
  geminiGenerateContentDriver,
  openAiChatDriver,
  openAiResponsesDriver,
};
