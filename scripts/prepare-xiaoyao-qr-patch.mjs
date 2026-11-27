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

function patchBindingApp(text) {
  text = replace(text, '^#(扫码|二维码|辅助)(登录|绑定|登陆)$', '^#(扫码|网页扫码|二维码|辅助)(登录|绑定|登陆)$');
  text = replace(text, 'let res = await Mys.qrCodeLogin()', `const flow = e.msg.startsWith('#网页') ? 'web' : 'app'
	if (flow === 'web' && !e.isPrivate) {
		await e.reply('请私聊发送【#网页扫码绑定】。')
		return true
	}
	let res = await Mys.qrCodeLogin(flow)`);
  text = replace(text, 'res = await Mys.GetQrCode(res.data.ticket)', 'res = await Mys.GetQrCode(res.data.ticket, flow)');
  return replace(text, `e.msg = res?.stoken, e.raw_message = res?.stoken
	e.isPrivate = true
	await bindStoken(e, '1')`, `e.isPrivate = true
	if (res.stoken) {
		e.msg = res.stoken, e.raw_message = res.stoken
		await bindStoken(e, '1', res.cookie?.startsWith("cookie_token_v2=") ? res.cookie : undefined)
	}`);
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
  text = 'import { exchangeV2Credentials, readWebQrCookie } from "./mys/mysTool.js";\n' + text;
  text = replace(text, 'async qrCodeLogin() {', "async qrCodeLogin(flow = 'app') {");
  text = replace(text, 'device: this.device\n        },false)\n        if (!res.data)', 'device: this.device, flow\n        },false)\n        if (!res?.data)');
  text = replace(text, `this.e.reply(this.sendMsgUser)
        let res = await this.user.getData("qrCodeLogin"`, `if (flow === 'app') this.e.reply(this.sendMsgUser)
        let res = await this.user.getData("qrCodeLogin"`);
  text = replace(text, 'async GetQrCode(ticket) {', "async GetQrCode(ticket, flow = 'app') {");
  text = replace(text, 'device: this.device, ticket', 'device: this.device, ticket, flow');
  return replaceSection(text, '        if (!res?.data?.tokens', '    async UserPassMsg()', `
        if (res?.data?.status !== 'Confirmed') {
            await this.e.reply('验证超时', true)
            return false
        }
        if (flow === 'web') {
            const cookie = readWebQrCookie(res)
            if (cookie) return { cookie }
            await this.e.reply('网页扫码已确认，但米游社未返回完整的游戏查询 Cookie。', true)
            return false
        }
        const info = res.data.user_info
        const tokens = Array.isArray(res.data.tokens) ? res.data.tokens : []
        const accountId = info?.aid || info?.uid || info?.account_id
        const explicit = tokens.find(item => item && (Number(item.token_type) === 1 || /^stoken(?:_v2)?$/i.test(item.name)))?.token
        const [single] = tokens
        const token = explicit || (tokens.length === 1 && single?.token_type == null && !single?.name
            && /^v2_/.test(single?.token) ? single.token : undefined)
        if (!token || !info?.mid || !accountId) {
            Bot.logger.warn('[米哈游扫码登录] App 确认回包字段 SToken=' + Boolean(token)
                + ' MID=' + Boolean(info?.mid) + ' 账号ID=' + Boolean(accountId))
            await this.e.reply('扫码已确认，但米游社未返回完整的 App 凭据。可私聊发送【#网页扫码绑定】绑定游戏角色。', true)
            return false
        }
        const credentials = await exchangeV2Credentials(this.user, { token, mid: info?.mid, accountId })
        if (!credentials) {
            await this.e.reply('扫码已确认，但米游社未能换出完整凭据。可私聊发送【#网页扫码绑定】绑定游戏角色。', true)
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

function formatV2Cookie({ ltoken, cookieToken, mid, accountId }) {
    if (![ltoken, cookieToken, mid, accountId].every(value =>
        (typeof value === 'string' || typeof value === 'number') && value && !/[;\\r\\n]/.test(value))) return false
    return [
        'cookie_token_v2=' + cookieToken,
        'account_mid_v2=' + mid,
        'account_id_v2=' + accountId,
        'ltoken_v2=' + ltoken,
        'ltmid_v2=' + mid,
        'ltuid_v2=' + accountId,
        'account_id=' + accountId,
        'ltuid=' + accountId,
        ''
    ].join(';')
}

export function readWebQrCookie(response) {
    const cookies = new Map()
    for (const line of response.qrCookies ?? []) {
        const pair = line.split(';', 1)[0]
        const separator = pair.indexOf('=')
        if (separator > 0) cookies.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim())
    }
    const info = response.data?.user_info
    const fields = {
        ltoken: cookies.get('ltoken_v2'),
        cookieToken: cookies.get('cookie_token_v2'),
        mid: cookies.get('account_mid_v2') || cookies.get('ltmid_v2') || info?.mid,
        accountId: cookies.get('account_id_v2') || cookies.get('ltuid_v2') || cookies.get('ltuid')
            || info?.aid || info?.uid || info?.account_id
    }
    const cookie = formatV2Cookie(fields)
    if (!cookie) Bot.logger.warn('[米哈游扫码登录] Web 确认回包字段 LToken=' + Boolean(fields.ltoken)
        + ' CookieToken=' + Boolean(fields.cookieToken) + ' MID=' + Boolean(fields.mid) + ' 账号ID=' + Boolean(fields.accountId))
    return cookie
}

async function exchangeToken(user, token, mid, dstTokenType) {
    let response
    try {
        response = await user.getData('exchange', { token, mid, dstTokenType }, false)
    } catch {
        Bot.logger.warn('[米哈游凭据] 换取 type=' + dstTokenType + ' 时接口异常')
        return false
    }
    if (response?.retcode === 0 && response.data?.token?.token) return response.data.token.token
    const code = Number.isInteger(response?.retcode) ? response.retcode : '无'
    Bot.logger.warn('[米哈游凭据] 换取 type=' + dstTokenType + ' 失败 retcode=' + code)
    return false
}

export async function exchangeV2Credentials(user, { token, mid, accountId }) {
    if (!token || !mid || !accountId) return false
    const ltoken = await exchangeToken(user, token, mid, 2)
    if (!ltoken) return false
    const cookieToken = await exchangeToken(user, token, mid, 4)
    const cookie = formatV2Cookie({ ltoken, cookieToken, mid, accountId })
    return cookie && {
        cookie, stoken: 'stoken=' + token + ';stuid=' + accountId + ';mid=' + mid + ';ltoken=' + ltoken + ';'
    }
}
`;
}

function patchQrApi(text) {
  text = replace(text, `res.api = type
		if (type == "loginByPassword") {`, `res.api = type
		if (type === 'qrCodeQuery' && data.flow === 'web' && res.retcode === 0 && res.data?.status === 'Confirmed') {
			res.qrCookies = response.headers.raw()['set-cookie'] ?? []
		}
		if (type == "loginByPassword") {`);
  text = replace(text, 'getUrl(type, board, data) {\n', `getUrl(type, board, data) {
		const webQr = data.flow === 'web'
		const qrPassport = webQr ? 'https://passport-api.miyoushe.com' : mys.pass_api
		const qrChannel = webQr ? 'web' : 'app'
`);
  text = replaceSection(text, '\t\t\tqrCodeLogin: {', '\t\t\texchange: {', `
			qrCodeLogin: {
				url: qrPassport + '/account/ma-cn-passport/' + qrChannel + '/createQRLogin',
				body: {},
				types: webQr ? 'qrWeb' : 'pass'
			},
			qrCodeQuery: {
				url: qrPassport + '/account/ma-cn-passport/' + qrChannel + '/queryQRLoginStatus',
				body: { ticket: data.ticket },
				types: webQr ? 'qrWeb' : 'pass'
			},
`.slice(1));
  return replace(text, '\t\t\tcase "pass":', `			case 'qrWeb':
				return {
					'Content-Type': 'application/json',
					'x-rpc-app_id': 'bll8iq97cem8',
					'x-rpc-client_type': '4',
					'x-rpc-device_id': DEVICE_ID
				}
			case "pass":`);
}

const patches = {
  'apps/mhyTopUpLogin.js': input => patchBindingApp(input.toString('utf8').replaceAll('\r\n', '\n')),
  'apps/user.js': input => patchUserApp(patchGachaProgress(input).toString('utf8').replaceAll('\r\n', '\n')),
  'model/mhyTopUpLogin.js': input => patchQrModel(patchQrLogSource('model/mhyTopUpLogin.js', input).toString('utf8').replaceAll('\r\n', '\n')),
  'model/user.js': input => patchUserModel(input.toString('utf8').replaceAll('\r\n', '\n')),
  'model/mys/mihoyoApi.js': input => patchQrApi(patchQrLogSource('model/mys/mihoyoApi.js', input).toString('utf8').replaceAll('\r\n', '\n')),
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
