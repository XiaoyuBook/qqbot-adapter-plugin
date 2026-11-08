import { runtime } from './controller.js';
import { pluginVersion } from './metadata.js';
import { canManageSettings, helpPanel, settingsPanel, parseSettingsCommand, settingValue, panelText } from './chat-settings.js';
import { safeError, logFailure } from './errors.js';

let renderQueue = Promise.resolve();

export async function replyPanel(event, panel) {
  const data = { ...panel, version: pluginVersion, saveId: panel.mode, imgType: 'png' };
  let image;
  try {
    // The host writes a shared file per saveId. Finish each render before replacing it.
    const rendering = renderQueue.then(() => event.runtime?.render('qqbot-adapter-plugin', 'panel/index', data, { retType: 'base64' }));
    renderQueue = rendering.catch(() => {});
    image = await rendering;
  } catch { globalThis.logger?.warn?.('[qqbot-adapter-plugin] panel_render_failed'); }
  if (image) {
    try {
      const result = await event.reply(image);
      if (result !== false) return true;
    } catch (error) { logFailure(globalThis.logger, 'panel_reply', error); }
  }
  // Also handles local image limits and renderer unavailability.
  await event.reply(panelText(data));
  return true;
}

export function createCommandPlugin(Plugin, { getRuntime = runtime } = {}) {
  return class QQBotCommands extends Plugin {
    constructor() {
      super({ name: 'QQBot帮助与设置', dsc: 'QQ 官方机器人适配器帮助和主人设置', event: 'message', priority: -100,
        rule: [
          { reg: /^\s*#(?:QQBot|QQ机器人)\s*(?:帮助|help)\s*$/i, fnc: 'help', log: false },
          { reg: /^\s*#(?:QQBot|QQ机器人)绑定主人\s*$/i, fnc: 'bindMaster', log: false },
          { reg: /^\s*#(?:QQBot|QQ机器人)设置[\s\S]*$/i, fnc: 'settings', permission: 'master', log: false }
        ]
      });
    }
    async help(event) { return replyPanel(event, helpPanel()); }
    async bindMaster(event) {
      if (event?.adapter !== 'QQBot') return false;
      const state = getRuntime();
      try {
        const { config } = await state.store.read();
        const request = state.bindings.request(event, config, state.getMasterQQ?.() ?? []);
        await event.reply(request.authorized ? '你已拥有当前场景的主人权限，可发送 #QQBot设置。' : '主人绑定申请：' + request.code + '\n请打开锅巴「QQ 官方机器人适配器」的主人绑定区域，选择这个申请码及已有云崽主人 QQ，然后保存确认。\n申请 10 分钟有效；仅发起申请不会获得主人权限。');
      } catch (error) {
        logFailure(globalThis.logger, 'master_binding', error);
        await event.reply(safeError(error, 'BINDING_INVALID').message);
      }
      return true;
    }
    async settings(event) {
      const state = getRuntime();
      try {
        const { config } = await state.store.read();
        if (!canManageSettings(event, config, state.getMasterQQ?.() ?? [])) return true;
        const command = parseSettingsCommand(event.msg);
        if (!command) return false;
        if (command.type === 'view' || command.type === 'query') return await replyPanel(event, settingsPanel(config, state.controller?.status, command.item));
        if (command.type === 'invalid') { await event.reply(command.message); return true; }
        if (!state.controller) { await event.reply('适配器运行时尚未初始化，请稍后重试。'); return true; }
        await state.controller.configure(command.patch, {
          authorize: current => canManageSettings(event, current, state.getMasterQQ?.() ?? []),
          acknowledge: (saved, changed) => event.reply(command.item.name + '：' + settingValue(command.item, saved[command.item.key]) + (changed ? '。已保存，正在重新加载连接；短暂离线后可发送 #QQBot设置 查看状态。' : '。当前已是该设置，无需重新加载。'))
        });
      } catch (error) {
        logFailure(globalThis.logger, 'settings', error);
        await event.reply(safeError(error, 'CONFIG_INVALID').message);
      }
      return true;
    }
  };
}
