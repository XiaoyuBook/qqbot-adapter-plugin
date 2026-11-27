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

function replace(text, before, after) {
  if (text.split(before).length !== 2) throw new Error('Unexpected Xiaoyao patch anchor: ' + before);
  return text.replace(before, () => after);
}

function replaceSection(text, first, next, replacement) {
  const start = text.indexOf(first);
  const end = text.indexOf(next, start);
  if (start < 0 || end < 0) throw new Error('Missing Xiaoyao patch section: ' + first);
  return text.slice(0, start) + replacement + text.slice(end);
}

function patchUserApp(text) {
  text = 'import { exchangeV2Credentials } from "../model/mys/mysTool.js";\n' + text;
  text = replace(text, "export async function bindStoken(e, uid = '') {", "export async function bindStoken(e, uid = '', qrCookie) {");
  text = replaceSection(text, '\tlet res = await user.getData("exchange"', 'export async function cloudToken(', `
	const token = e.sk.get('stoken')
	const mid = e.sk.get('mid')
	const accountId = e.sk.get('stuid')
	if (qrCookie || token?.startsWith('v2_')) {
		const credentials = qrCookie ? { cookie: qrCookie } : await exchangeV2Credentials(user, { token, mid, accountId })
		if (!credentials) {
			await e.reply('绑定 Stoken 失败，请重新扫码绑定。')
			return true
		}
		if (!qrCookie) e.sk = await utils.getCookieMap(credentials.stoken)
		if (!await user.seachUid(undefined, credentials.cookie)) {
			await e.reply('未查询到可绑定的原神或星铁角色。')
		}
		return true
	}
	let res = await user.getData('bbsGetCookie', { cookies: e.cks }, false)
	if (!res?.data?.cookie_token) {
		e.uid = '64'
		e.region = getServer(e.uid)
		res = await user.getData('bbsGetCookie', { cookies: e.cks, method: 'post' }, false)
	}
	if (res?.data?.cookie_token) {
		await user.seachUid(res)
	} else {
		await e.reply('绑定 Stoken 失败，请重新扫码绑定。')
	}
	return true
}
`.slice(1));
  text = replaceSection(text, '\tlet sk=[];', '\t\tif (isGet) {', `
	const refreshed = new Set()
	for (const account of Object.values(stoken)) {
		const { uid, stuid, stoken: token, mid, ltoken } = account
		if (!uid || !token || !stuid) continue
		e.uid = uid
		e.region = getServer(uid)
		if (token.startsWith('v2_')) {
			if (refreshed.has(token)) continue
			const credentials = await exchangeV2Credentials(user, { token, mid, accountId: stuid })
			if (!credentials) {
				e.reply('UID ' + uid + ' 的 Cookie 刷新失败，请重新扫码绑定。')
				continue
			}
			refreshed.add(token)
			e.msg = credentials.cookie
		} else {
			let cookies = 'uid=' + stuid + '&stoken=' + token
			if (mid) cookies += '&mid=' + mid
			const data = { cookies }
			if (String(uid)[0] > 5) data.method = 'post'
			const res = await user.getData('bbsGetCookie', data, false)
			if (!res?.data?.cookie_token) {
				e.reply('UID ' + uid + ' 的 Cookie 刷新失败，请重新扫码绑定。')
				continue
			}
			e.msg = 'ltoken=' + ltoken + ';ltuid=' + stuid + ';cookie_token=' + res.data.cookie_token + ';account_id=' + stuid + ';'
		}
`.slice(1));
  return replace(text, '`uid:${stoken[item].uid}`, e.msg', '`uid:${uid}`, e.msg');
}

function patchQrModel(text) {
  text = 'import { exchangeV2Credentials } from "./mys/mysTool.js";\n' + text;
  return replaceSection(text, '        if (!res?.data?.tokens', '    async UserPassMsg()', `
        if (res?.data?.status !== 'Confirmed') {
            await this.e.reply('验证超时', true)
            return false
        }
        const info = res.data.user_info
        const tokens = res.data.tokens
        const accountId = info?.aid || info?.uid || info?.account_id
        const token = Array.isArray(tokens) && tokens.find(item =>
            item?.name === 'stoken' || item?.name === 'stoken_v2'
        )?.token
        const credentials = await exchangeV2Credentials(this.user, { token, mid: info?.mid, accountId })
        if (!credentials) {
            await this.e.reply('扫码已确认，但未能获取完整登录凭据。请重新扫码绑定。', true)
            return false
        }
        return credentials
    }

`.slice(1));
}

function patchUserModel(text) {
  text = replace(text, 'async seachUid(data) {', 'async seachUid(data, v2Cookie) {');
  text = replace(text, 'if (data?.data) {\n            let res;\n            if (this.e.sk) {',
    'if (data?.data || v2Cookie) {\n            let res;\n            if (v2Cookie) {\n                this.e.cookie = v2Cookie\n            } else if (this.e.sk) {');
  text = replace(text, 'if (result?.retcode != 0) {\n                    continue;\n                }\n                list.push(...result?.data?.list)',
    'if (result?.retcode !== 0 || !Array.isArray(result.data?.list)) continue;\n                list.push(...result.data.list)');
  text = replace(text, 'data?.data?.list[0].token,', 'data?.data?.list?.[0]?.token,');
  text = replace(text, 'data?.data?.list[1].token,', 'data?.data?.list?.[1]?.token,');
  return replace(text, 'this.e.reply(msg)\n        }\n    }\n\n    async delSytk',
    'await this.e.reply(msg)\n            return true\n        }\n    }\n\n    async delSytk');
}

function addV2Credentials(text) {
  return text + `

export async function exchangeV2Credentials(user, { token, mid, accountId }) {
    if (!token || !mid || !accountId) return false
    let login, cookie
    try {
        login = await user.getData('exchange', { token, mid, dstTokenType: 2 }, false)
        if (login?.retcode !== 0 || !login.data?.token?.token) return false
        cookie = await user.getData('exchange', { token, mid, dstTokenType: 4 }, false)
    } catch {
        return false
    }
    if (cookie?.retcode !== 0 || !cookie.data?.token?.token) return false
    const ltoken = login.data.token.token
    const cookieToken = cookie.data.token.token
    return {
        cookie: [
            'cookie_token_v2=' + cookieToken,
            'account_mid_v2=' + mid,
            'account_id_v2=' + accountId,
            'ltoken_v2=' + ltoken,
            'ltmid_v2=' + mid,
            'ltuid_v2=' + accountId,
            'account_id=' + accountId,
            'ltuid=' + accountId,
            ''
        ].join(';'),
        stoken: 'stoken=' + token + ';stuid=' + accountId + ';mid=' + mid + ';ltoken=' + ltoken + ';'
    }
}
`;
}

const patches = {
  'apps/mhyTopUpLogin.js': input => replace(input.toString('utf8'), 'await bindStoken(e, \'1\')',
    'await bindStoken(e, \'1\', res.cookie?.startsWith("cookie_token_v2=") ? res.cookie : undefined)'),
  'apps/user.js': input => patchUserApp(patchGachaProgress(input).toString('utf8').replaceAll('\r\n', '\n')),
  'model/mhyTopUpLogin.js': input => patchQrModel(patchQrLogSource('model/mhyTopUpLogin.js', input).toString('utf8').replaceAll('\r\n', '\n')),
  'model/user.js': input => patchUserModel(input.toString('utf8').replaceAll('\r\n', '\n')),
  'model/mys/mihoyoApi.js': input => patchQrLogSource('model/mys/mihoyoApi.js', input),
  'model/mys/mysTool.js': input => addV2Credentials(input.toString('utf8'))
};

export function patchXiaoyaoQr(file, input) {
  if (!xiaoyaoQrFiles.includes(file) || createHash('sha256').update(input).digest('hex') !== manifest.xiaoyao.files[file]) {
    throw new Error('Unexpected Xiaoyao session source: ' + file);
  }
  return Buffer.from(patches[file](input));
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
