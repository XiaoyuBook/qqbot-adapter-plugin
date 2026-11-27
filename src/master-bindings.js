import { randomBytes } from 'node:crypto';
import { accountId, hostAccountId, identity, isMaster } from './identity.js';
import { validOpenid } from './config.js';
import { AdapterError } from './errors.js';

export class MasterBindings {
  constructor({ now = Date.now, ttlMs = 600000, max = 100 } = {}) {
    Object.assign(this, { now, ttlMs, max }); this.pending = new Map();
  }
  prune() {
    for (const [code, request] of this.pending) if (request.expiresAt <= this.now()) this.pending.delete(code);
  }
  list(appId) {
    this.prune();
    return [...this.pending.values()].filter(item => !appId || item.appId === appId).map(item => ({ ...item }));
  }
  request(event, config, masters = []) {
    const q = event?.qqbot;
    if (event?.adapter !== 'QQBot' || event.self_id !== hostAccountId(config) || q?.appId !== config.appId || !['group', 'c2c'].includes(q.scope) || !validOpenid(q.userOpenid)) throw new AdapterError('BINDING_INVALID');
    if (isMaster(config, q.scope, q.userOpenid, masters)) return { authorized: true };
    const principal = identity(config.appId, q.scope === 'group' ? 'group-user' : 'c2c-user', q.userOpenid);
    this.prune();
    const existing = [...this.pending.values()].find(item => item.principal === principal);
    if (existing) return { ...existing };
    if (this.pending.size >= this.max) throw new AdapterError('BINDING_BUSY');
    let code;
    do { code = randomBytes(6).toString('base64url'); } while (this.pending.has(code));
    const request = { code, appId: config.appId, scope: q.scope, principal, expiresAt: this.now() + this.ttlMs };
    this.pending.set(code, request);
    return { ...request };
  }
  confirm(config, code, qq, masters) {
    this.prune();
    const request = typeof code === 'string' ? this.pending.get(code) : undefined;
    if (!request || request.appId !== config.appId || typeof qq !== 'string' || !/^[1-9]\d{4,11}$/.test(qq) || !masters.map(String).includes(qq)) throw new AdapterError('BINDING_INVALID');
    const previous = { ...config.userIdMappings, ...config.masterUserMappings };
    if ((Object.hasOwn(previous, request.principal) && previous[request.principal] !== qq) || Object.entries(previous).some(([principal, target]) => principal !== request.principal && principal.startsWith(accountId(config.appId) + ':' + (request.scope === 'group' ? 'group-user:' : 'c2c-user:')) && target === qq)) throw new AdapterError('BINDING_CONFLICT');
    return { ...config.masterUserMappings, [request.principal]: qq };
  }
  consume(code) { this.pending.delete(code); }
}
