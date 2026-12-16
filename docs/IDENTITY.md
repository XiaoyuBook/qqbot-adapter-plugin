# 身份、数据关联与权限

QQ 官方平台的 OpenID 与普通 QQ 号码不是同一种标识。身份按 AppID 和群聊/C2C 场景隔离；未经核实，不根据聊天正文、公开游戏 UID 或昵称推断号码归属。

- 未关联用户使用 `qqbot:<AppID>:group-user:<OpenID>` 或 `qqbot:<AppID>:c2c-user:<OpenID>`。
- 可信管理员可通过 `userIdMappings` 将完整平台主体关联到既有数据归属字符串。业务读取使用关联标识，出站仍还原为对应平台 OpenID。
- 群聊关联不自动授予 C2C 身份，跨 AppID 不共享反向映射，同一场景下有歧义的映射拒绝加载。
- 普通 `userIdMappings` 关联到宿主主人号码不会提升权限。只有经过管理页确认的 `masterUserMappings` 才会在目标 QQ 仍在宿主 `masterQQ` 时继承主人权限，也可独立使用直接 OpenID 授权。
- `#QQBot绑定主人` 只创建限时申请，管理员在锅巴选择申请和已有云崽主人后确认；不会按聊天自报号码自动授予权限。操作见 [配置指南](CONFIGURATION.md#主人与访问范围)。

## 离线迁移工具

[`scripts/migrate-user-mappings.py`](../scripts/migrate-user-mappings.py) 默认只读审计。新旧身份的当前游戏 UID 集合必须相同且非空，双向候选必须唯一。工具还会核对以下证据。

- 双方都有云崽米游社绑定时，要求完整绑定集合相同。仅一方有绑定时跳过。
- 双方绑定都为空时，要求两份逍遥私有档案分别标明对应用户，包含当前原神 UID，全部角色和同一账号的 `stuid`、`mid` 一致且均有登录凭据。还须在当前原神 UID 同一卡池中找到记录 ID、时间和物品名称都相同的抽卡记录。
- 跳过主人绑定并保留其目标占用。使用 `--new-only` 可只处理尚未关联的身份，避免重新导入已有映射的历史文件。

写入或回滚需显式传入 `--offline` 和 `--rollback-dir`，并在机器人停止后执行。工具保留双方身份和来源文件，按游戏、UID、卡池和记录 ID 合并抽卡记录，重复项只补缺少的字段，冲突时保留旧 QQ 的值。私有档案按文件更新时间选取较新的登录信息，保留旧 QQ 的签到设置和其他角色。回滚先验证目标仍是本次写入的版本，拒绝覆盖后续更新。

```sh
python scripts/migrate-user-mappings.py --help
python scripts/migrate-user-mappings.py --root <云崽目录>
```

运行输出只提供统计和固定错误码。迁移材料可能包含用户数据，应保存在受限目录内，不提交版本控制或复制到公开报告。该工具不是 QQ 号所有权认证系统。
