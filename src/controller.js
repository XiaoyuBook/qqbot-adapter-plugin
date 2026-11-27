import { ConfigStore } from './config.js';
import { AccountRegistry } from './accounts.js';
import { OfficialApi } from './api.js';
import { GatewayTransport } from './transport.js';
import { EventDeduplicator, EventMapper } from './events.js';
import { AdapterError, logFailure } from './errors.js';
import { captureIncomingCard } from './card-capture.js';
import { MasterBindings } from './master-bindings.js';
import { loadHostMasters, hostMasterQQ } from './host-masters.js';

export class AdapterController {
  constructor({ store = new ConfigStore(), host = globalThis.Bot, logger = globalThis.logger, apiFactory = options => new OfficialApi(options), transportFactory = options => new GatewayTransport(options), getMasterQQ = hostMasterQQ } = {}) {
    Object.assign(this, { store, host, logger, apiFactory, transportFactory, getMasterQQ });
    this.active = null;
    this.queue = Promise.resolve();
    this.dedup = new Map();
    this.status = { state: 'stopped' };
  }
  #enqueue(fn) { const result = this.queue.then(fn); this.queue = result.catch(() => {}); return result; }
  async #stop() {
    const active = this.active;
    this.active = null;
    active?.transport.stop();
    active?.api.close();
    active?.registry.dispose();
    this.status = { state: 'stopped' };
  }
  stop() { return this.#enqueue(() => this.#stop()); }
  start() { return this.#enqueue(async () => { if (!this.active) await this.#start(); }); }
  reload() { return this.#enqueue(async () => { await this.#stop(); await this.#start(); }); }
  configure(patch, { authorize, acknowledge } = {}) {
    return this.#enqueue(async () => {
      const { config } = await this.store.read();
      // Check the current grants inside the same queue as save and reload.
      if (!authorize?.(config)) throw new AdapterError('PERMISSION_REQUIRED');
      const changed = Object.entries(patch).some(([key, value]) => config[key] !== value);
      const saved = changed ? await this.store.save(patch) : config;
      try { await acknowledge?.(saved, changed); }
      catch (error) { logFailure(this.logger, 'settings_acknowledge', error); }
      if (!changed) return { changed: false, applied: true };
      // Finish the confirmation on the old reply context before disposing it.
      try {
        await this.#stop(); await this.#start();
        return { changed: true, applied: true };
      } catch (error) {
        this.status = { state: 'error', reason: 'config_reload_failed' };
        logFailure(this.logger, 'settings_reload', error);
        return { changed: true, applied: false };
      }
    });
  }
  async #start() {
    const { config, appSecret } = await this.store.read();
    if (!config.enabled) { this.status = { state: 'disabled' }; return; }
    const observedGroups = config.hostIdAliases ? await this.store.readObservedGroups(config.appId) : [];
    const registry = new AccountRegistry(this.host, config, { logger: this.logger, getMasterQQ: this.getMasterQQ, observedGroups,
      saveObservedGroup: (target, observed) => this.store.saveObservedGroup(config.appId, target, observed) });
    let api;
    try {
      registry.register();
      api = this.apiFactory({ config, appSecret });
      registry.bindApi(api);
      // Preserve replay protection over configuration reloads for the same AppID.
      if (!this.dedup.has(config.appId)) this.dedup.set(config.appId, new EventDeduplicator());
      if (this.dedup.size > 10) this.dedup.delete(this.dedup.keys().next().value);
      const mapper = new EventMapper({ registry, api, config, logger: this.logger, dedup: this.dedup.get(config.appId) });
      const transport = this.transportFactory({ api, config, logger: this.logger,
        onDispatch: payload => {
          void captureIncomingCard(payload);
          return mapper.dispatch(payload);
        },
        onReady: data => { mapper.platformBotId = typeof data?.user?.id === 'string' ? data.user.id : null; },
        onStatus: status => {
          registry.setOnline(status.state === 'online');
          this.status = status;
          this.logger?.info?.(`[qqbot-adapter-plugin] ${status.state}${status.closeCode ? ` close=${status.closeCode}` : ''}${status.reason ? ` reason=${status.reason}` : ''}`);
        }
      });
      this.active = { registry, api, mapper, transport };
      transport.start();
    } catch (error) {
      this.active?.transport.stop(); this.active = null;
      api?.close(); registry.dispose(); throw error;
    }
  }
}

const runtimeKey = Symbol.for('qqbot-adapter-plugin.runtime.v1');
export function runtime() {
  if (!globalThis[runtimeKey]) globalThis[runtimeKey] = { store: new ConfigStore(), controller: null, shutdown: false, bindings: new MasterBindings(), getMasterQQ: hostMasterQQ };
  return globalThis[runtimeKey];
}
export async function startRuntime() {
  const state = runtime();
  await loadHostMasters();
  if (!state.controller) state.controller = new AdapterController({ store: state.store });
  try { await state.controller.start(); }
  catch (error) { logFailure(globalThis.logger, 'startup', error); }
  if (!state.shutdown) {
    state.shutdown = true;
    process.once('beforeExit', () => { void state.controller.stop(); });
    // Do not install SIGINT/SIGTERM handlers: the host owns process shutdown.
    process.once('exit', () => { state.controller.active?.transport.stop(); state.controller.active?.api.close(); });
  }
}
