# opencode-qq-bot

把 QQ 群聊和私聊接进 OpenCode V2 的插件，通过 [NapLink](https://www.npmjs.com/package/@naplink/naplink) 连 NapCat（OneBot 11）。

## 环境要求

- OpenCode V2（服务端插件 API）
- NapCat 已启动并开放正向 WebSocket
- bun（源码开发）

## 安装

```sh
opencode plugin add @cmach_socket/opencode-qq-bot
```

在 `opencode.json(c)` 里确认插件配置：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "experimental": {
    // 设为 false 才不会因为长时间没有会话活动而卸载插件
    "location_idle_timeout": false,
  },
  "plugins": [
    {
      "package": "@cmach_socket/opencode-qq-bot",
      "options": { "agent": "qq" },
    },
  ],
}
```

`agent` 留空跟随 OpenCode 默认。从源码运行时先 `bun install`，再把 `package` 换成本地路径。

## 配置

配置文件是 `$XDG_DATA_HOME/opencode-qq-bot/config/config.json`（`XDG_DATA_HOME` 未设置时为
`~/.local/share/opencode-qq-bot`），启动时自动创建目录。

```json
{
  "napcat": { "url": "ws://127.0.0.1:3001", "token": "napcat-token" },
  "ownerQQ": 123456789,
  "access": { "allow": { "groups": [123456789], "users": [987654321] } }
}
```

模板见 [`config.example.json`](config.example.json)；全部字段、默认值与取值限制见
[docs/guide/configuration.md](docs/guide/configuration.md)。

文件不存在时插件首次启动会自己生成一份最小模板，填上 `ownerQQ`、`napcat.url` 与 `access.allow` 就能用。

## 文档

完整文档见 [docs/README.md](docs/README.md)。

## 开发

```sh
bun run typecheck     # tsc --noEmit
bun run lint          # eslint .
bun run test          # vitest run
bun run format        # prettier --write .
bun run format:check  # prettier --check .
bun run ci            # 上面四道门禁一次跑完
```

CI 在 `.github/workflows/ci.yml`；发布流程见 [docs/guide/release.md](docs/guide/release.md)。
安全漏洞请按 [SECURITY.md](SECURITY.md) 私密上报。

## License

[CC BY-NC-SA 4.0](./LICENSE)

第三方依赖的版权声明与许可文本见 [NOTICE](./NOTICE)。
