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

async function qrModules({ timers, logs, Model, renders = [], hostBinding, bindStoken }) {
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
      if (specifier.endsWith('/mhyTopUpLogin.js')) return synthetic('model', { default: Model });
      if (specifier === './user.js') return synthetic('user', { bindStoken: bindStoken ?? (() => assert.fail('Unexpected account binding')), default: Model });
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
  return [pair.slice(0, separator).trim(), pair.slice(separator + 1)];
}));

async function finishQrSession({ legacy = false, failCookie = false, missingAccount = false, tokens = [{ name: 'stoken_v2', token: secret }] } = {}) {
  const logs = [], timers = [], replies = [], exchanges = [];
  let count = 0;
  class User {
    async getData(action, data, useStoredCookie) {
      if (action === 'qrCodeQuery') return { data: ++count === 1
        ? { status: 'Scanned', debug: secret }
        : { status: 'Confirmed', user_info: missingAccount ? {} : { aid: accountId, mid }, tokens } };
      if (action === 'exchange') {
        assert.equal(useStoredCookie, false);
        exchanges.push(data.dstTokenType);
        assert.equal(data.token, secret);
        assert.equal(data.mid, mid);
        if (failCookie && data.dstTokenType === 4) return { retcode: -100, data: { detail: 'REJECTED' } };
        if (legacy) return { retcode: 0, data: data.dstTokenType === 2 ? { ltoken: loginToken } : { cookie_token: cookieToken } };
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
  assert.deepEqual(parseCookie((await finishQrSession({ legacy: true })).result.cookie), parseCookie(result.cookie));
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
    assert.match(observed.replies.at(-1), /stoken获取不完整|扫码登录失败/);
    assert.match(observed.logs.at(-1), options.missingAccount ? /MID=false 账号ID=false/ : /LToken=true retcode=0 CookieToken=false retcode=-100/);
    assert.doesNotMatch(observed.logs.at(-1), /FAKE|REJECTED/);
  }
});

test('upstream QR accepts its first-token fallback and passes both credentials to the existing binding handlers', async () => {
  const { result, exchanges } = await finishQrSession({ tokens: [{ name: 'session', token: secret }] });
  assert.deepEqual(exchanges, [2, 4]);
  assert.equal(parseCookie(result.stoken).stoken, secret);
  const bound = [];
  class HostBinding {
    constructor(event) { this.event = event; }
    async bing() { bound.push({ kind: 'cookie', userId: this.event.user_id, credential: this.event.ck }); }
  }
  const modules = await qrModules({
    timers: [], logs: [], hostBinding: HostBinding,
    bindStoken: async event => bound.push({ kind: 'stoken', userId: event.user_id, credential: event.msg })
  });
  const app = await modules.loadPatched('apps/mhyTopUpLogin.js');
  assert.match('#扫码绑定', new RegExp(app.namespace.rule.qrCodeLogin.reg));
  assert.doesNotMatch('#网页扫码绑定', new RegExp(app.namespace.rule.qrCodeLogin.reg));
  await app.namespace.bindSkCK({ user_id: '10001' }, result);
  assert.deepEqual(bound, [
    { kind: 'stoken', userId: '10001', credential: result.stoken },
    { kind: 'cookie', userId: '10001', credential: result.cookie }
  ]);
});

test('the release preserves the upstream password path, account model and constants', async () => {
  const login = Buffer.from(await source('xiaoyao', 'apps/mhyTopUpLogin.js'));
  const patched = patchXiaoyaoQr('apps/mhyTopUpLogin.js', login).toString();
  assert.equal(patched.replace(/if \(await bindStoken\(e, '1', .*?\) === false\) return false/, "await bindStoken(e, '1')"), login.toString());
  for (const file of ['model/user.js', 'model/mys/mysTool.js']) {
    const original = Buffer.from(await source('xiaoyao', file));
    assert.deepEqual(patchXiaoyaoQr(file, original), original);
  }
});

test('QR credentials survive role lookup, profile persistence and subsequent gacha authorization', async () => {
  const { result } = await finishQrSession();
  for (const owner of ['10001', 'qqbot:123456:group-user:member']) {
    for (const scenario of ['ok', 'empty', 'rejected', 'partial', 'write-error']) {
      const logs = [], replies = [], files = new Map();
      const path = '/fake/plugins/xiaoyao-cvs-plugin/data/yaml/' + owner + '.yaml';
      const before = JSON.stringify({ 109000002: { uid: '109000002' }, 109000001: { uid: '109000001', is_sign: false } });
      files.set(path, before);
      const fs = {
        existsSync: p => files.has(p), readFileSync: p => files.get(p),
        writeFileSync(p, data) { files.set(p, data); },
        renameSync(p, dest) { if (scenario === 'write-error') throw Error(secret); files.set(dest, files.get(p)); files.delete(p); },
        unlinkSync: p => files.delete(p)
      };
      let authorized = false, saved = false;
      class User {
        constructor(e) { this.e = e; }
        async cookie() { this.e.uid = '109000001'; }
        getDataList(name) { return [{ name }]; }
        async getData(action, data) {
          if (action === 'authKey') {
            const profile = JSON.parse(files.get(path))[this.e.uid];
            authorized = profile.stoken === secret && profile.mid === mid && profile.stuid === accountId;
            return { data: { authkey: 'fake' } };
          }
          assert.equal(action, 'userGameInfo');
          assert.equal(parseCookie(this.e.cookie).cookie_token_v2, cookieToken);
          if (scenario === 'rejected' || (scenario === 'partial' && data.name === '原神')) return { retcode: -100, message: secret };
          const list = scenario === 'empty' ? [] : [{ game_uid: data.name === '原神' ? '109000001' : '109000003' }];
          return { retcode: 0, data: { list } };
        }
      }
      const context = vm.createContext({ crypto, process: { cwd: () => '/fake' }, Bot: { logger: { warn: m => logs.push(m) } },
        redis: { get: async () => null, set() {} } });
      const deps = {
        '../model/mys/utils.js': { default: { getCookieMap: value => new Map(Object.entries(parseCookie(value))) } },
        '../components/index.js': { Cfg: {}, Data: {} }, moment: { default: {} }, '../components/Common.js': { default: {} },
        '../components/Changelog.js': { isV3: true }, '../model/gsCfg.js': { default: { getfileYaml: () => ({}) } },
        fs: { default: fs }, yaml: { default: JSON }, '../model/user.js': { default: User }
      };
      let pulled = false;
      const gacha = new vm.SyntheticModule(['default'], function () {
        this.setExport('default', class { async logUrl() { pulled = true; } });
      }, { context });
      await gacha.link(() => {}); await gacha.evaluate();
      const business = new vm.SourceTextModule(patchXiaoyaoQr('apps/user.js', Buffer.from(await source('xiaoyao', 'apps/user.js'))).toString(), {
        context, importModuleDynamically: async () => gacha
      });
      await business.link(key => new vm.SyntheticModule(Object.keys(deps[key]), function () {
        for (const [k, v] of Object.entries(deps[key])) this.setExport(k, v);
      }, { context }));
      await business.evaluate();
      const modules = await qrModules({ timers: [], logs, bindStoken: business.namespace.bindStoken,
        hostBinding: class { async bing() { saved = true; } } });
      const app = await modules.loadPatched('apps/mhyTopUpLogin.js');
      const event = { user_id: owner, reply: async m => replies.push(m) };
      await app.namespace.bindSkCK(event, result);
      assert.equal(saved, ['ok', 'partial'].includes(scenario));
      assert.equal(files.size, 1);
      assert.doesNotMatch([...logs, ...replies].join(' '), /FAKE/);
      if (scenario === 'partial') {
        assert.match(replies.join(' '), /原神.*失败/);
        assert.equal(JSON.parse(files.get(path))['109000003'].userId, owner);
      } else if (saved) {
        const profiles = JSON.parse(files.get(path));
        assert.equal(profiles['109000001'].is_sign, false);
        assert.equal(profiles['109000002'].uid, '109000002');
        assert.equal(profiles['109000003'].userId, owner);
        await business.namespace.gclog({ ...event, msg: '#更新抽卡记录', bot: { adapter: 'QQBot' } });
        assert.ok(authorized && pulled);
      } else {
        assert.equal(files.get(path), before);
        assert.match(replies.join(' '), /失败/);
      }
    }
  }
});

test('upstream request layer exchanges credentials and never logs them on failures', async () => {
  const logs = [], fakeSecret = 'FAKE_REQUEST_CREDENTIAL_NEVER_PRINT';
  let rejectNetwork = true;
  const log = { error: value => logs.push(value), debug: value => logs.push(value) };
  const context = vm.createContext({ Buffer, process: { cwd: () => '/isolated' }, logger: log, Bot: { logger: log } });
  const dependencies = {
    './utils.js': { default: { randomString: () => 'TEST_DEVICE', getServer: () => 'cn_gf01' } },
    md5: { default: () => 'test-md5' }, lodash: { default: lodash }, fs: { default: {} }, yaml: { default: {} },
    '../../components/index.js': { Data: {} }, '../gsCfg.js': { default: {} }, '../../components/Changelog.js': { isV3: true },
    './mysTool.js': { default: { pass_api: 'https://example.test', passVersion: 'test-sdk' } }, crypto: { default: crypto },
    'node-fetch': { default: async () => {
      if (rejectNetwork) throw new Error(`https://example.test/?stoken=${fakeSecret}`);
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
  const query = api.getUrl('qrCodeQuery', undefined, { ticket: 'FAKE_TICKET' });
  assert.equal(query.url, 'https://example.test/account/ma-cn-passport/app/queryQRLoginStatus');
  Object.assign(api, { e: { uid: 'test-uid' }, getBody: () => ({}), getAgent: async () => null, getUrl: () => ({ url: `https://example.test/?stoken=${fakeSecret}`, headers: { Cookie: fakeSecret }, body: fakeSecret }) });
  assert.equal(await api.getData('qrCodeQuery'), false);
  rejectNetwork = false;
  const result = await api.getData('qrCodeQuery');
  assert.equal(result.retcode, -1); assert.equal(result.data, fakeSecret); assert.equal(result.api, 'qrCodeQuery');
  assert.equal(logs.length, 2); assert.equal(logs.join('\n').includes(fakeSecret), false);
  assert.throws(() => patchQrLogSource('model/mys/mihoyoApi.js', Buffer.from('unreviewed source')), /Unexpected Xiaoyao source/);
});
