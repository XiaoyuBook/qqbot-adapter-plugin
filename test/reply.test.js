import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { imageSource, PassiveReply } from '../src/reply.js';
import { AdapterError } from '../src/errors.js';
import { fixture, payload, png, fakeApi, config, quietLogger, FakeTimers } from './helpers.js';

test('text, native segment array, Buffer image upload, srv_send_msg=false and linked msg_seq', async () => {
  const f = fixture(); const e = await f.mapper.dispatch(payload());
  const result = await e.reply(['text', { type: 'text', text: 'more' }, { type: 'image', file: png }]);
  assert.deepEqual(f.api.calls.map(c => c.route.split('/').at(-1)), ['files', 'messages']);
  assert.equal(f.api.calls[0].body.srv_send_msg, false); assert.equal(f.api.calls[0].body.file_data, png.toString('base64'));
  assert.deepEqual(f.api.calls[1].body, { msg_type: 7, content: 'textmore', media: { file_info: 'fake-file-info' }, msg_id: 'trigger-id', msg_seq: 1 });
  assert.deepEqual(result.message_ids, ['sent-2']); assert.equal(result.message_id, 'sent-2');
});
test('HTTPS image URL passes to platform without local fetching; local/base64/file:// accepted', async t => {
  assert.deepEqual(await imageSource('https://example.test/a.png', 1000), { url: 'https://example.test/a.png' });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qqbot-images-')); t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const filename = path.join(dir, 'image.png'); await fs.writeFile(filename, png);
  for (const source of [png, new Uint8Array(png), `base64://${png.toString('base64')}`, filename, pathToFileURL(filename).href]) assert.deepEqual(await imageSource(source, 1000), { file_data: png.toString('base64') });
});
test('reject non-image local data, oversized images, invalid URL and arbitrary objects', async () => {
  for (const source of [Buffer.from('{"appSecret":"FAKE_SECRET"}'), 'http://example.test/a.png', 'https://user:pass@example.test/a.png', 'https://127.0.0.1/a', 'base64://???', {}, undefined]) await assert.rejects(imageSource(source, 1000), { code: 'IMAGE_INVALID' });
  await assert.rejects(imageSource(png, 1), { code: 'IMAGE_TOO_LARGE' });
});
test('unsupported mixed arrays preflight before sending text; one honest feedback and false', async () => {
  const f = fixture(); const e = await f.mapper.dispatch(payload());
  for (const message of [['should-not-send', { type: 'xml', data: 'anything' }], { type: 'node', data: [] }, { type: 'at', qq: '123' }, { type: 'location', data: [] }]) assert.equal(await e.reply(message), false);
  assert.equal(f.api.calls.length, 1); assert.match(f.api.calls[0].body.content, /消息格式无效/); assert.equal(e.qqbot.lastError.code, 'UNSUPPORTED_MESSAGE');
});
test('boolean quote fallback and native recall options survive the Miao wrapper', async () => {
  const timers = new FakeTimers(); const f = fixture({}, { timers }); const e = await f.mapper.dispatch(payload()); const original = e.reply;
  e.reply = async (message, quote, _data = {}) => original(message, quote);
  const quoted = await e.reply('quote', true); assert.ok(quoted.message_id); assert.deepEqual(quoted.warnings, ['quote_display_unavailable']);
  assert.equal(await e.reply('button', false, { button: [] }), false); assert.ok((await e.reply('recall', false, { recallMsg: 1 })).message_id);
  assert.equal(f.api.calls.length, 3); assert.equal(e.qqbot.lastError.code, 'UNSUPPORTED_OPTIONS');
  const ok = await e.reply('plain', false, {}); assert.ok(ok.message_id); assert.equal(f.api.calls.at(-1).body.content, 'plain');
  await timers.tick(1000); assert.equal(f.api.calls.at(-1).method, 'DELETE'); f.registry.dispose();
});
test('explicit group self mention stays visible; private self mention degrades and invalid IDs fail', async () => {
  for (const scope of ['c2c', 'group']) {
    const f = fixture(); const e = await f.mapper.dispatch(payload(scope));
    const result = await e.reply([{ type: 'at', qq: 0, id: e.user_id }, 'QR', { type: 'image', file: png }]);
    assert.ok(result.message_id);
    const message = f.api.calls.find(call => call.route.endsWith('/messages'));
    assert.equal(message.body.msg_id, 'trigger-id');
    if (scope === 'group') {
      assert.equal(result.warnings, undefined); assert.equal(result.total_parts, 1);
      assert.match(message.body.markdown.content, /^<qqbot-at-user[^\n]+\nQR\n!\[图片/);
    } else { assert.deepEqual(result.warnings, ['private_self_mention_omitted']); assert.equal(message.body.content, 'QR'); }
    assert.equal(await e.reply([{ type: 'at', qq: 'other-user' }, 'no']), false);
    const everyone = await e.reply([{ type: 'at', qq: 'all' }, 'announcement']);
    if (scope === 'group') { assert.ok(everyone.message_id); assert.match(f.api.calls.at(-1).body.markdown.content, /<qqbot-at-everyone \/>/); }
    else assert.equal(everyone, false);
  }
});
test('recall uses DELETE without consuming a passive reply slot or reporting unsupported', async () => {
  const f = fixture(); const e = await f.mapper.dispatch(payload('c2c'));
  assert.equal(await e.friend.recallMsg('sent-id'), true); assert.equal(e.qqbot.lastError, null);
  assert.equal(f.api.calls.length, 1); assert.equal(f.api.calls[0].method, 'DELETE'); assert.equal(f.api.calls[0].route, '/v2/users/c2c-openid/messages/sent-id');
});
test('concurrent replies serialize same trigger seq, no retry after ambiguous delivery', async () => {
  const f = fixture(); const e = await f.mapper.dispatch(payload('c2c')); await Promise.all([e.reply('one'), e.friend.sendMsg('two'), e.reply('three')]);
  assert.deepEqual(f.api.calls.map(c => c.body.msg_seq), [1, 2, 3]);
  let attempts = 0; f.api.request = async () => { attempts++; throw new Error('FAKE_SECRET PRIVATE_CHAT'); };
  assert.equal(await e.reply('four'), false); assert.equal(attempts, 1); assert.equal(f.logger.records.join().includes('FAKE_SECRET'), false); assert.equal(e.qqbot.lastError.code, 'API_RESPONSE');
});
test('expiry and offline state have no fabricated success', async () => {
  let now = 0; const api = fakeApi(); const errors = [];
  const expired = new PassiveReply({ api, config: config(), scope: 'group', target: 'g', messageId: 'x', createdAt: 0, now: () => now, onError: e => errors.push(e) });
  now = 240001; assert.equal(await expired.send('expired'), false); assert.equal(errors.at(-1).code, 'REPLY_EXPIRED');
  const offline = new PassiveReply({ api, config: config(), online: () => false, onError: e => errors.push(e) });
  assert.equal(await offline.send('offline'), false); assert.equal(errors.at(-1).code, 'OFFLINE');
});
test('Unicode text split preserves codepoints and sends each part in order', async () => {
  const f = fixture(); const e = await f.mapper.dispatch(payload());
  const text = '😀'.repeat(1501); await e.reply(text); assert.equal(f.api.calls[0].body.content, '😀'.repeat(1500)); assert.equal(f.api.calls[1].body.content, '😀');
  const result = await e.reply('x'.repeat(6000));
  assert.equal(result.completed_parts, 4);
  assert.deepEqual(f.api.calls.map(call => call.body.msg_seq), [1, 2, 3, 4, 5, 6]);
});

test('the platform decides whether to accept later group replies to the same trigger', async () => {
  const f = fixture({ maxReplies: 1 }); const e = await f.mapper.dispatch(payload());
  const request = f.api.request.bind(f.api);
  let rejected = 0;
  f.api.request = async (method, route, body) => {
    if (body?.msg_seq === 6) {
      rejected++;
      throw new AdapterError('API_REJECTED', { status: 429, platformCode: 123 });
    }
    return request(method, route, body);
  };
  for (let i = 0; i < 5; i++) assert.ok((await e.reply('progress')).message_id);
  const result = await e.reply('sixth', false, { receipt: true });
  assert.equal(rejected, 1);
  assert.equal(result.failure.delivery, 'rejected');
  assert.equal(result.failure.platformCode, 123);
  assert.ok((await e.reply('later progress')).message_id);
  assert.deepEqual(f.api.calls.map(call => call.body.msg_seq), [1, 2, 3, 4, 5, 7]);
});
test('missing upload result or platform failure never claims image success or auto-retries', async () => {
  const f = fixture(); const e = await f.mapper.dispatch(payload()); f.api.request = async () => ({});
  assert.equal(await e.reply({ type: 'image', file: png }), false); assert.equal(e.qqbot.lastError.code, 'API_RESPONSE');
  f.api.request = async () => { throw new AdapterError('API_REJECTED', { status: 403, platformCode: 123 }); };
  assert.equal(await e.reply('text'), false); assert.equal(e.qqbot.lastError.status, 403); assert.equal(e.qqbot.lastError.platformCode, 123);
});
test('optional unsupported contact APIs stay absent; required rejected operations stay explicit', async () => {
  const f = fixture(); const e = await f.mapper.dispatch(payload());
  assert.equal(e.getAvatarUrl, undefined); assert.equal(e.member.getAvatarUrl, undefined);
  assert.throws(() => e.group.muteAll(), { code: 'GROUP_WHOLE_MUTE_UNSUPPORTED' });
  for (const object of [e.group, e.member]) for (const name of ['getChatHistory', 'getAvatarUrl', 'getFileUrl', 'setCard', 'pokeMember']) assert.equal(object[name], undefined);
  assert.throws(() => e.bot.sendGroupMsg(e.group_id, 'proactive'), { code: 'PASSIVE_ONLY' });
});
