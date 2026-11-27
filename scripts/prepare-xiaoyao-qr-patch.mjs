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
    .replace(missingFields, missingFields + '\n'
      + "            Bot.logger.warn('[米哈游扫码登录] SToken=' + Boolean(token) + ' MID=' + Boolean(mid) + ' 账号ID=' + Boolean(uid))")
    .replace(exchangeFailed, exchangeFailed + '\n'
      + "            const code = result => Number.isInteger(result?.retcode) ? result.retcode : '无'\n"
      + "            Bot.logger.warn('[米哈游扫码登录] LToken=' + Boolean(ltoken) + ' retcode=' + code(ex2)\n"
      + "                + ' CookieToken=' + Boolean(cookieToken) + ' retcode=' + code(ex4))"));
}

export function patchXiaoyaoQr(file, input) {
  if (!xiaoyaoQrFiles.includes(file) || createHash('sha256').update(input).digest('hex') !== manifest.xiaoyao.files[file]) {
    throw new Error('Unexpected Xiaoyao session source: ' + file);
  }
  if (file === 'apps/user.js') return patchGachaProgress(input);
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
