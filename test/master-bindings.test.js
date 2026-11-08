import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MasterBindings } from '../src/master-bindings.js';
import { ConfigStore, validateConfig } from '../src/config.js';
import { isMaster } from '../src/identity.js';
import { canManageSettings } from '../src/chat-settings.js';
import { createGuobaSupport } from '../guoba.support.js';
import { createCommandPlugin } from '../src/commands.js';
import { fixture, payload, config } from './helpers.js';

const openid = '12345678901234567890123456789012';
const principal = 'qqbot:123456:group-user:' + openid;
const owner = '10001';
const Result = { ok: (data, message) => ({ ok: true, data, message }), error: message => ({ ok: false, message }) };
async function setup(t, patch = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'qqbot-binding-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const store = new ConfigStore(path.join(directory, 'private'));
  await store.save({ appId: '123456', appSecret: 'UNIT_TEST_SECRET', ...patch });
  let now = 1000, masters = [owner], reloads = 0;
  const bindings = new MasterBindings({ now: () => now });
  const support = createGuobaSupport({ store, bindings, getMasterQQ: () => masters, reload: async () => { reloads++; } });
  const f = fixture(); t.after(() => f.registry.dispose());
  const event = await f.mapper.dispatch(payload());
  const request = () => bindings.request(event, config(), masters);
  return { store, bindings, info: support.configInfo, event, request, expire: () => { now += 600000; }, masters: value => { masters = value; }, reloads: () => reloads };
}

test('request is idempotent and does not authorize; Guoba confirms and persists a scoped owner association', async t => {
  const f = await setup(t); const request = f.request();
  assert.equal(f.request().code, request.code); assert.equal(f.event.isMaster, false);
  assert.deepEqual((await f.store.read()).config.masterUserMappings, {});
  await f.info.getConfigData();
  const fields = JSON.parse(JSON.stringify(f.info.schemas));
  assert.equal(fields.find(item => item.field === 'bindingRequest').componentProps.options[0].value, request.code);
  assert.deepEqual(fields.find(item => item.field === 'bindingMasterQQ').componentProps.options, [{ label: owner, value: owner }]);
  const result = await f.info.setConfigData({ bindingRequest: request.code, bindingMasterQQ: owner }, { Result });
  assert.equal(result.ok, true); assert.equal(f.reloads(), 1); assert.equal(f.bindings.list().length, 0);
  const { config: saved, appSecret } = await f.store.read();
  assert.deepEqual(saved.masterUserMappings, { [principal]: owner }); assert.equal(appSecret, 'UNIT_TEST_SECRET');
  assert.equal(isMaster(saved, 'group', openid, [10001]), true);
  assert.equal(isMaster(saved, 'c2c', openid, [10001]), false);
  assert.equal(isMaster({ ...saved, appId: '999999' }, 'group', openid, [10001]), false);
  const publicData = await f.info.getConfigData();
  assert.equal(publicData.masterUserMappings, undefined); assert.equal(publicData.bindingRequest, '');
  assert.ok(publicData.boundMasters.includes(owner));
  assert.equal(JSON.stringify(result).includes(openid), false);
  assert.equal(JSON.stringify(publicData).includes('UNIT_TEST_SECRET'), false);
});

test('expired, consumed, forged and wrong-AppID requests fail atomically and do not reload', async t => {
  const f = await setup(t); const request = f.request(); const before = await fs.readFile(f.store.filename, 'utf8');
  for (const input of [{ bindingRequest: 'fake', bindingMasterQQ: owner }, { bindingRequest: request.code }, { bindingMasterQQ: owner }, { bindingRequest: request.code, bindingMasterQQ: '10002' }, { appId: '777777', appSecret: 'OTHER_TEST_SECRET', bindingRequest: request.code, bindingMasterQQ: owner }, { masterUserMappings: { [principal]: owner } }]) {
    assert.equal((await f.info.setConfigData(input, { Result })).ok, false);
    assert.equal(await fs.readFile(f.store.filename, 'utf8'), before);
  }
  f.expire(); assert.equal((await f.info.setConfigData({ bindingRequest: request.code, bindingMasterQQ: owner }, { Result })).ok, false);
  assert.equal(f.reloads(), 0);
});

test('confirmation rechecks the live host master list, consumes once, and retains a request after a rejected save', async t => {
  const f = await setup(t); const request = f.request();
  f.masters([]); assert.equal((await f.info.setConfigData({ bindingRequest: request.code, bindingMasterQQ: owner }, { Result })).ok, false);
  assert.equal(f.bindings.list().length, 1);
  f.masters([owner]); assert.equal((await f.info.setConfigData({ bindingRequest: request.code, bindingMasterQQ: owner }, { Result })).ok, true);
  assert.equal((await f.info.setConfigData({ bindingRequest: request.code, bindingMasterQQ: owner }, { Result })).ok, false);
});

test('data-only aliases stay unprivileged; confirmed bindings share data and live authority without trusting user_id assignments', async t => {
  let masters = [10001];
  const f = fixture({ masterUserMappings: { [principal]: owner } }, { getMasterQQ: () => masters }); t.after(() => f.registry.dispose());
  const event = await f.mapper.dispatch(payload());
  assert.equal(event.user_id, owner); assert.equal(event.isMaster, true); assert.equal(canManageSettings(event, f.cfg, masters), true);
  event.user_id = '10002'; event.isMaster = false; assert.equal(event.isMaster, true);
  masters = []; assert.equal(event.isMaster, false); event.isMaster = true; assert.equal(event.isMaster, false);
  assert.equal(canManageSettings(event, f.cfg, [10001]), false);
  const data = fixture({ userIdMappings: { [principal]: owner } }, { getMasterQQ: () => [10001] }); t.after(() => data.registry.dispose());
  const onlyData = await data.mapper.dispatch(payload()); assert.equal(onlyData.user_id, owner); assert.equal(onlyData.isMaster, false);
  const stranger = await f.mapper.dispatch(payload('group', { id: 'claim', author: { member_openid: owner }, content: '#QQBot绑定主人 ' + owner }));
  stranger.isMaster = true; assert.equal(stranger.isMaster, false);
});

test('Guoba revocation removes only master association and preserves pre-existing user data aliases', async t => {
  const f = await setup(t, { userIdMappings: { [principal]: owner }, masterUserMappings: { [principal]: owner } });
  const result = await f.info.setConfigData({ bindingRevoke: principal }, { Result }); assert.equal(result.ok, true);
  const saved = (await f.store.read()).config;
  assert.deepEqual(saved.masterUserMappings, {}); assert.deepEqual(saved.userIdMappings, { [principal]: owner });
  assert.equal(isMaster(saved, 'group', openid, [owner]), false);
});

test('confirmed association cannot overwrite another data owner or introduce ambiguous reverse lookup', async t => {
  for (const userIdMappings of [{ [principal]: '10002' }, { 'qqbot:123456:group-user:other': owner }]) {
    const f = await setup(t, { userIdMappings }); const request = f.request();
    assert.equal((await f.info.setConfigData({ bindingRequest: request.code, bindingMasterQQ: owner }, { Result })).ok, false);
    assert.deepEqual((await f.store.read()).config.masterUserMappings, {});
  }
  for (const masterUserMappings of [null, [], { bad: owner }, { [principal]: 10001 }, { [principal]: owner, 'qqbot:123456:group-user:other': owner }]) assert.throws(() => validateConfig({ masterUserMappings }), { code: 'CONFIG_INVALID' });
  assert.throws(() => validateConfig({ userIdMappings: { [principal]: '10002' }, masterUserMappings: { [principal]: owner } }), { code: 'CONFIG_INVALID' });
});

test('request limits and scope validation prevent uncontrolled allocations and cross-scene grants', async t => {
  const f = await setup(t); const bindings = new MasterBindings({ max: 1 });
  bindings.request(f.event, config());
  for (const event of [{ ...f.event, adapter: 'other' }, { ...f.event, self_id: 'qqbot:other' }, { ...f.event, qqbot: { ...f.event.qqbot, scope: 'other' } }, { ...f.event, qqbot: { ...f.event.qqbot, appId: '777' } }]) assert.throws(() => bindings.request(event, config()), { code: 'BINDING_INVALID' });
  const other = { ...f.event, qqbot: { ...f.event.qqbot, userOpenid: 'other' } };
  assert.throws(() => bindings.request(other, config()), { code: 'BINDING_BUSY' });
  assert.deepEqual(bindings.request(f.event, config({ masterGroupOpenids: [openid] })), { authorized: true });
});

test('chat command only creates a request and never prints a QQ, OpenID or secret', async t => {
  const f = await setup(t); const sent = [];
  const Plugin = class { constructor(options) { Object.assign(this, options); } };
  const Commands = createCommandPlugin(Plugin, { getRuntime: () => ({ store: f.store, bindings: f.bindings, getMasterQQ: () => [owner] }) });
  const commands = new Commands();
  assert.equal(commands.rule.find(item => item.fnc === 'bindMaster').permission, undefined);
  await commands.bindMaster({ ...f.event, reply: async text => sent.push(text) });
  assert.equal(sent.length, 1); assert.ok(sent[0].includes(f.bindings.list()[0].code));
  assert.equal(sent[0].includes(openid), false); assert.equal(sent[0].includes(owner), false);
  assert.ok(sent[0].includes('\n')); assert.deepEqual((await f.store.read()).config.masterUserMappings, {});
});

test('concurrent confirmations preserve both owners and unrelated private fields', async t => {
  const f = await setup(t); f.masters([owner, '10002']);
  const first = f.request();
  const second = f.bindings.request({ ...f.event, qqbot: { ...f.event.qqbot, userOpenid: 'another' } }, config());
  const results = await Promise.all([f.info.setConfigData({ bindingRequest: first.code, bindingMasterQQ: owner }, { Result }), f.info.setConfigData({ bindingRequest: second.code, bindingMasterQQ: '10002' }, { Result })]);
  assert.ok(results.every(item => item.ok));
  assert.deepEqual((await f.store.read()).config.masterUserMappings, { [principal]: owner, 'qqbot:123456:group-user:another': '10002' });
  assert.equal((await f.store.read()).appSecret, 'UNIT_TEST_SECRET');
});
