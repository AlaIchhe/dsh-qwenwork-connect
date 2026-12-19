/**
 * DSH message & attachment (image + file) serialization pipeline.
 * Projects durable file blocks and offloaded images, enforces per-image /
 * total-bytes / max-count budgets (throwing DSH `IMAGE_OFFLOAD_REQUIRED` when
 * exceeded), and produces protocol-neutral `DriverMessage[]` for MaaS drivers.
 */

import {
  type ContentBlock,
  fileHandleText,
  type GenerateOptions,
  IMAGE_OFFLOAD_REQUIRED_CODE,
  type ImageBlock,
  LlmError,
  type LlmImageRequestPrice,
  type LlmImageRequestPricing,
  offloadedImageText,
  projectFilesToText,
  projectOffloadedImages,
  type RequestMessage,
  requestImageHandleText,
  requiredImageOffload,
  resolveImageAttachmentAccess,
  type ToolSchema,
  textOnlyImageText,
} from '@deepseek-ai/dsh-llm';
import type {
  DriverContentPart,
  DriverMessage,
  DriverToolCall,
  DriverToolSpec,
} from '../protocol/drivers/types.js';
import { DEFAULT_IMAGE_MAX_DIMENSION } from '../runtime/config.js';
import type {
  FileAttachmentRef,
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
  maxDimension = DEFAULT_IMAGE_MAX_DIMENSION,
): { width: number; height: number } {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const pixelScale = w * h > maxPixels ? Math.sqrt(maxPixels / (w * h)) : 1;
  const dimScale =
    maxDimension > 0 && Math.max(w, h) > maxDimension ? maxDimension / Math.max(w, h) : 1;
  const scale = Math.min(pixelScale, dimScale);
  if (scale >= 1) return { width: w, height: h };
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

interface AttachmentContext {
  readonly isVl: boolean;
  readonly budget: ImageBudgetConfig;
  readonly attachments?: OptionalAttachmentsService;
  readonly fsService?: OptionalFsService;
}

function imageAccessResolver({ attachments, fsService }: AttachmentContext) {
  if (attachments === undefined || fsService === undefined) return () => undefined;
  return (ref: ImageBlock['attachment']) =>
    resolveImageAttachmentAccess(
      attachments as Parameters<typeof resolveImageAttachmentAccess>[0],
      (hostPath) => fsService.processPathFromHostPath(hostPath),
      ref,
    );
}

function filePathResolver({ attachments, fsService }: AttachmentContext) {
  if (attachments === undefined || fsService === undefined) return () => undefined;
  return (ref: FileAttachmentRef): string | undefined => {
    const hostPath = attachments.fileHostPath(ref);
    return hostPath !== undefined ? fsService.processPathFromHostPath(hostPath) : undefined;
  };
}

/** Synchronous request-image pricing for DSH TokenMeter; performs zero I/O. */
export function createImageRequestPricing(params: AttachmentContext): LlmImageRequestPricing {
  const { isVl, budget } = params;
  const resolveAccess = imageAccessResolver(params);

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

export async function serializeRequestMessages(
  params: AttachmentContext & { readonly options: GenerateOptions },
): Promise<DriverMessage[]> {
  const { options, isVl, budget, attachments } = params;
  const resolveImageAccess = imageAccessResolver(params);
  const resolveFilePath = filePathResolver(params);

  const projectedFiles = projectFilesToText(options.messages, resolveFilePath);
  const projected = projectOffloadedImages(projectedFiles, (ref) =>
    offloadedImageText(ref, resolveImageAccess(ref)),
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

    let totalBytes = 0;
    for (const block of retainedRefs) {
      const id = attachmentKey(block.attachment);
      let loaded = imageVersions.get(id);
      if (loaded === undefined) {
        const target = buildImageRequestTarget(block.attachment, budget);
        loaded = await attachments.readImageRequest(block.attachment, target, options.signal);
        imageVersions.set(id, loaded);
      }
      totalBytes += byteLengthOf(loaded);
    }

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
        `Request images exceed budget (${retainedRefs.length} images, ${totalBytes} bytes)`,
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
      const text = joinTextBlocks(message.content, resolveImageAccess, resolveFilePath);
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
      const parts = buildContentParts(message.content, {
        isVl,
        imageVersions,
        resolveImageAccess,
        resolveFilePath,
      });
      out.push({
        role: 'tool',
        toolCallId: String(message.toolCallId),
        parts,
        ...(message.isError === true ? { isError: true } : {}),
      });
      continue;
    }

    // User message
    const parts = buildContentParts(message.content, {
      isVl,
      imageVersions,
      resolveImageAccess,
      resolveFilePath,
    });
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
    readonly resolveImageAccess: ReturnType<typeof imageAccessResolver>;
    readonly resolveFilePath: ReturnType<typeof filePathResolver>;
  },
): DriverContentPart[] {
  const parts: DriverContentPart[] = [];
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text !== '') parts.push({ type: 'text', text: block.text });
    } else if (block.type === 'file') {
      parts.push({
        type: 'text',
        text: fileHandleText(block.attachment, ctx.resolveFilePath(block.attachment)),
      });
    } else if (block.type === 'image') {
      if (!ctx.isVl || block.offloaded === true) {
        parts.push({
          type: 'text',
          text:
            block.offloaded === true
              ? offloadedImageText(block.attachment, ctx.resolveImageAccess(block.attachment))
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
        text: requestImageHandleText(
          block.attachment,
          version,
          ctx.resolveImageAccess(block.attachment),
        ),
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
  resolveImageAccess: ReturnType<typeof imageAccessResolver>,
  resolveFilePath: ReturnType<typeof filePathResolver>,
): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text') parts.push(block.text);
    else if (block.type === 'file') {
      parts.push(fileHandleText(block.attachment, resolveFilePath(block.attachment)));
    } else if (block.type === 'image') {
      parts.push(
        block.offloaded === true
          ? offloadedImageText(block.attachment, resolveImageAccess(block.attachment))
          : textOnlyImageText(block.attachment),
      );
    }
  }
  return parts.join('');
}

export function serializeToolSchemas(tools: readonly ToolSchema[] | undefined): DriverToolSpec[] {
  if (!tools?.length) return [];
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
}
