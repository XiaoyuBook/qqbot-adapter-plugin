import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { patchGachaProgress } from './prepare-gacha-progress-patch.mjs';
import { patchQrLogSource } from './prepare-qr-log-patch.mjs';

const manifest = JSON.parse(await fs.readFile(new URL('../test/host/manifest.json', import.meta.url), 'utf8'));
export const xiaoyaoQrFiles = [
  'apps/mhyTopUpLogin.js', 'apps/user.js', 'model/mhyTopUpLogin.js',
  'model/user.js', 'model/mys/mihoyoApi.js', 'model/mys/mysTool.js'
];

function patchQrModel(input) {
  const text = patchQrLogSource('model/mhyTopUpLogin.js', input).toString('utf8');
  const missingFields = '        if (!(uid && token && mid)) {';
  const exchangeFailed = '        if (!ltoken || !cookieToken) {';
  if (text.split(missingFields).length !== 2 || text.split(exchangeFailed).length !== 2) {
    throw new Error('Unexpected Xiaoyao QR failure handlers');
  }
  return Buffer.from(text
    .replace('ltoken_v2=ltoken=', 'ltoken_v2=')
    .replace('ex2?.data?.token?.token', 'ex2?.data?.token?.token || ex2?.data?.ltoken')
    .replace('ex4?.data?.token?.token', 'ex4?.data?.token?.token || ex4?.data?.cookie_token')
    .replace(missingFields, missingFields + '\n'
      + "            Bot.logger.warn('[米哈游扫码登录] SToken=' + Boolean(token) + ' MID=' + Boolean(mid) + ' 账号ID=' + Boolean(uid))")
    .replace(exchangeFailed, exchangeFailed + '\n'
      + "            const code = result => Number.isInteger(result?.retcode) ? result.retcode : '无'\n"
      + "            Bot.logger.warn('[米哈游扫码登录] LToken=' + Boolean(ltoken) + ' retcode=' + code(ex2)\n"
      + "                + ' CookieToken=' + Boolean(cookieToken) + ' retcode=' + code(ex4))"));
}

// Injected into Xiaoyao's apps/user.js. Use the same exchanged session for
// role discovery and host binding instead of exchanging the SToken twice.
async function bindQrRoles(e, cookie) {
  const owner = String(e.user_id);
  const file = YamlDataUrl + '/' + owner + '.yaml';
  const temporary = file + '.qr-' + crypto.randomUUID();
  const failed = [];
  let hasGenshin = false;
  let stage = '凭据校验';
  try {
    const sk = await utils.getCookieMap(e.msg);
    const stuid = sk.get('stuid'), stoken = sk.get('stoken'), mid = sk.get('mid'), ltoken = sk.get('ltoken');
    if (!/^[\w:-]+$/.test(owner) || !stuid || !stoken || !mid || !ltoken) throw Error();
    const user = new User(e);
    e.uid = '1';
    e.cookie = cookie;
    const roles = [];
    for (const game of ['原神', '崩坏星穹铁道']) {
      stage = game + '角色查询';
      const result = await user.getData('userGameInfo', user.getDataList(game)[0], false);
      if (result?.retcode !== 0 || !Array.isArray(result.data?.list)) {
        const code = Number.isInteger(result?.retcode) ? result.retcode : '无';
        Bot.logger.warn('[米哈游扫码登录] ' + stage + ' retcode=' + code);
        failed.push(game);
        continue;
      }
      if (game === '原神' && result.data.list.length) hasGenshin = true;
      roles.push(...result.data.list);
    }
    stage = '获取游戏角色';
    if (!roles.length) throw Error();
    stage = '保存抽卡登录信息';
    // One synchronous read/merge/rename avoids lost updates from per-role callbacks.
    let profiles = fs.existsSync(file) ? YAML.parse(fs.readFileSync(file, 'utf8')) : {};
    if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) throw Error();
    if (profiles.uid) profiles = { [profiles.uid]: profiles };
    for (const role of roles) {
      const uid = String(role.game_uid);
      if (!/^\d{1,20}$/.test(uid)) throw Error();
      const previous = profiles[uid];
      profiles[uid] = { ...previous, uid, stuid, stoken, mid, ltoken, userId: e.user_id,
        is_sign: previous?.is_sign ?? true, region_name: role.region_name, region: role.region };
    }
    fs.writeFileSync(temporary, YAML.stringify(profiles), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    Bot.logger.warn('[米哈游扫码登录] ' + stage + '失败');
    await e.reply(stage + '失败，请重新扫码绑定。');
    return false;
  }
  const notice = failed.length ? failed.join('、') + '角色查询失败，请重新扫码绑定。' : '';
  await e.reply(notice + (hasGenshin ? '原神抽卡登录信息已保存，可发送【#更新抽卡记录】' : '已保存星铁登录信息。'));
  return true;
}

export function patchXiaoyaoQr(file, input) {
  if (!xiaoyaoQrFiles.includes(file) || createHash('sha256').update(input).digest('hex') !== manifest.xiaoyao.files[file]) {
    throw new Error('Unexpected Xiaoyao session source: ' + file);
  }
  if (file === 'apps/mhyTopUpLogin.js') return Buffer.from(input.toString().replace(
    "await bindStoken(e, '1')",
    "if (await bindStoken(e, '1', res.cookie?.includes('cookie_token_v2=') ? res.cookie : undefined) === false) return false"
  ));
  if (file === 'apps/user.js') return Buffer.from(patchGachaProgress(input).toString().replace(
    "export async function bindStoken(e, uid = '') {",
    bindQrRoles.toString() + "\n\nexport async function bindStoken(e, uid = '', qrCookie) {\n\tif (qrCookie && e.isPrivate) return bindQrRoles(e, qrCookie);"
  ));
  if (file === 'model/mhyTopUpLogin.js') return patchQrModel(input);
  if (file === 'model/mys/mihoyoApi.js') return patchQrLogSource(file, input);
  return input;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [sourceDir, outputDir] = process.argv.slice(2);
  if (!sourceDir || !outputDir || path.resolve(sourceDir) === path.resolve(outputDir)) {
    throw new Error('Usage: node scripts/prepare-xiaoyao-qr-patch.mjs <pristine-source-dir> <separate-output-dir>');
  }
  const output = await Promise.all(xiaoyaoQrFiles.map(async file => [
    file, patchXiaoyaoQr(file, await fs.readFile(path.join(sourceDir, file)))
  ]));
  for (const [file, contents] of output) {
    const target = path.join(outputDir, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, { flag: 'wx' });
  }
}
