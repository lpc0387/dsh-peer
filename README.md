# dsh-peer — 多设备 DSH 联系

把多台跑着 DeepSeek Harness 的机器连成一张**链式网络**：每台设备都有自己的一份记忆、工作区和会话，
所以这里解决的核心问题是 **"这件事该在哪台设备上做"**，外加一颗 **悬浮呼吸球** 让你一眼看到所有链路状态。

- **呼吸球**：右下角常驻。中心球是本机，周围卫星点是各台对端；绿色在线、琥珀延迟偏高、红色离线、灰色未配置。
- **接入即装**：在面板里输入对方 IP，插件会 SSH 过去、检测 dsh（没有就装）、把**同一个插件**装进对方的 DSH profile、
  重启或拉起对方的 dsh，然后复核链路。装好后对方也有同样的球，并可以继续接下一台——形成链。
- **任务归属**：每台设备带一组 `tags`（能力关键词），`peer_route` 用它们判断任务归谁；
  跨两台以上无法判定时返回 `ask`，不瞎猜。
- **共享台账**：`peer_task` 维护一份 JSONL 任务台账，每次探测会跟对端互相镜像，双方看到同一份进度。
- **派活**：`peer_delegate` 通过 SSH 在对端跑 `dsh --profile headless`，用对端自己的记忆与工具执行；
  传同一个 `sessionId` 可以接着上一轮聊。
- **对端也看得见你**：本机每次探测都会往对端写一份心跳，对端的球据此显示"拨入设备在线"。

## 架构

```
        ┌───────────────┐   SSH 22（拨号 + 心跳 + 台账镜像）  ┌───────────────┐
        │  工作机  │ ───────────────────────────────▶ │  机房服务器    │
        │  dsh desktop  │ ◀── 心跳文件（对端球据此显示在线）── │  dsh web      │
        └───────┬───────┘                                   └───────┬───────┘
                │ 同一插件、同一颗球                                   │ 同一插件、同一颗球
                ▼                                                   ▼
        再接下一台设备 …  ─────────────────────────────────────▶  再接下一台 …
```

- 只有**拨号方**需要能连到对端的 22 端口；被拨入的一侧不开放任何新端口，靠心跳反向可见。
- 每台设备各自持有 `$DSH_HOME`、会话与记忆，插件不搬迁、不合并它们。
- 台账是 append-only JSONL，`id` 相同则后写覆盖；两端各存一份，探测时双向补齐。
- 任务记录带 `owner`（`local` 或设备 id），这就是"事情到底该在哪做"的唯一答案。

## 安装

本仓库就是插件包本体（`dsh.bundle` + `dsh.client`），两种装法：

```bash
# 1. 从本机目录链接进 profile（开发用）
#    package.json: "dependencies": { "@local/dsh-peer": "link:/path/to/dsh-peer" }
#    dsh.profile.bundles 里追加 "@local/dsh-peer"

# 2. 或者让别的设备替你装：装好本机后，在面板输入对方 IP，或让 agent 调 peer_connect
```

不管走哪条路，最后跑一次安装脚本。它做两件事：把 bundle 登记进 profile，
以及把**认知说明**写进该设备的 `AGENTS.md`——所以装完的设备不是"有插件但不知道",
而是"知道自己是这个网络的一员、什么时候该用 peer_status 而不是自己猜"。

```bash
node install.mjs --home ~/.dsh --profile <profile>
```

这一步是幂等的：`AGENTS.md` 里带标记，重复执行不会重复写；改写前先备份成 `AGENTS.md.bak-dsh-peer`。
面板上的**接入**按钮背后跑的正是同一件事——对端点一次接入，就自动得到"插件 + 认知说明 + 重启/拉起"。

装完 **重启一次 DSH**（客户端半边只在页面引导时加载）。之后球出现在右下角。

## 配置

放在 profile 的 `cordis.patch.yml` 里，按 id 覆盖插件行：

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
        user: root
        port: 22
        keyPath: ""                 # 私钥路径，空则用 ssh 默认/agent
        dshHome: ""                 # 对端 DSH_HOME，空则 ~/.dsh
        dshBin: dsh
        workspace: ""               # 派活时的工作目录
        tags: [服务器, 部署, nginx, 域名, 证书, 定时任务, 日志]
    probeIntervalMs: 30000
```

面板里接入的新设备会写进 `$DSH_HOME/peer/peers.json`，与上面的列表合并（按 id 去重），重启后仍在。

## 工具

| 工具 | 用途 |
|---|---|
| `peer_status` | 所有设备的状态、延迟、版本、未完成任务 |
| `peer_connect` | 按 IP 接入一台设备：SSH → 装 dsh（缺失时）→ 装插件 → 重启/拉起 → 复核 |
| `peer_disconnect` | 断开运行时接入的设备（配置里的设备要改 cordis.patch.yml） |
| `peer_route` | 判断任务归属，返回设备与命中关键词 |
| `peer_delegate` | 在对端执行任务并取回结论，可传 `sessionId` 续聊 |
| `peer_task` | 台账：list / create / update |

## 界面

- **球**：`shell.overlay` 座位，`position: fixed` 右下角 132×132；
  中心球呼吸动画 4.2s，卫星点按各设备状态着色，在线时带一圈扩散波纹；`prefers-reduced-motion` 下全部关闭。
- **面板**：点击球展开。顶部是接入输入框（IP + 用户 + 接入），下面依次是设备列表、任务归属规则、任务台账。

## 已知限制

- **SSH 是唯一通道**：需要 SSH 可达与凭据；不支持没有 SSH 的设备。所有流量走 22，不新开公网端口。
- **对端重启不确定**：只有识别到 systemd 服务时才会自动重启；否则插件已装好，需要手动重启对端 dsh 才看得到球。
- **自动安装 dsh 依赖 node/npm**：对端没有 Node 时会停下来报错，不会去动系统包管理器。
- **权限**：`peer_delegate` 固定 `--approval-policy never`，不会弹人工确认；对端能做什么由它自己的 profile 与 sandbox 决定。
- **链的深度**：球上直接显示一跳（对端），对端的心跳里会带它的下级列表，用于展示下一跳；再深不递归。
- **路径放大**：Windows 的私钥路径要写成 `C:/Users/...` 形式，避免 ssh 把反斜杠当转义。
- **改代码要重启**：Host 半边改了之后，HMR 只重放配置、不重新 import 模块，需要重启一次 DSH 才生效。

## 验证

```bash
# 1. Host 半边：用桩 Context 挂载，跑路由与状态接口，不需要启动 dsh
node smoke.mjs .
#    期望：两条路由、六个工具、state.status 200，以及三条归属判断
#    （部署 → 对端、截图 → 本机、模糊 → 需要用户决定）

# 2. Client 半边：用桩模块加载器，确认它注册到 shell.overlay
node smoke-client.mjs .
#    期望：module id = @local/dsh-peer，slot = shell.overlay，一个注册项
```
