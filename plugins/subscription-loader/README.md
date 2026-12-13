# 订阅音源加载器（YesPlayMusic 插件）

加载**你自己提供**的 MusicFree 格式插件订阅源。本仓库只包含加载器，不内置、不推荐、不链接任何具体音源，也不附带默认订阅地址。

音源由你自行寻找和提供；使用前请确认来源合法、拥有相应授权，并遵守当地法律和音源方的服务条款。

## 安装

1. 打开 设置 → 插件 →「安装插件」。
2. 选择「从本地文件夹安装…」，选中本目录 `plugins/subscription-loader`。
   - 也可以把本目录复制到应用插件目录下的 `subscription.loader/`，再点「重新加载」。
3. 安装完成后在「音乐来源」里选中「订阅音源加载器」。

插件需要 `3.1.0` 或更新的 YesPlayMusic。

## 设置

| 设置 | 说明 |
| --- | --- |
| 订阅源地址 | 你自己的 MusicFree 格式 `index.json` 地址。没有默认值，必须手动填写。保存后立即生效。 |

插件会读取订阅里的 `plugins` 数组，加载其中列出的音源。订阅内容、音源地址和音源代码都由你提供，本项目不托管、不镜像、不分发这些内容。

## 能做什么

- 搜索：歌曲、专辑、歌手、歌单。
- 播放：读取音源返回的播放地址；支持 MusicFree 的 `low` / `standard` / `high` / `super` 档位，请求失败时自动降级重试。
- 歌词。
- 首页排行榜、排行榜详情、歌单详情、专辑详情、歌手作品。
- 评论（只读；音源导出 `getMusicComments` 时可用）。

不支持登录、收藏、创建歌单、发评论、下载音乐；这些能力取决于音源本身是否暴露对应接口。应用也没有音乐下载入口。

## 工作原理

`mf.mjs` 负责：

1. 拉取你填写的订阅 `index.json`，按 `file` 得到音源 key。
2. 下载订阅里的音源 JS，缓存在插件数据目录的 `files/scripts/`，订阅版本变化时更新。
3. 在 `new Function` 里以 CommonJS 方式执行音源，注入 `axios`、`crypto-js` 和 `env` 的兼容层。
4. `index.mjs` 把 MusicFree 的 `search` / `getMediaSource` / `getLyric` / `getTopLists` 等结果翻译成 YesPlayMusic 的 `Track` / `Album` / `Artist` / `Playlist`。

`axios` 兼容层基于插件的 `fetch`，支持 `params`、表单/JSON 请求体、超时、重试和 `responseType: "arraybuffer"`。`crypto-js` 兼容层提供音源实际用到的 `MD5`、`enc.Hex/Utf8/Base64` 和 AES-128-ECB（`AES.encrypt`），其中 MD5 和 AES 走 `host.crypto`。

歌曲、专辑、歌单原始对象会缓存到插件 storage（最多 1500 条），这样重启应用后仍然能直接播放最近搜索过的歌。

## 权限与安全

`plugin.json` 申请了 `permissions.network: ["*"]`，因为音源 API 和 CDN 的主机由用户提供的订阅决定。

**订阅源里的 JavaScript 会在本插件内执行**，拥有本插件的网络、storage、文件和界面权限。只添加你信任的订阅源。这个插件没有申请 `process`、`ipc` 或 `player` 权限，所以远程音源不能启动本机程序、连接本地通道或读取播放器状态。

## 已知限制

- 音源来自第三方，接口随时可能失效；失效时插件会记录日志并跳过该音源。
- 插件本身不包含任何音源，也不保证任何第三方订阅的可用性、合法性或安全性。
- 专辑详情最多抓 90 首，歌单/排行榜最多抓 120 首；YesPlayMusic 的插件协议没有详情页翻页回调。
- 电台（`station`）、每日推荐、听歌上报等 MusicFree 扩展没有映射。
- 部分音源接口会返回空列表或网关超时，重试即可。

## 调试

在 设置 → 插件 → 本插件 →「诊断日志」里可以看到：

- 每个音源的加载失败原因。
- 搜索/播放失败时的上游错误。
- `console.warn` 输出的降级和跳过信息。

Node 下可以跑本目录的测试脚本（需要你自己提供一个订阅源）：

```bash
cd plugins/subscription-loader
FEED="https://your-subscription.example/index.json" QUERY="your search" node test/smoke.mjs
FEED="https://your-subscription.example/index.json" QUERY="your search" node test/features.mjs
```

Windows PowerShell 用 `$env:FEED="..."; $env:QUERY="..."; node test/smoke.mjs`。需要 Node 18 或更新版本（用到全局 `fetch`）。

测试脚本用 `test/harness.mjs` 模拟 `host.storage`、`host.files`、`host.crypto` 和设置项。
