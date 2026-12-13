/**
 * DSH message & vision attachment serialization pipeline.
 * Projects offloaded images, enforces per-image / total-bytes / max-count budgets
 * (throwing DSH `IMAGE_OFFLOAD_REQUIRED` when exceeded), and produces protocol-neutral
 * `DriverMessage[]` for all MaaS ProtocolDrivers.
 */

import {
  IMAGE_OFFLOAD_REQUIRED_CODE,
  LlmError,
  offloadedImageText,
  projectOffloadedImages,
  requestImageHandleText,
  requiredImageOffload,
  resolveImageAttachmentAccess,
  textOnlyImageText,
  type ContentBlock,
  type GenerateOptions,
  type ImageBlock,
  type LlmImageRequestPrice,
  type LlmImageRequestPricing,
  type RequestMessage,
  type ToolSchema,
} from '@deepseek-ai/dsh-llm';
import type {
  DriverContentPart,
  DriverMessage,
  DriverToolCall,
  DriverToolSpec,
} from '../protocol/drivers/types.js';
import type {
  ImageAttachmentRef,
  ImageRequestTarget,
  OptionalAttachmentsService,
  OptionalFsService,
  RequestImageAttachment,
} from './dsh-services.js';

export interface ImageBudgetConfig {
  readonly maxTotalBytes: number;
  readonly maxPerImageBytes: number;
  readonly maxImages: number;
  readonly pixelBudget: number;
}

export function fitPixelBudget(
  width: number,
  height: number,
  maxPixels: number,
): { width: number; height: number } {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  if (w * h <= maxPixels) return { width: w, height: h };
  const scale = Math.sqrt(maxPixels / (w * h));
  return {
    width: Math.max(1, Math.floor(w * scale)),
    height: Math.max(1, Math.floor(h * scale)),
  };
}

export function buildImageRequestTarget(
  image: ImageAttachmentRef,
  budget: ImageBudgetConfig,
): ImageRequestTarget {
  const { width, height } = fitPixelBudget(image.width, image.height, budget.pixelBudget);
  return {
    width,
    height,
    maxImageBytes: budget.maxPerImageBytes,
    imageTargetBytes: budget.maxPerImageBytes,
  };
}

/**
 * Estimate provider visual tokens for a retained image at its request-target dimensions
 * (~750 pixels/token, matching Anthropic / Qwen-VL / Gemini patch budgets).
 */
export function estimateImageVisualTokens(width: number, height: number): number {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  return Math.max(85, Math.ceil((w * h) / 750));
}

/**
 * Synchronous request-image pricing consumed by DSH `TokenMeter` via
 * `LlmAdapter.imageRequestPricing()`. Performs zero I/O.
 */
export function createImageRequestPricing(params: {
  readonly isVl: boolean;
  readonly budget: ImageBudgetConfig;
  readonly attachments?: OptionalAttachmentsService;
  readonly fsService?: OptionalFsService;
}): LlmImageRequestPricing {
  const { isVl, budget, attachments, fsService } = params;

  const resolveAccess = (ref: ImageAttachmentRef) => {
    if (attachments === undefined) return undefined;
    try {
      const mapHostPath = fsService?.processPathFromHostPath
        ? (hostPath: string) => fsService.processPathFromHostPath!(hostPath)
        : () => undefined;
      return resolveImageAttachmentAccess(attachments as never, mapHostPath, ref as never);
    } catch {
      return undefined;
    }
  };

  return {
    priceImages(images: readonly ImageBlock[]): readonly LlmImageRequestPrice[] {
      return images.map((block) => {
        if (block.offloaded === true) {
          return {
            visualTokens: 0,
            text: offloadedImageText(block.attachment, resolveAccess(block.attachment)),
          };
        }
        if (!isVl) {
          return {
            visualTokens: 0,
            text: textOnlyImageText(block.attachment),
          };
        }
        const target = buildImageRequestTarget(block.attachment, budget);
        return {
          visualTokens: estimateImageVisualTokens(target.width, target.height),
          text: requestImageHandleText(
            block.attachment,
            { width: target.width, height: target.height },
            resolveAccess(block.attachment),
          ),
        };
      });
    },
  };
}

function attachmentKey(ref: ImageAttachmentRef): string {
  return String(ref.attachmentId);
}

function byteLengthOf(version: RequestImageAttachment): number {
  return typeof version.bytes === 'number' ? version.bytes : version.data.byteLength;
}

function collectRetainedImages(messages: readonly RequestMessage[]): ImageBlock[] {
  const out: ImageBlock[] = [];
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'image' && block.offloaded !== true) {
        out.push(block);
      }
    }
  }
  return out;
}

export async function serializeRequestMessages(params: {
  readonly options: GenerateOptions;
  readonly isVl: boolean;
  readonly budget: ImageBudgetConfig;
  readonly attachments?: OptionalAttachmentsService;
  readonly fsService?: OptionalFsService;
}): Promise<DriverMessage[]> {
  const { options, isVl, budget, attachments, fsService } = params;

  const resolveAccess = (ref: ImageAttachmentRef) => {
    if (attachments === undefined) return undefined;
    try {
      const mapHostPath = fsService?.processPathFromHostPath
        ? (hostPath: string) => fsService.processPathFromHostPath!(hostPath)
        : () => undefined;
      // `as never` on both arguments: structural optional-peer seam vs DSH 0.3.0
      // branded `ImageAttachmentRef.attachmentId` (identity string at runtime).
      return resolveImageAttachmentAccess(attachments as never, mapHostPath, ref as never);
    } catch {
      return undefined;
    }
  };

  const projected = projectOffloadedImages(options.messages, (ref) =>
    offloadedImageText(ref, resolveAccess(ref)),
  );

  const retainedRefs = collectRetainedImages(projected);
  const imageVersions = new Map<string, RequestImageAttachment>();

  if (retainedRefs.length > 0 && isVl) {
    if (attachments === undefined) {
      throw new LlmError(
        'QwenWork image input requires the durable attachment service',
        'UNSUPPORTED_CONTENT',
      );
    }

    const perImageCounts: Array<{ block: ImageBlock; bytes: number }> = [];
    for (const block of retainedRefs) {
      const id = attachmentKey(block.attachment);
      let loaded = imageVersions.get(id);
      if (loaded === undefined) {
        const target = buildImageRequestTarget(block.attachment, budget);
        loaded = await attachments.readImageRequest(block.attachment, target, options.signal);
        imageVersions.set(id, loaded);
      }
      perImageCounts.push({ block, bytes: byteLengthOf(loaded) });
    }

    const totalBytes = perImageCounts.reduce((acc, item) => acc + item.bytes, 0);
    const offloadImages = requiredImageOffload(
      projected,
      {
        representation: 'base64',
        maxBytes: budget.maxTotalBytes,
        maxImages: budget.maxImages,
      },
      (block: ImageBlock) => {
        const loaded = imageVersions.get(attachmentKey(block.attachment));
        return loaded !== undefined ? byteLengthOf(loaded) : block.attachment.bytes;
      },
    );

    if (offloadImages > 0) {
      throw new LlmError(
        `Request images exceed budget (${perImageCounts.length} images, ${totalBytes} bytes)`,
        IMAGE_OFFLOAD_REQUIRED_CODE,
        { offloadImages },
      );
    }
  }

  const out: DriverMessage[] = [];
  if (typeof options.system === 'string' && options.system.trim() !== '') {
    out.push({ role: 'system', text: options.system });
  }

  for (const message of projected) {
    if (message.role === 'system' || message.role === 'developer') {
      const text = joinTextBlocks(message.content, resolveAccess);
      if (text !== '') out.push({ role: 'system', text });
      continue;
    }

    if (message.role === 'assistant') {
      const textParts: string[] = [];
      const reasoningParts: string[] = [];
      const toolCalls: DriverToolCall[] = [];
      for (const block of message.content) {
        if (block.type === 'text') textParts.push(block.text);
        else if (block.type === 'reasoning') reasoningParts.push(block.text);
        else if (block.type === 'tool-call') {
          toolCalls.push({
            id: String(block.id),
            name: block.name,
            arguments: block.arguments,
          });
        }
      }
      const text = textParts.join('');
      const reasoning = reasoningParts.join('');
      const replayState =
        message.source !== undefined && 'replayState' in message.source
          ? message.source.replayState
          : undefined;
      if (text !== '' || toolCalls.length > 0 || replayState !== undefined) {
        out.push({
          role: 'assistant',
          text,
          ...(reasoning !== '' ? { reasoning } : {}),
          toolCalls,
          ...(replayState !== undefined ? { replayState } : {}),
        });
      }
      continue;
    }

    if (message.role === 'tool') {
      const parts = buildContentParts(message.content, { isVl, imageVersions, resolveAccess });
      out.push({
        role: 'tool',
        toolCallId: String(message.toolCallId),
        parts,
        ...(message.isError === true ? { isError: true } : {}),
      });
      continue;
    }

    // User message
    const parts = buildContentParts(message.content, { isVl, imageVersions, resolveAccess });
    if (parts.length > 0) {
      out.push({ role: 'user', parts });
    }
  }

  return out;
}

function buildContentParts(
  blocks: readonly ContentBlock[],
  ctx: {
    readonly isVl: boolean;
    readonly imageVersions: ReadonlyMap<string, RequestImageAttachment>;
    readonly resolveAccess: (ref: ImageAttachmentRef) => ReturnType<typeof resolveImageAttachmentAccess>;
  },
): DriverContentPart[] {
  const parts: DriverContentPart[] = [];
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text !== '') parts.push({ type: 'text', text: block.text });
    } else if (block.type === 'image') {
      if (!ctx.isVl || block.offloaded === true) {
        parts.push({
          type: 'text',
          text:
            block.offloaded === true
              ? offloadedImageText(block.attachment, ctx.resolveAccess(block.attachment))
              : textOnlyImageText(block.attachment),
        });
        continue;
      }
      const version = ctx.imageVersions.get(attachmentKey(block.attachment));
      if (version === undefined) {
        parts.push({ type: 'text', text: textOnlyImageText(block.attachment) });
        continue;
      }
      parts.push({
        type: 'text',
        text: requestImageHandleText(block.attachment, version, ctx.resolveAccess(block.attachment)),
      });
      parts.push({
        type: 'image',
        mediaType: version.mediaType,
        base64Data: Buffer.from(version.data).toString('base64'),
      });
    }
  }
  return parts;
}

function joinTextBlocks(
  blocks: readonly ContentBlock[],
  resolveAccess: (ref: ImageAttachmentRef) => ReturnType<typeof resolveImageAttachmentAccess>,
): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text') parts.push(block.text);
    else if (block.type === 'image') {
      parts.push(
        block.offloaded === true
          ? offloadedImageText(block.attachment, resolveAccess(block.attachment))
          : textOnlyImageText(block.attachment),
      );
    }
  }
  return parts.join('');
}

export function serializeToolSchemas(tools: readonly ToolSchema[] | undefined): DriverToolSpec[] {
  if (!Array.isArray(tools) || tools.length === 0) return [];
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
}
