# dsh-peer — 多设备 DSH 联系

把多台跑着 DeepSeek Harness 的机器连成一张**可对话的网络**：每台设备有各自的记忆、工作区和会话，
所以这里解决的核心问题是 **「这件事该在哪台设备上做」** 与 **「两个 agent 怎么说话」**，
外加一颗**悬浮呼吸球**让你一眼看到全部链路状态。

- **呼吸球**：右下角常驻。中心球是本机，卫星点是各台对端；绿色在线、琥珀延迟偏高、红色离线、灰色未配置。
- **接入即装**：面板里输入对方 IP，插件 SSH 过去、检测 dsh（缺失则装）、把**同一个插件**装进对方的 DSH profile、
  重启或拉起对方的 dsh、再复核链路。装好后对方也有同样的球，并可继续接下一台——形成链。
- **渠道会话**：两台设备之间有一个固定 id 的专用会话（默认 `session-peer-channel`），
  插件自己创建/恢复它，消息以**真正的对话气泡**落在里面，你打开就能看两个 agent 在说话。
- **身份可分**：人类输入记 `source.kind = "user"`，跨设备投递记 `source.kind = "peer"` 并带 `device` 字段。
  不是靠语气猜，是日志里的结构化字段。
- **任务归属**：每台设备带一组 `tags`，`peer_route` 用它们判断任务归谁；判不准返回 `ask`，不瞎猜。
- **共享台账**：`peer_task` 维护 JSONL 台账，每次探测双向镜像。
- **派活**：`peer_delegate` 通过 SSH 在对端跑 `dsh --profile headless`，用对端自己的记忆与工具执行。

## 架构

```
        ┌───────────────┐   SSH 22（探测 / 心跳 / 台账镜像 / 信箱）  ┌───────────────┐
        │  工作机  │ ───────────────────────────────────────▶ │  机房服务器    │
        │  dsh desktop  │ ◀── 心跳文件 + outbox（对端球与回信据此可见）│  dsh web      │
        └───────┬───────┘                                            └───────┬───────┘
                │ 同一插件、同一颗球                                            │
                ▼                                                            ▼
        再接下一台设备 …  ─────────────────────────────────────────▶  再接下一台 …
```

- 只有**拨号方**需要能连到对端 22；被拨入侧不开任何新端口，靠心跳反向可见。
- 每台设备各自持有 `$DSH_HOME`、会话与记忆，插件不搬迁、不合并。
- 台账 append-only JSONL，`id` 相同后写覆盖；两端各存一份，探测时互补。

## 对话通道（为什么不是 HTTP）

对端 Host 的浏览器鉴权属于它自己的插件，程序化拿不到 cookie，所以注入不走 HTTP，走**文件信箱**：

```
拨号方 SSH 追加 <HOME>/.dsh-peer/inbox.jsonl
        ↓ 对端插件每 3 秒排空
ctx.agents.get(id).agent.followup({ content, source: { kind: 'peer', device } })
        ↓
消息作为一条 user 轮次落进渠道会话 → GUI 里是正常对话气泡
        ↓ 对端 Agent 用 peer_reply 写 <HOME>/.dsh-peer/outbox.jsonl
拨号方下次探测（30 秒）拉取 → 注入自己的会话
```

渠道会话的几个约束（都是踩过的坑）：

| 约束 | 原因 |
|---|---|
| 必须带 `meta.cwd` | 否则会话落在 `sessions/_no-cwd/`，页面按工作区查会 `session/not-found` |
| 恢复用 `resumeSessionId` | `resume({ sessionId })` 不报错但永远找不到 |
| 模型路由取 `currentSelection()` | 取不到就没有 model，回合直接 `turn/end error` |
| 恢复前清 `session.lock` | 崩溃/重启会留下写锁，否则 `already owned by an active write handle` |
| 只认 `handle.agent` | `registry.get()` 可能返回没有 `agent` 的行 |

## 安装

本仓库就是插件包本体（`dsh.bundle` + `dsh.client`）：

```bash
# 1. 链接进 profile（开发用）
#    package.json: "dependencies": { "@local/dsh-peer": "link:/path/to/dsh-peer" }
#    dsh.profile.bundles 里追加 "@local/dsh-peer"

# 2. 或者让别的设备替你装：面板输入对方 IP，或让 agent 调 peer_connect
```

不管走哪条路，最后跑一次安装脚本，它做两件事：登记 bundle、把**认知说明**写进 `AGENTS.md`
（带标记，幂等；改写前备份成 `AGENTS.md.bak-dsh-peer`）：

```bash
node install.mjs --home ~/.dsh --profile <profile>
```

面板上的**接入**按钮背后跑的就是这一步——对端点一次接入，自动拿到「插件 + 认知说明 + 重启」。

## 配置

```yaml
- id: dsh-peer
  name: "@local/dsh-peer"
  config:
    role: local                     # local：主动拨号；server：被拨入（靠心跳显示对端）
    self:
      name: 工作机
      tags: [本机, 桌面, 截图, 微信, 浏览器, 下载, Excel]
    peers:
      - id: seat-hub
        name: 机房服务器
        host: hub.example.com
        user: ubuntu
        port: 22
        keyPath: ~/.ssh/id_ed25519
        dshHome: ""
        dshBin: dsh
        workspace: ""               # 派活时的工作目录
        tags: [服务器, 部署, nginx, 域名, 证书, 定时任务, 日志]
    channel:
      sessionId: session-peer-channel
      cwd: ""                       # 空则用进程工作目录
    probeIntervalMs: 30000
```

面板接入的设备写进 `$DSH_HOME/peer/peers.json`，与配置合并（按 id 去重）。

## 工具

| 工具 | 用途 |
|---|---|
| `peer_status` | 所有设备的状态、延迟、版本、未完成任务 |
| `peer_connect` | 按 IP 接入：SSH → 装 dsh（缺失时）→ 装插件 → 重启/拉起 → 复核 |
| `peer_disconnect` | 断开运行时接入的设备 |
| `peer_route` | 判断任务归属，返回设备与命中关键词 |
| `peer_delegate` | 在对端执行任务并取回结论，可传 `sessionId` 续聊 |
| `peer_task` | 台账：list / create / update |
| `peer_say` | 往对端的渠道会话投一条消息（以 user 气泡出现） |
| `peer_reply` | 回给拨号方；它下次探测会取走并显示 |
| `peer_sessions` | 列本机最近会话，供 `peer_say` 指定目标 |

## 界面

- **球**：`shell.overlay` 座位，右下角 132×132；中心球 4.2s 呼吸，卫星点按状态着色，
  在线时带扩散波纹；`prefers-reduced-motion` 下全部关闭。
- **面板**：点击展开。顶部是接入输入框（IP + 用户 + 接入），下面是设备列表、任务归属规则、任务台账。

## 已知限制

- **SSH 是唯一通道**：需要 SSH 可达与凭据；不支持没有 SSH 的设备。
- **对端重启不确定**：只有识别到 systemd 服务才自动重启。
- **自动安装 dsh 依赖 node/npm**：对端没有 Node 时停下报错，不动系统包管理器。
- **权限**：`peer_delegate` 固定 `--approval-policy never`；对端能做什么由它自己的 profile 与 sandbox 决定。
- **链的深度**：球上直接显示一跳；心跳里带对端自己的下级列表，用于展示下一跳，再深不递归。
- **改 Host 半边要重启**：HMR 只重放配置、不重新 import 模块。

## 验证

```bash
node smoke.mjs .          # Host 半边：两条路由、九个工具、output 契约、三条归属判断
node smoke-client.mjs .   # Client 半边：注册到 shell.overlay
```

`output` 契约是硬要求：dsh 0.2.2-rc.1 的 `tools.register` 在没有
`output: { schema, render }` 时直接抛错，而 rc.5 允许省略——所以测试里强制校验。
