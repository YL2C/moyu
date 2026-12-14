import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPhoneImageProvider, normalizeImageConfig } from '../js/phone/image-provider.js';

const response = value => Response.json(value);
const photoUrl = 'https://cdn.fixture.test/image.png?sig=temporary';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ9kAAAAASUVORK5CYII=';
const assetId = 'a'.repeat(48);
const config = (provider, model, baseUrl = 'https://images.fixture.test/gateway/v1') =>
  normalizeImageConfig({ provider, model, baseUrl, apiKey: 'image-test-key' });
const request = { app: 'wechat', prompt: '秋日湖边', aspectRatio: '3:4' };

function fixture(t, settings, fetcher, { configured = true } = {}) {
  const transfers = [];
  const provider = createPhoneImageProvider({ getConfig: async () => settings,
    getStyles: async () => ({ wechat: { prefix: '水彩', suffix: '低饱和' }, moments: { prefix: '胶片' } }),
    media: {
      getSettings: async () => configured ? { url: 'https://media.fixture' } : null,
      importUrl: async url => { transfers.push(['url', url]); return { assetId }; },
      upload: async blob => { transfers.push(['blob', blob]); return { assetId }; },
    },
  });
  t.mock.method(globalThis, 'fetch', fetcher);
  return { provider, transfers };
}

test('硅基流动按模型映射 image_size，读取 images[0].url 并转存', async t => {
  const { provider, transfers } = fixture(t, config('siliconflow', 'Kwai-Kolors/Kolors'), async (url, init) => {
    assert.equal(url, 'https://images.fixture.test/gateway/v1/images/generations');
    assert.equal(init.headers.Authorization, 'Bearer image-test-key');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.deepEqual(JSON.parse(init.body), {
      model: 'Kwai-Kolors/Kolors', prompt: '水彩\n秋日湖边\n低饱和', image_size: '768x1024',
    });
    return response({ images: [{ url: photoUrl }] });
  });
  assert.deepEqual(await provider(request), { assetId });
  assert.deepEqual(transfers, [['url', photoUrl]]);
});

test('OpenAI 兼容使用 size，URL 与 Base64 都交给媒体 Adapter', async t => {
  const inputs = [];
  const { provider, transfers } = fixture(t, config('openai', 'gpt-image-1',
    'https://images.fixture.test/v1/images/generations'), async (url, init) => {
    assert.equal(url, 'https://images.fixture.test/v1/images/generations');
    inputs.push(JSON.parse(init.body));
    return inputs.length === 1 ? response({ data: [{ url: photoUrl }] }) : response({ data: [{ b64_json: png }] });
  });
  assert.deepEqual(await provider({ ...request, aspectRatio: '9:16' }), { assetId });
  assert.deepEqual(await provider({ ...request, app: 'moments', aspectRatio: '16:9' }), { assetId });
  assert.deepEqual(inputs, [
    { model: 'gpt-image-1', prompt: '水彩\n秋日湖边\n低饱和', size: '1024x1536' },
    { model: 'gpt-image-1', prompt: '胶片\n秋日湖边', size: '1536x1024' },
  ]);
  assert.deepEqual(transfers[0], ['url', photoUrl]);
  assert.ok(transfers[1][1] instanceof Blob);
  assert.equal(transfers[1][1].type, 'image/png');
  assert.equal(Buffer.from(await transfers[1][1].arrayBuffer()).toString('base64'), png);
});

test('未知兼容模型只接受保守方图，非空 references 明确拒绝', async t => {
  const { provider, transfers } = fixture(t, config('openai', 'partner-model', 'https://images.fixture.test'), async (url, init) => {
    assert.equal(url, 'https://images.fixture.test/v1/images/generations');
    assert.equal(JSON.parse(init.body).size, '1024x1024');
    return response({ data: [{ url: photoUrl }] });
  });
  await assert.rejects(provider(request), { code: 'unsupported_aspect_ratio' });
  await assert.rejects(provider({ ...request, references: ['reference-id'] }), { code: 'unsupported_reference_images' });
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  await provider({ ...request, aspectRatio: '1:1' });
  assert.equal(globalThis.fetch.mock.callCount(), 1);
  assert.equal(transfers.length, 1);
});

test('没有媒体配置时不发请求，拒绝明文配置地址和内嵌凭证', async t => {
  const { provider } = fixture(t, config('siliconflow', 'Kwai-Kolors/Kolors'), () => assert.fail('发出了生图请求'), { configured: false });
  await assert.rejects(provider(request), { code: 'media_not_configured' });
  assert.throws(() => config('openai', 'gpt-image-1', 'http://images.fixture.test'), /HTTPS/);
  assert.throws(() => config('openai', 'gpt-image-1', 'https://user:pass@images.fixture.test'), /HTTPS/);
});

test('供应商响应错误和非法 Base64 不会触发转存，错误不带上游响应内容', async t => {
  let calls = 0;
  const { provider, transfers } = fixture(t, config('openai', 'gpt-image-1'), async () =>
    ++calls === 1
      ? new Response('upstream-private-data', { status: 429 })
      : response({ data: [{ b64_json: btoa('not an image') }] }));
  await assert.rejects(provider(request), error =>
    error.code === 'image_provider_http' && error.message.includes('429') && !error.message.includes('upstream-private-data'));
  await assert.rejects(provider(request), { code: 'invalid_image_response' });
  assert.equal(transfers.length, 0);
});
