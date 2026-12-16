import { test } from 'node:test';
import assert from 'node:assert/strict';
import { streamChat, supportsVisionInput, tidyMessages } from '../js/api.js';
import { visionSelection } from '../js/deeptalk-images.js';

const image = { type: 'image_url', image_url: { url: 'data:image/webp;base64,AAAA' } };
const text = text => ({ type: 'text', text });
const connection = { format: 'auto', model: 'test-model', baseUrl: 'https://router.test/v1', apiKey: 'test', stream: false };

test('相邻同角色消息保留多模态顺序，字符串请求保持兼容', async t => {
  const messages = [null, { role: 'user', content: '先读这句' },
    { role: 'user', content: [text('然后看图'), image] }, { role: 'user', content: '再回答' },
    { role: 'assistant', content: [text('<think>隐藏</think>可见')] }];
  const expected = [{ role: 'user', content: [text('先读这句'), text('然后看图'), image, text('再回答')] },
    { role: 'assistant', content: [text('可见')] }];
  assert.deepEqual(tidyMessages(messages), expected);
  assert.equal(tidyMessages([{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }])[0].content, 'a\n\nb');
  const post = t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    assert.deepEqual(JSON.parse(body).messages, expected);
    return Response.json({ choices: [{ message: { content: '回答' } }] });
  });
  assert.equal(supportsVisionInput(connection), false);
  assert.equal(supportsVisionInput({ ...connection, visionInput: true, format: 'anthropic' }), false);
  assert.equal(supportsVisionInput({ ...connection, visionInput: true, format: 'vertex' }), true);
  await assert.rejects(streamChat(connection, { messages }), /切换到支持图片/);
  assert.equal(post.mock.callCount(), 0);
  await streamChat({ ...connection, visionInput: true }, { messages });
  assert.equal(post.mock.callCount(), 1);
});

test('只扫描前两个用户轮，按锚点优先和轮内原序去重计数', () => {
  const attachment = assetId => ({ type: 'image', assetId });
  const turn = (id, ...assets) => ({ id, attachments: assets.map(attachment) });
  const anchor = turn('anchor', 'a', 'b');
  const history = [turn('old', 'c'), turn('prior', 'd', 'e'), turn('latest', 'a', 'f', 'b', 'g', 'h')];
  const ids = history.map(row => row.id);
  assert.deepEqual(visionSelection(anchor, history, ids, 6).map(({ index, attachments }) =>
    [index, attachments.map(item => item.assetId)]), [[6, ['a', 'b']], [4, ['f', 'g']]]);
  assert.deepEqual(visionSelection(turn('anchor'), history.slice(0, 2), ids, 4).at(-1).attachments.map(item => item.assetId), ['c']);
  assert.deepEqual(visionSelection(turn('anchor'), [...history.slice(0, 2), turn('latest')], ids, 6)
    .flatMap(group => group.attachments.map(item => item.assetId)), ['d', 'e']);
});
