import { runtime } from './src/controller.js';
import { safeError, AdapterError } from './src/errors.js';
import { validateConfig } from './src/config.js';
import { MasterBindings } from './src/master-bindings.js';
import { hostMasterQQ } from './src/host-masters.js';

export function createGuobaSupport({ store, reload = async () => {}, bindings = new MasterBindings(), getMasterQQ = hostMasterQQ, getConfig = () => undefined }) {
  let lastConfig = { appId: '', masterUserMappings: {} };
  const currentConfig = () => getConfig() ?? lastConfig;
  const bindingLabel = (principal, qq) => (principal.includes(':group-user:') ? '群聊' : '私聊') + ' · 云崽主人 QQ ' + qq;
  const bindingOptions = () => Object.entries(currentConfig().masterUserMappings ?? {}).filter(([principal]) => principal.startsWith('qqbot:' + currentConfig().appId + ':')).map(([value, qq]) => ({ label: bindingLabel(value, qq), value }));
  const listFields = ['masterGroupOpenids', 'masterC2COpenids', 'allowedGroupOpenids', 'allowedC2COpenids'];
  return {
    pluginInfo: { name: 'qqbot-adapter-plugin', title: 'QQ 官方机器人适配器', description: '群聊 / 单聊图文、语音、视频、文件、Markdown、按钮、引用撤回与群管理；WebSocket 向外连接', link: 'https://github.com/XiaoyuBook/qqbot-adapter-plugin', isV3: true, isV2: false, showInMenu: true, icon: 'mdi:robot' },
    configInfo: {
      schemas: [
        { field: 'enabled', label: '启用连接', component: 'Switch' },
        { field: 'appId', label: 'AppID', component: 'Input', bottomHelpMessage: '切换 AppID 时必须重新输入 AppSecret。' },
        { field: 'appSecret', label: '写入 AppSecret', component: 'InputPassword', componentProps: { autocomplete: 'new-password' }, bottomHelpMessage: '只写入，不回显。留空保留旧密钥。仅在可信的锅巴 HTTPS/SSH 隧道中使用；保存后会重新连接。' },
        { field: 'secretConfigured', label: '已配置密钥', component: 'Switch', componentProps: { disabled: true } },
        { field: 'sandbox', label: '沙箱 API', component: 'Switch', bottomHelpMessage: '沙箱场景是否可用由 QQ 平台决定，仍需账号实测。' },
        { field: 'receiveGroup', label: '接收群消息（总开关）', component: 'Switch' },
        { field: 'receiveC2C', label: '接收 C2C', component: 'Switch' },
        { field: 'receiveGroupMessages', label: '免 @ 触发群指令', component: 'Switch', bottomHelpMessage: '开启后直接发送 #角色记录 等指令即可。还须在 QQ 群的机器人设置中允许接收全部消息，并将喵崽对应群的 onlyReplyAt 设为 0；不会自动修改其他群的触发设置。' },
        { field: 'receiveGroupNotices', label: '接收入群申请和成员变动', component: 'Switch', bottomHelpMessage: '入群申请事件要求机器人是管理员；处理申请由已安装的业务插件决定。' },
        { field: 'groupManagement', label: '群管插件兼容', component: 'Switch', bottomHelpMessage: '读取并缓存机器人在群内的真实身份，供群管插件判断权限；不会授予主人权限。事件接收、QQ群内授权及各接口权限仍需分别满足。' },
        { field: 'allowProactive', label: '允许插件主动发送', component: 'Switch', bottomHelpMessage: '开启后允许插件定时或跨会话发送到已知联系人；仍受平台授权和频率限制。事件内回复不需要开启。' },
        { field: 'mentionBeforeImage', label: '群图片：上方 @，下方图片', component: 'Switch', bottomHelpMessage: '同一条消息内排版；私聊不自动 @。关闭后使用普通图片消息。' },
        { field: 'bindingRequest', label: '主人绑定：待确认申请', component: 'Select', componentProps: { allowClear: true, get options() { return bindings.list(currentConfig().appId).map(item => ({ label: item.code + ' · ' + (item.scope === 'group' ? '群聊' : '私聊') + ' · 10 分钟有效', value: item.code })); } }, bottomHelpMessage: '先在官方机器人处发送 #QQBot绑定主人，刷新本页后选择聊天中相同的申请码。只创建申请不会授予权限。' },
        { field: 'bindingMasterQQ', label: '主人绑定：关联云崽主人', component: 'Select', componentProps: { allowClear: true, get options() { return [...new Set(getMasterQQ().map(String))].filter(value => /^[1-9]\d{4,11}$/.test(value)).map(value => ({ label: value, value })); } }, bottomHelpMessage: '选择已有云崽主人 QQ，再点击页面的保存按钮确认。绑定后读取对应 QQ 数据，主人权限跟随云崽名单。群聊与私聊分别确认。' },
        { field: 'boundMasters', label: '已确认的主人身份', component: 'InputTextArea', componentProps: { disabled: true }, bottomHelpMessage: '仅展示已确认的关联；从云崽主人名单移除该 QQ 后，不再继承主人权限。' },
        { field: 'bindingRevoke', label: '撤销主人身份关联', component: 'Select', componentProps: { allowClear: true, get options() { return bindingOptions(); } }, bottomHelpMessage: '选中后保存，撤销对应场景的主人身份关联；原有旧 QQ 数据关联会保留。直接 OpenID 授权由下方名单独立管理。' },
        { field: 'userIdMappings', label: '旧 QQ 数据关联（管理员）', component: 'InputTextArea', bottomHelpMessage: 'JSON 对象：完整 QQBot 身份标识对应旧 QQ 号（字符串）。只关联已核实的账号；群聊、单聊分别设置，不改变主人授权。' },
        ...listFields.map(field => ({ field, label: ({ masterGroupOpenids: '授权主人 member_openid（群）', masterC2COpenids: '授权主人 user_openid（C2C）', allowedGroupOpenids: '允许的 group_openid', allowedC2COpenids: '允许的 user_openid' })[field], component: 'InputTextArea', bottomHelpMessage: '每行一个原始 OpenID；两个场景分别配置。空白名单允许全部，空主人列表不授权任何人。' })),
        { field: 'replyWindowSeconds', label: '被动回复窗口（秒）', component: 'InputNumber', componentProps: { min: 1, max: 300 } },
        { field: 'c2cReplyWindowSeconds', label: '单聊被动回复窗口（秒）', component: 'InputNumber', componentProps: { min: 1, max: 3600 } },
        { field: 'maxReplies', label: '每条触发最大回复数', component: 'InputNumber', componentProps: { min: 1, max: 5 } },
        { field: 'requestTimeoutMs', label: '请求超时（毫秒）', component: 'InputNumber', componentProps: { min: 1000, max: 120000 } },
        { field: 'reconnectMinMs', label: '最短重连间隔（毫秒）', component: 'InputNumber', componentProps: { min: 1000, max: 60000 } },
        { field: 'reconnectMaxMs', label: '最长重连间隔（毫秒）', component: 'InputNumber', componentProps: { min: 1000, max: 300000 } },
        { field: 'maxImageBytes', label: '单张图片上限（字节）', component: 'InputNumber', componentProps: { min: 1, max: 209715200 } },
        { field: 'maxMediaBytes', label: '语音/视频/文件上限（字节）', component: 'InputNumber', componentProps: { min: 1, max: 209715200 } }
      ],
      async getConfigData() {
        const data = await store.publicData();
        lastConfig = data;
        const result = { ...data };
        result.bindingRequest = ''; result.bindingMasterQQ = ''; result.bindingRevoke = '';
        result.boundMasters = Object.entries(data.masterUserMappings).filter(([principal]) => principal.startsWith('qqbot:' + data.appId + ':')).map(([principal, qq]) => bindingLabel(principal, qq)).join('\n') || '尚无已确认的主人身份关联';
        delete result.masterUserMappings;
        for (const field of listFields) result[field] = data[field].join('\n');
        result.userIdMappings = JSON.stringify(data.userIdMappings, null, 2);
        return result;
      },
      async setConfigData(input, { Result }) {
        try {
          const patch = { ...input };
          const { bindingRequest, bindingMasterQQ, bindingRevoke } = patch;
          for (const field of ['bindingRequest', 'bindingMasterQQ', 'bindingRevoke', 'boundMasters']) delete patch[field];
          if (Object.hasOwn(patch, 'masterUserMappings')) throw new AdapterError('CONFIG_INVALID');
          if (Boolean(bindingRequest) !== Boolean(bindingMasterQQ)) throw new AdapterError('BINDING_INVALID');
          if (bindingRevoke && typeof bindingRevoke !== 'string') throw new AdapterError('BINDING_INVALID');
          if (typeof patch.userIdMappings === 'string') patch.userIdMappings = patch.userIdMappings.trim() ? JSON.parse(patch.userIdMappings) : {};
          for (const field of listFields) {
            if (typeof patch[field] === 'string') patch[field] = patch[field].split(/\r?\n/).map(value => value.trim()).filter(Boolean);
          }
          await store.update(current => {
            let config = validateConfig({ ...current, ...Object.fromEntries(Object.entries(patch).filter(([key]) => key !== 'appSecret' && key !== 'secretConfigured')) });
            if (bindingRevoke) {
              if (!bindingRevoke.startsWith('qqbot:' + config.appId + ':') || !Object.hasOwn(config.masterUserMappings, bindingRevoke)) throw new AdapterError('BINDING_INVALID');
              config.masterUserMappings = { ...config.masterUserMappings }; delete config.masterUserMappings[bindingRevoke];
            }
            if (bindingRequest) config.masterUserMappings = bindings.confirm(config, bindingRequest, bindingMasterQQ, getMasterQQ());
            return { ...patch, masterUserMappings: config.masterUserMappings };
          });
          if (bindingRequest) bindings.consume(bindingRequest);
          try { await reload(); }
          catch { return Result.ok({}, '已私有保存，运行时重新加载失败，请检查状态并在维护窗口重启喵崽。'); }
          // Never return submitted fields (Guoba may serialize this result).
          return Result.ok({}, '已私有保存并应用；连接状态与真实收发需另行确认。');
        } catch (error) {
          return Result.error(safeError(error, 'CONFIG_INVALID').message);
        }
      }
    }
  };
}

export function supportGuoba() {
  const state = runtime();
  return createGuobaSupport({ store: state.store, bindings: state.bindings, getMasterQQ: state.getMasterQQ, getConfig: () => state.controller?.active?.registry.config, reload: () => state.controller?.reload() });
}
