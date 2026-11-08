import test from 'node:test';
import assert from 'node:assert/strict';
import { harness } from './harness.js';
import { payload } from '../helpers.js';
import { canManageSettings } from '../../src/chat-settings.js';
import { createCommandPlugin } from '../../src/commands.js';
import { MasterBindings } from '../../src/master-bindings.js';

const principal = 'qqbot:123456:group-user:12345678901234567890123456789012';

test('real Miao master-only rules and adapter settings agree on verified host-owner association and live revocation', async t => {
  const f = await harness(t, { adapterConfig: { masterUserMappings: { [principal]: '10001' } } });
  const seen = [];
  class Probe extends f.Plugin {
    constructor() { super({ name: 'bound-owner', event: 'message.*', rule: [{ reg: '^#测试$', fnc: 'run', permission: 'master', log: false }] }); }
    async run(event) { seen.push(event.user_id); return true; }
  }
  await f.loader.loadPlugin({ name: 'bound-owner' }, Probe);
  const accepted = await f.mapper.dispatch(payload()); await f.flush();
  assert.deepEqual(seen, ['10001']); assert.equal(canManageSettings(accepted, f.registry.config, f.cfg.masterQQ), true);
  await f.mapper.dispatch(payload('c2c')); await f.flush(); assert.equal(seen.length, 1);
  f.cfg.masterQQ = [];
  const revoked = await f.mapper.dispatch(payload('group', { id: 'after-revocation' })); await f.flush();
  assert.equal(revoked.isMaster, false); assert.equal(accepted.isMaster, false); assert.equal(seen.length, 1);
});

test('binding request is reachable through real host before owner authorization and settings query works after confirmation', async t => {
  const f = await harness(t, { adapterConfig: { masterUserMappings: { [principal]: '10001' } } });
  const bindings = new MasterBindings();
  const Commands = createCommandPlugin(f.Plugin, { getRuntime: () => ({ store: { read: async () => ({ config: f.registry.config }) }, bindings, getMasterQQ: () => f.cfg.masterQQ }) });
  await f.loader.loadPlugin({ name: 'owner-commands' }, Commands);
  await f.mapper.dispatch(payload('c2c', { content: '#QQBot绑定主人' })); await f.flush();
  assert.equal(bindings.list().length, 1); assert.equal(bindings.list()[0].scope, 'c2c');
  await f.mapper.dispatch(payload('group', { content: '#QQBot设置请求超时' })); await f.flush();
  assert.ok(f.api.calls.some(call => call.body?.content?.includes('请求超时：15 秒')));
});
