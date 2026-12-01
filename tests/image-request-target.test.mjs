import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm';
import { decodeBody, encodeBody } from '../dist/core/index.js';
import { QwenWorkLlmAdapter, SiteRuntime } from '../dist/host/index.js';

function checkedInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    const err = new Error(`${name} must be a positive integer.`);
    err.code = 'INVALID_ATTACHMENT_REF';
    throw err;
  }
  return value;
}

/** Exact target validation contract from @deepseek-ai/dsh-attachment-local@0.2.2-rc.5 */
function validateTarget022(target) {
  checkedInteger(target.width, 'Image request width');
  checkedInteger(target.height, 'Image request height');
  checkedInteger(target.maxBytes, 'Image request maxBytes');
}

/** Exact target validation contract from @deepseek-ai/dsh-attachment-local@0.2.3-alpha.x */
function validateTarget023(target) {
  checkedInteger(target.width, 'Image request width');
  checkedInteger(target.height, 'Image request height');
  checkedInteger(target.maxImageBytes, 'Image request maxImageBytes');
  checkedInteger(target.imageTargetBytes, 'Image request imageTargetBytes');
  if (target.imageTargetBytes > target.maxImageBytes) {
    const err = new Error('Image request imageTargetBytes must not exceed maxImageBytes.');
    err.code = 'INVALID_ATTACHMENT_REF';
    throw err;
  }
}

function createFixture({ rawConfig = {}, fetchImpl, attachments } = {}) {
  const credential = {
    schemaVersion: 2,
    siteId: 'cn',
    token: 'tok-test',
    refreshToken: 'ref-test',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    refreshTokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    loginDeviceId: 'machine-test',
    loginMethod: 'device-flow',
    user: {
      id: 'user-1',
      name: 'Tester',
      username: 'tester',
      email: 'tester@example.com',
      organizationId: null,
      dataPolicyAgreed: true,
    },
  };
  const memStore = {
    read: async () => credential,
    write: async () => undefined,
    update: async (_siteId, fn) => fn(credential),
    clear: async () => false,
  };
  const runtime = new SiteRuntime({ siteId: 'cn', store: memStore, rawConfig, fetchImpl });
  const adapter = new QwenWorkLlmAdapter({
    runtimes: new Map([['cn', runtime]]),
    getAttachments: attachments ? () => attachments : undefined,
  });
  return { runtime, adapter };
}

test('imageRequestTarget satisfies both DSH <= 0.2.2-rc.5 and >= 0.2.3-alpha.1 contracts', () => {
  const { runtime, adapter } = createFixture();
  try {
    const largeRef = {
      attachmentId: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      mediaType: 'image/png',
      bytes: 2_500_000,
      width: 4000,
      height: 3000,
    };
    const target = adapter.imageRequestTarget('qwenwork', 'flash', largeRef);

    assert.doesNotThrow(() => validateTarget022(target));
    assert.doesNotThrow(() => validateTarget023(target));
    assert.equal(target.maxBytes, target.maxImageBytes);
    assert.equal(target.imageTargetBytes, target.maxImageBytes);
    assert.equal(target.maxBytes, 1_048_576);
    assert.ok(target.width * target.height <= 4_194_304);
    assert.ok(target.width < largeRef.width && target.height < largeRef.height);

    const smallRef = {
      attachmentId: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      mediaType: 'image/jpeg',
      bytes: 12_345,
      width: 800,
      height: 600,
    };
    const smallTarget = adapter.imageRequestTarget('qwenwork', 'flash', smallRef);
    assert.doesNotThrow(() => validateTarget022(smallTarget));
    assert.doesNotThrow(() => validateTarget023(smallTarget));
    assert.equal(smallTarget.width, 800);
    assert.equal(smallTarget.height, 600);
  } finally {
    runtime.dispose();
  }
});

test('imageRequestTarget honors configured maxPerImageBytes and pixelBudget across both key shapes', () => {
  const { runtime, adapter } = createFixture({
    rawConfig: {
      images: {
        maxPerImageBytes: 2_097_152,
        pixelBudget: 1_000_000,
      },
    },
  });
  try {
    const target = adapter.imageRequestTarget('qwenwork', 'pro', {
      attachmentId: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      mediaType: 'image/png',
      bytes: 500_000,
      width: 2000,
      height: 2000,
    });

    assert.doesNotThrow(() => validateTarget022(target));
    assert.doesNotThrow(() => validateTarget023(target));
    assert.equal(target.width, 1000);
    assert.equal(target.height, 1000);
    assert.equal(target.maxBytes, 2_097_152);
    assert.equal(target.maxImageBytes, 2_097_152);
    assert.equal(target.imageTargetBytes, 2_097_152);
  } finally {
    runtime.dispose();
  }
});

for (const hostLine of [
  { name: 'DSH 0.2.2-rc.5 (maxBytes)', validate: validateTarget022, model: 'flash' },
  { name: 'DSH 0.2.2-rc.5 unlisted model', validate: validateTarget022, model: 'custom-unlisted-model' },
  { name: 'DSH 0.2.3-alpha.x (maxImageBytes + imageTargetBytes)', validate: validateTarget023, model: 'flash' },
]) {
  test(`image request succeeds end-to-end against ${hostLine.name} attachment contract`, async () => {
    const seenTargets = [];
    const capturedBodies = [];
    const fakePngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]);

    const attachments = {
      async readImageRequest(_ref, target) {
        hostLine.validate(target);
        seenTargets.push(target);
        return {
          data: fakePngBytes,
          bytes: fakePngBytes.byteLength,
          mediaType: 'image/png',
          width: target.width,
          height: target.height,
        };
      },
    };

    const fetchImpl = async (_url, init) => {
      if (typeof init?.body === 'string') {
        capturedBodies.push(JSON.parse(decodeBody(init.body)));
      }
      const inner = JSON.stringify({
        choices: [{ delta: { content: 'image-ok' }, finish_reason: 'stop' }],
      });
      const outer = JSON.stringify({ statusCodeValue: 200, body: encodeBody(inner) });
      return new Response(`data: ${outer}\n\ndata: [DONE]\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    };

    const ctx = new Context();
    const fiber = ctx.plugin(LlmRuntime);
    await fiber.ready;
    const { runtime, adapter } = createFixture({ fetchImpl, attachments });
    ctx.llm.registerAdapter(['qwenwork'], adapter);

    try {
      const prepared = await ctx.llm.prepareCall({ provider: 'qwenwork', model: hostLine.model });
      const imageRef = {
        attachmentId: 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
        mediaType: 'image/png',
        bytes: 65_536,
        width: 1280,
        height: 720,
        name: 'sample.png',
      };
      const chunks = [];
      for await (const chunk of prepared.stream({
        ...prepared.config,
        messages: [
          createUserMessage({
            content: [
              { type: 'text', text: 'describe this image' },
              { type: 'image', attachment: imageRef },
            ],
          }),
        ],
      })) {
        chunks.push(chunk);
      }

      assert.equal(seenTargets.length, 1);
      assert.doesNotThrow(() => validateTarget022(seenTargets[0]));
      assert.doesNotThrow(() => validateTarget023(seenTargets[0]));

      assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'image-ok'));
      const finish = chunks.find((c) => c.type === 'finish');
      assert.equal(finish?.reason?.kind, 'stop');

      assert.equal(capturedBodies.length, 1);
      const userMsg = capturedBodies[0].messages.find((m) => m.role === 'user');
      assert.ok(Array.isArray(userMsg?.content));
      const imagePart = userMsg.content.find((p) => p.type === 'image_url');
      assert.equal(
        imagePart?.image_url?.url,
        `data:image/png;base64,${Buffer.from(fakePngBytes).toString('base64')}`,
      );
    } finally {
      runtime.dispose();
      await fiber.dispose();
    }
  });
}
