import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { db } from '../js/db.js';
import { formatChatTimeContext } from '../js/deeptalk-context.js';
import { generateDeepTalk, readDeepTalkThread, saveDeepTalkSettings, selectedReply } from '../js/deeptalk.js';

const now = Date.parse('2026-12-02T13:30:00Z');
const minute = 60_000;
const block = duration => '<time_context>\n当前时间：2026-12-02 21:30\n时区：Asia/Shanghai\n' +
  '距离用户上一条消息：' + duration + '\n</time_context>';

test('时间区块处理首条、分钟、小时、跨日、多日以及时间戳异常', () => {
  for (const [previous, duration] of [
    [undefined, '无上一条消息'], [now - 5000, '5秒'], [now - 5 * minute, '5分钟'],
    [now - 42 * minute, '42分钟'], [now - 192 * minute, '3小时12分钟'],
    [now - 24 * 60 * minute, '1天'], [now - 27 * 60 * minute, '1天3小时'],
    [now - (3 * 1440 + 62) * minute, '3天1小时2分钟'], [now + minute, '未知'],
  ]) assert.equal(formatChatTimeContext(now, previous), block(duration));
  assert.equal(formatChatTimeContext(now, undefined, { timeZone: '无效时区' }), block('无上一条消息'));

  const midnight = Date.parse('2026-12-02T16:10:00Z');
  assert.match(formatChatTimeContext(midnight, midnight - 20 * minute), /2026-12-03 00:10[\s\S]*20分钟/);
  const daylightChange = Date.parse('2026-03-08T07:15:00Z');
  assert.match(formatChatTimeContext(daylightChange, daylightChange - 30 * minute,
    { timeZone: 'America/New_York' }), /2026-03-08 03:15[\s\S]*America\/New_York[\s\S]*30分钟/);
});

test('每轮只在现有主模型请求里携带时间，历史和重写沿用原始发言', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const connection = { id: 'clock', model: 'gpt-5.6-sol:flex', format: 'openai', stream: true,
    apiKey: 'fixture', baseUrl: 'https://example.test/v1' };
  await db.put('connections', connection);
  await saveDeepTalkSettings({ connectionId: connection.id, autoSearchMemory: false, autoWriteLongTermMemory: false });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    const done = { choices: [{ delta: { content: '收到。' }, finish_reason: 'stop' }] };
    return new Response('data: ' + JSON.stringify(done) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });

  await generateDeepTalk({ text: '第一条发言' });
  assert.equal(requests[0].messages.at(-1).content, block('无上一条消息') + '\n\n第一条发言');

  t.mock.timers.tick(192 * minute);
  const second = await generateDeepTalk({ text: '第二条发言' });
  assert.equal(selectedReply(second).text, '收到。');
  assert.deepEqual(requests[1].messages.slice(1, -1), [
    { role: 'user', content: '第一条发言' }, { role: 'assistant', content: '收到。' },
  ]);
  assert.equal(requests[1].messages.at(-1).content,
    block('3小时12分钟').replace('2026-12-02 21:30', '2026-12-03 00:42') + '\n\n第二条发言');

  t.mock.timers.tick(5 * minute);
  await saveDeepTalkSettings({ timeZone: 'UTC' });
  await generateDeepTalk({ turnId: second.id });
  assert.match(requests[2].messages.at(-1).content, /2026-12-02 16:47\n时区：UTC\n距离用户上一条消息：3小时12分钟/);
  assert.equal(requests.length, 3);
  const history = await readDeepTalkThread();
  assert.deepEqual(history.turns.map(turn => turn.text), ['第一条发言', '第二条发言']);
  assert.doesNotMatch(JSON.stringify(history), /<time_context>|距离用户上一条消息/);
});
