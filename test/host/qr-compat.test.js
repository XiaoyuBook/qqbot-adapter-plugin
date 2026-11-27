import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import vm from 'node:vm';
import lodash from 'lodash';
import moment from 'moment';
import { segment } from 'icqq';
import { harness, source } from './harness.js';
import { payload, png } from '../helpers.js';
import { patchQrLogSource } from '../../scripts/prepare-qr-log-patch.mjs';
import { patchXiaoyaoQr } from '../../scripts/prepare-xiaoyao-qr-patch.mjs';

async function qrModules({ timers, logs, Model, renders = [], gsCfg = {}, hostBinding }) {
  const redisData = new Map();
  const log = value => logs.push(value);
  const context = vm.createContext({ Buffer, console, segment, process: { cwd: () => '/isolated' }, Bot: { logger: { mark: log, warn: log } }, redis: { get: async key => redisData.get(key) ?? null, set: async (key, value) => redisData.set(key, value), del: async key => redisData.delete(key) }, setTimeout: callback => { timers.push(callback); return timers.length; } });
  const cache = new Map();
  const synthetic = (key, values) => {
    if (!cache.has(key)) cache.set(key, new vm.SyntheticModule(Object.keys(values), function () { for (const [name, value] of Object.entries(values)) this.setExport(name, value); }, { context }));
    return cache.get(key);
  };
  async function load(file, transform = value => value) {
    if (cache.has(file)) return cache.get(file);
    const module = new vm.SourceTextModule(transform(await source('xiaoyao', file)), {
      context, identifier: file, importModuleDynamically: async specifier => {
        assert.equal(specifier, 'file:///isolated/plugins/genshin/model/user.js');
        assert.ok(hostBinding);
        const binding = synthetic('host-binding', { default: hostBinding });
        await binding.link(() => {});
        await binding.evaluate();
        return binding;
      }
    });
    cache.set(file, module);
    await module.link(async specifier => {
      if (specifier === 'lodash') return synthetic('lodash', { default: lodash });
      if (specifier === 'moment') return synthetic('moment', { default: moment });
      if (specifier.endsWith('/Changelog.js')) return synthetic('version', { isV3: true, currentVersion: 'test', yunzaiVersion: '3.1.3' });
      if (specifier.endsWith('/index.js')) return synthetic('cfg', { Cfg: { get: () => 0, scale: () => '' }, Data: {} });
      if (specifier.endsWith('/Common.js')) return load('components/Common.js');
      if (specifier.endsWith('/mys/utils.js')) return load('model/mys/utils.js');
      if (specifier.endsWith('/mys/mysTool.js')) return loadPatched('model/mys/mysTool.js');
      if (specifier.endsWith('gsCfg.js')) return synthetic('gsCfg', { default: { getfileYaml: () => ({}), ...gsCfg } });
      if (['fs', 'node:fs', 'yaml', '../model/mys/mihoyoApi.js'].includes(specifier)) return synthetic(specifier, { default: {} });
      if (specifier === '../model/user.js') return synthetic('user-model', { default: Model });
      if (specifier === '../components/Data.js') return synthetic('data', { default: { createDir() {} } });
      if (specifier.endsWith('/lib/puppeteer/puppeteer.js')) {
        if (cache.has('miao-renderer')) return cache.get('miao-renderer');
        const wrapper = new vm.SourceTextModule(await source('miao', 'lib/puppeteer/puppeteer.js'), { context });
        cache.set('miao-renderer', wrapper);
        await wrapper.link(specifier => {
          assert.equal(specifier, '../renderer/loader.js');
          return synthetic('renderer-backend', { default: { getRenderer: () => ({ render: async (name, data) => { renders.push({ name, data }); return png; } }) } });
        });
        await wrapper.evaluate(); return wrapper;
      }
      if (specifier.endsWith('/mhyTopUpLogin.js')) return cache.get('model/mhyTopUpLogin.js') ?? synthetic('model', { default: Model });
      if (specifier === './user.js') return synthetic('user', { bindStoken: async () => { throw new Error('No real account binding allowed in tests'); }, default: Model });
      throw new Error(`Unexpected QR fixture import: ${specifier}`);
    });
    await module.evaluate(); return module;
  }
  const loadPatched = file => load(file, input => patchXiaoyaoQr(file, Buffer.from(input)).toString('utf8'));
  return { load, loadPatched };
}

for (const scope of ['c2c', 'group']) test(`actual ${scope} QR handler, renderer wrappers and delayed recall retain QR through real Miao`, async t => {
  const f = await harness(t); const timers = [], logs = [], renders = [];
  class FakeMys {
    constructor(e) { this.e = e; }
    async qrCodeLogin() { await this.e.reply('Test login notice', true); return { data: { url: 'https://example.test/FAKE_QR', ticket: 'FAKE_TICKET' } }; }
    async GetQrCode() { return false; }
  }
  const modules = await qrModules({ timers, logs, renders, Model: FakeMys });
  const app = await modules.loadPatched('apps/mhyTopUpLogin.js');
  const renderer = await modules.load('adapter/render.js');
  let runs = 0;
  class QRProbe extends f.Plugin {
    constructor() { super({ name: 'isolated-qr', event: 'message.*', rule: [{ reg: app.namespace.rule.qrCodeLogin.reg, fnc: 'run', log: false }] }); }
    async run(e) { runs++; return app.namespace.qrCodeLogin(e, { render: renderer.namespace.render }); }
  }
  await f.loader.loadPlugin({ name: 'isolated-qr' }, QRProbe);
  const event = await f.mapper.dispatch(payload(scope, { content: '#扫码绑定' })); await f.flush();
  assert.equal(runs, 1); assert.equal(timers.length, 1);
  const messages = f.api.calls.filter(call => call.route.endsWith('/messages'));
  assert.equal(messages.length, 2); assert.equal(messages[0].body.msg_type, 0); assert.equal(messages[1].body.msg_type, scope === 'group' ? 2 : 7);
  if (scope === 'group') {
    assert.match(messages[1].body.markdown.content, /^<qqbot-at-user[^\n]+\n/);
    assert.ok(messages[1].body.markdown.content.includes('请扫码'));
    assert.equal(event.qqbot.compatibility.includes('group_self_mention_omitted'), false);
  } else { assert.ok(messages[1].body.content.includes('请扫码')); assert.ok(event.qqbot.compatibility.includes('private_self_mention_omitted')); }
  assert.equal(event.qqbot.compatibility.includes('quote_display_unavailable'), true);
  assert.equal(event.qqbot.lastError, null);
  assert.equal(renders.length, 1); assert.equal(renders[0].name, 'xiaoyao-cvs-plugin/qrCode/index');
  assert.equal(renders[0].data.imgType, 'png'); assert.equal(renders[0].data.url, 'https://example.test/FAKE_QR');
  assert.doesNotThrow(() => timers[0]());
  await event.reply('after timer'); assert.equal(event.qqbot.lastError, null);
  assert.equal(f.api.calls.some(call => call.method === 'DELETE'), true);
});

const secret = 'v2_FAKE_QR_TOKEN_NEVER_PRINT';
const loginToken = 'v2_FAKE_LTOKEN';
const cookieToken = 'v2_FAKE_COOKIE';
const accountId = '24680';
const mid = 'FAKE_MID';
const parseCookie = value => Object.fromEntries(value.split(';').filter(Boolean).map(pair => {
  const separator = pair.indexOf('=');
  return [pair.slice(0, separator), pair.slice(separator + 1)];
}));

async function finishQrSession({ failCookie = false, missingAccount = false, tokens = [{ name: 'stoken_v2', token: secret }] } = {}) {
  const logs = [], timers = [], replies = [], exchanges = [];
  let count = 0;
  class User {
    async getData(action, data, useStoredCookie) {
      if (action === 'qrCodeQuery') return { data: ++count === 1
        ? { status: 'Scanned', debug: secret }
        : { status: 'Confirmed', user_info: missingAccount ? undefined : { aid: accountId, mid }, tokens } };
      if (action === 'exchange') {
        assert.equal(useStoredCookie, false);
        exchanges.push(data.dstTokenType);
        assert.equal(data.token, secret);
        assert.equal(data.mid, mid);
        if (failCookie && data.dstTokenType === 4) return { retcode: -100, data: { token: { token: 'REJECTED' } } };
        return { retcode: 0, data: { token: { token: data.dstTokenType === 2 ? loginToken : cookieToken } } };
      }
      throw new Error('Unexpected request');
    }
  }
  const modules = await qrModules({ timers, logs, Model: User });
  const mod = await modules.loadPatched('model/mhyTopUpLogin.js');
  const session = new mod.namespace.default({ user_id: 'test-user', reply: async message => replies.push(message) });
  const pending = session.GetQrCode('FAKE_TICKET');
  for (let i = 0; i < 30; i++) { while (timers.length) timers.shift()(); await Promise.resolve(); }
  return { result: await pending, logs, exchanges, replies };
}

test('confirmed QR exchanges separate v2 credentials and logs only status', async () => {
  const { result, logs, exchanges } = await finishQrSession();
  assert.deepEqual(exchanges, [2, 4]);
  assert.deepEqual(parseCookie(result.stoken), { stoken: secret, stuid: accountId, mid, ltoken: loginToken });
  assert.deepEqual(parseCookie(result.cookie), {
    cookie_token_v2: cookieToken, account_mid_v2: mid, account_id_v2: accountId,
    ltoken_v2: loginToken, ltmid_v2: mid, ltuid_v2: accountId, account_id: accountId, ltuid: accountId
  });
  assert.equal(logs.length, 2);
  for (const value of [secret, loginToken, cookieToken]) assert.equal(logs.join('\n').includes(value), false);
});

test('QR rejects incomplete account info and unsuccessful exchanges before binding', async () => {
  for (const [options, exchanges] of [[{ missingAccount: true }, []], [{ failCookie: true }, [2, 4]]]) {
    const observed = await finishQrSession(options);
    assert.equal(observed.result, false);
    assert.deepEqual(observed.exchanges, exchanges);
    assert.match(observed.replies.at(-1), /#网页扫码绑定/);
    assert.match(observed.logs.at(-1), options.missingAccount ? /MID=false 账号ID=false/ : /type=4 失败 retcode=-100/);
    assert.doesNotMatch(observed.logs.at(-1), /FAKE|REJECTED/);
  }
});

test('App QR accepts typed or unlabelled SToken responses without using a different token type', async () => {
  for (const tokens of [[{ token_type: 2, token: loginToken }, { token_type: 1, token: secret }], [{ token: secret }]]) {
    const observed = await finishQrSession({ tokens });
    assert.equal(parseCookie(observed.result.stoken).stoken, secret);
  }
  const observed = await finishQrSession({ tokens: [{ token_type: 2, token: loginToken }] });
  assert.equal(observed.result, false);
  assert.deepEqual(observed.exchanges, []);
  assert.match(observed.logs.at(-1), /SToken=false/);
});

test('web QR reads direct cookies and binds them through the private game account path', async () => {
  const timers = [], logs = [], calls = [], binds = [], replies = [];
  class User {
    async getData(action, data) {
      calls.push([action, data.flow]);
      if (action === 'qrCodeLogin') return { retcode: 0, data: { ticket: 'FAKE_TICKET', url: 'https://example.test/qr' } };
      assert.equal(action, 'qrCodeQuery');
      assert.equal(data.ticket, 'FAKE_TICKET');
      return {
        data: { status: 'Confirmed', user_info: { aid: accountId, mid }, tokens: [] },
        qrCookies: ['ltoken_v2=' + loginToken + '=; Path=/; Secure', 'cookie_token_v2=' + cookieToken, 'unrelated=discard']
      };
    }
  }
  class HostBinding {
    constructor(event) { this.event = event; }
    async bing() { binds.push({ userId: this.event.user_id, cookie: this.event.ck }); }
  }
  const modules = await qrModules({ timers, logs, Model: User, hostBinding: HostBinding });
  await modules.loadPatched('model/mhyTopUpLogin.js');
  const renderer = await modules.load('adapter/render.js');
  const app = await modules.loadPatched('apps/mhyTopUpLogin.js');
  const msg = '#网页扫码绑定';
  assert.match(msg, new RegExp(app.namespace.rule.qrCodeLogin.reg));
  const event = { msg, user_id: '10001', isPrivate: true, reply: async value => replies.push(value) };
  const flow = app.namespace.qrCodeLogin(event, { render: renderer.namespace.render });
  for (let step = 0; step < 50; step++) {
    while (timers.length) timers.shift()();
    await Promise.resolve();
  }
  assert.equal(await flow, true);
  assert.deepEqual(calls, [['qrCodeLogin', 'web'], ['qrCodeQuery', 'web']]);
  assert.equal(binds.length, 1);
  assert.equal(binds[0].userId, event.user_id);
  assert.equal(parseCookie(binds[0].cookie).ltoken_v2, loginToken + '=');
  assert.equal(parseCookie(binds[0].cookie).cookie_token_v2, cookieToken);
  assert.doesNotMatch(binds[0].cookie, /unrelated|Path=/);
});

test('binding queries both games with the exchanged cookie and saves roles under the existing user ID', async () => {
  const { result } = await finishQrSession();
  const calls = [], saves = [], replies = [];
  class User {
    constructor(event) { this.e = event; }
    async cookie() {}
    getDataList(game) { return [{ game }]; }
    async getData(action, data) {
      assert.equal(action, 'userGameInfo');
      assert.equal(this.e.cookie, result.cookie);
      calls.push(data.game);
      if (data.game === '原神') {
        return { retcode: 0, data: { list: [{ game_uid: '123456789', region_name: '天空岛', region: 'cn_gf01' }] } };
      }
      return { retcode: 0, data: {} };
    }
  }
  const modules = await qrModules({
    timers: [], logs: [], Model: User, gsCfg: { saveBingStoken: (id, data) => saves.push({ id, data }) }
  });
  const model = await modules.loadPatched('model/user.js');
  User.prototype.seachUid = model.namespace.default.prototype.seachUid;
  const app = await modules.loadPatched('apps/user.js');
  const event = { user_id: '10001', isPrivate: true, msg: result.stoken, reply: async message => replies.push(message) };
  await app.namespace.bindStoken(event, '1', result.cookie);
  assert.deepEqual(calls, ['崩坏星穹铁道', '原神']);
  assert.equal(saves.length, 1);
  assert.equal(saves[0].id, '10001');
  assert.equal(saves[0].data['123456789'].stoken, secret);
  assert.equal(saves[0].data['123456789'].ltoken, loginToken);
  assert.match(replies.at(-1), /stoken绑定成功/);
});

test('private cookie refresh uses v2 fields for QR accounts and retains the legacy request for v1 accounts', async () => {
  const calls = [], replies = [];
  const v2Account = { uid: '123456789', stuid: accountId, stoken: secret, mid };
  const legacyAccount = { uid: '234567890', stuid: '35790', stoken: 'FAKE_LEGACY_STOKEN', ltoken: 'FAKE_LEGACY_LTOKEN' };
  class User {
    async getData(action, data) {
      calls.push([action, data.dstTokenType]);
      if (action === 'exchange') {
        return { retcode: 0, data: { token: { token: data.dstTokenType === 2 ? loginToken : cookieToken } } };
      }
      assert.equal(action, 'bbsGetCookie');
      return { retcode: 0, data: { cookie_token: 'FAKE_LEGACY_COOKIE' } };
    }
  }
  const modules = await qrModules({
    timers: [], logs: [], Model: User,
    gsCfg: { getUserStoken: () => ({ v2Account, duplicate: { ...v2Account, uid: '345678901' }, legacyAccount }) }
  });
  const app = await modules.loadPatched('apps/user.js');
  const event = {
    user_id: '10001', isPrivate: true, msg: '#获取ck',
    friend: { makeForwardMsg: async messages => messages.map(item => item.message) },
    reply: async messages => replies.push(...messages)
  };
  await app.namespace.updCookie(event);
  assert.deepEqual(calls, [['exchange', 2], ['exchange', 4], ['bbsGetCookie', undefined]]);
  assert.equal(parseCookie(replies[1]).ltoken_v2, loginToken);
  assert.equal(parseCookie(replies[1]).cookie_token_v2, cookieToken);
  assert.equal(parseCookie(replies[3]).cookie_token, 'FAKE_LEGACY_COOKIE');
});

test('actual request layer reads confirmed web cookies and never logs credentials on failures', async () => {
  const logs = [], fakeSecret = 'FAKE_REQUEST_CREDENTIAL_NEVER_PRINT';
  let rejectNetwork = true;
  let confirmedWeb = false;
  const qrCookies = ['ltoken_v2=' + loginToken, 'cookie_token_v2=' + cookieToken];
  const log = { error: value => logs.push(value), debug: value => logs.push(value) };
  const context = vm.createContext({ Buffer, process: { cwd: () => '/isolated' }, logger: log, Bot: { logger: log } });
  const dependencies = {
    './utils.js': { default: { randomString: () => 'TEST_DEVICE', getServer: () => 'cn_gf01' } },
    md5: { default: () => 'test-md5' }, lodash: { default: lodash }, fs: { default: {} }, yaml: { default: {} },
    '../../components/index.js': { Data: {} }, '../gsCfg.js': { default: {} }, '../../components/Changelog.js': { isV3: true },
    './mysTool.js': { default: { pass_api: 'https://example.test', passVersion: 'test-sdk' } }, crypto: { default: crypto },
    'node-fetch': { default: async () => {
      if (rejectNetwork) throw new Error(`https://example.test/?stoken=${fakeSecret}`);
      if (confirmedWeb) return {
        ok: true, headers: { raw: () => ({ 'set-cookie': qrCookies }) },
        text: async () => JSON.stringify({ retcode: 0, data: { status: 'Confirmed' } })
      };
      return { ok: true, text: async () => JSON.stringify({ retcode: -1, data: fakeSecret }) };
    } }
  };
  const patched = patchXiaoyaoQr('model/mys/mihoyoApi.js', Buffer.from(await source('xiaoyao', 'model/mys/mihoyoApi.js')));
  const module = new vm.SourceTextModule(patched.toString('utf8'), { context });
  await module.link(specifier => {
    const exports = dependencies[specifier];
    if (!exports) throw new Error(`Unexpected request fixture import: ${specifier}`);
    return new vm.SyntheticModule(Object.keys(exports), function () { for (const [name, value] of Object.entries(exports)) this.setExport(name, value); }, { context });
  });
  await module.evaluate();
  const api = Object.create(module.namespace.default.prototype);
  api.apiMap = {};
  api.e = { uid: '123456789' };
  const route = api.getUrl('exchange', undefined, { dstTokenType: 4, token: fakeSecret, mid });
  assert.equal(route.url, 'https://example.test/account/ma-cn-session/app/exchange');
  assert.deepEqual(JSON.parse(route.body), { dst_token_type: 4, src_token: { token: fakeSecret, token_type: 1 }, mid });
  assert.equal(route.headers['x-rpc-sdk_version'], 'test-sdk');
  const web = api.getUrl('qrCodeQuery', undefined, { flow: 'web', ticket: 'FAKE_TICKET' });
  assert.equal(web.url, 'https://passport-api.miyoushe.com/account/ma-cn-passport/web/queryQRLoginStatus');
  assert.equal(web.headers['x-rpc-client_type'], '4');
  Object.assign(api, { e: { uid: 'test-uid' }, getBody: () => ({}), getAgent: async () => null, getUrl: () => ({ url: `https://example.test/?stoken=${fakeSecret}`, headers: { Cookie: fakeSecret }, body: fakeSecret }) });
  assert.equal(await api.getData('qrCodeQuery'), false);
  rejectNetwork = false;
  const result = await api.getData('qrCodeQuery');
  assert.equal(result.retcode, -1); assert.equal(result.data, fakeSecret); assert.equal(result.api, 'qrCodeQuery');
  confirmedWeb = true;
  assert.deepEqual((await api.getData('qrCodeQuery', { flow: 'web' })).qrCookies, qrCookies);
  assert.equal(logs.length, 2); assert.equal(logs.join('\n').includes(fakeSecret), false);
  assert.throws(() => patchQrLogSource('model/mys/mihoyoApi.js', Buffer.from('unreviewed source')), /Unexpected Xiaoyao source/);
});
