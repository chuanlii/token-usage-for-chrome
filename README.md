# 订阅额度 · Chrome 扩展

在 Chrome 工具栏查看 ChatGPT 订阅中的 Codex 额度和 OpenCode Go 额度。扩展可直接加载，无需构建或部署服务器。

## 功能

- **ChatGPT / Codex** · 显示账户返回的额度周期、剩余百分比和下次恢复时间。手动重置区显示 Banked Reset 次数，以及最早到期的一份还剩多久、何时到期。[Codex 用量说明](https://chatgpt.com/codex/pricing/) · [手动重置说明](https://help.openai.com/en/articles/20001498-how-resets-work-in-codex)
- **OpenCode Go** · 显示 5 小时、每周和每月的剩余额度。按服务返回的百分比展示，重置时间使用浏览器本地时区。[OpenCode Go 用量 API](https://opencode.ai/docs/console/go/#usage)
- **刷新与提醒** · Chrome 运行时约每 5 分钟自动刷新，弹窗也可手动刷新。工具栏角标显示已同步且有效的额度窗口中最低的剩余百分比。可在设置里开启 15% 低额度提醒。

## 安装

当前版本适用于 Chrome 120 及以上版本。Firefox 需要单独适配。

1. 下载或克隆本仓库。如果下载的是 ZIP，先解压。
2. 在 Chrome 打开 `chrome://extensions`，开启**开发者模式**。
3. 点击**加载已解压的扩展程序**，选择仓库里包含 `manifest.json` 的 `extension` 文件夹。
4. 点击工具栏中的扩展图标，再打开右上角的**设置**。

## 连接账户

- **ChatGPT** · 在同一个 Chrome 用户配置中登录 ChatGPT，点**连接 ChatGPT**并授权访问 `chatgpt.com`。扩展读取 Codex 用量和手动重置记录。需要使用一份手动重置时，请在官方用量页操作。[ChatGPT 用量设置](https://chatgpt.com/settings/usage#usage-limit-resets)
- **OpenCode Go** · 在设置中粘贴与 Go 订阅对应的 API Key，点**保存并验证**，并授权访问 `opencode.ai`。[OpenCode 控制台](https://opencode.ai/console)

两个来源可以独立连接。查询失败时，弹窗会提示失败阶段，并标记保留的上次同步数据。Codex 读取的是网页会话对应的订阅额度，查询依赖 Codex 客户端使用的内部网页接口。接口变化时，可在官方用量页查看额度。[Codex 客户端实现](https://github.com/openai/codex/blob/main/codex-rs/backend-client/src/client/rate_limit_resets.rs)

## 隐私与权限

- ChatGPT 登录凭据仅在查询期间使用。扩展在本地缓存的是额度和同步状态。
- OpenCode API Key 保存在当前 Chrome 用户配置的扩展本地存储中，只用于向 `opencode.ai` 发起用量查询。可在扩展设置中移除。
- 查询直接发往对应服务。扩展使用本地存储和定时器，网站访问和浏览器通知权限按需申请。

## 本地测试

本地测试需要 Node.js 22 或更新版本。在项目根目录运行测试命令。

```sh
npm test
```

测试使用模拟接口响应，覆盖额度解析、重置记录、失败重试、角标和提醒逻辑。
