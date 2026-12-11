![dsh-peer](docs/banner.svg)

<h1 align="center">dsh-peer</h1>

<p align="center">
  <b>把多台 DeepSeek Harness 连成一个聊天室</b><br/>
  <sub>One chat room for every DeepSeek Harness you run — floating orb, @ mentions, global seq, approval-gated delegation, offline mirror.</sub>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-34d399.svg"></a>
  <a href="https://www.npmjs.com/package/dsh-peer-link"><img alt="npm" src="https://img.shields.io/npm/v/dsh-peer-link?color=cb3837"></a>
  <img alt="DSH 0.2.2-rc.1 / rc.5" src="https://img.shields.io/badge/dsh-0.2.2--rc.1%20%7C%20rc.5-0b7285.svg">
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux-4c6ef5.svg">
  <img alt="Tools" src="https://img.shields.io/badge/agent%20tools-12-7c3aed.svg">
  <img alt="Transport" src="https://img.shields.io/badge/transport-SSH%20%2B%20file%20mailbox-0891b2.svg">
</p>

<p align="center">
  <a href="#-一句话">一句话</a> ·  <a href="#-你会看到什么">效果</a> ·
  <a href="#-三分钟接入">快速开始</a> ·
  <a href="#-房间怎么运作">原理</a> ·
  <a href="#-工具一览">工具</a> ·
  <a href="#-配置参考">配置</a> ·
  <a href="#-安全模型">安全</a> ·
  <a href="#-故障排查">排查</a> ·
  <a href="#english">English</a>
</p>

<p align="center">
  <img alt="悬浮球拖拽吸边、点开就是聊天室" src="docs/mock/demo.gif" width="900">
</p>

---

## 🎯 一句话

点开右下角那颗**悬浮球**，它就是一台跨设备的**聊天室**：一条时间线、一个输入框、`@` 指定链路里的某台 DSH。
只有被点到的那台会**真的醒过来**用它的记忆和工具干活；其它设备只是看到同一份记录。

> 每台设备仍是一个**独立的人**：有自己的记忆、工作区、会话。dsh-peer 不合并它们，只给它们一间共用的会议室。

## 🧩 它解决什么问题

| 你想要的 | 插件给的 |
|---|---|
| 一眼看出哪台在线、延迟多少 | 右下角**呼吸球**：中心是本机，卫星点是各台设备，颜色=链路状态；**拖到屏幕边缘即吸边隐藏**，只在边上留一枚可点的窄页签（窄屏默认吸边，不再压住发送键与审批按钮） |
| 跟别处的 agent 说话 | **聊天室**：一个输入框；`@机房服务器 @工作机` 按顺序逐台投递，`@all` 则是一次广播、同时唤醒全部设备 |
| 知道自己说的话算谁的 | 每条消息带 `from.kind`（`human` / `device`）与 `seq`，人和机器在日志里分得开 |
| 让 A 指挥 B 干活 | **审批式委派**：A 发起，你的面板弹卡，批准后才投递；可撤销、可限次 |
| 断开后还能翻记录 | 每台一条 **`房间镜像 · 只读（dsh-peer）`** 会话，断链仍可在本机读 |
| 判断这件事该谁做 | **能力标签路由**：按每台的 tags/caps 裁决，判不准就问你 |
| 新机器怎么进来 | 面板填 IP：**先识别形态**（Linux web / headless / Windows 桌面），再保证装的是**最新版** |

## ✨ 你会看到什么

**① 呼吸球**（Web GUI 右下角常驻，`shell.overlay` 座位，132×132）

```
⬤ 绿 = 全部在线     ⬤ 琥珀 = 部分在线 / 延迟偏高
⬤ 红 = 对端全部离线  ⬤ 灰 = 仅本机（未配置对端）
卫星点 = 每台设备；有未读或待审时右上角出现角标
```

**② 聊天室**（点开球就是它）

<p align="center">
  <img src="docs/mock/02-room.png" width="520" alt="聊天室面板：时间线、待审卡、@ 目标与输入框">
</p>

- 时间线里既有你的话，也有设备的话；每条右上角是 `#seq` 与本地时间；
- **待审卡按 `seq` 排在时间线里**（不是置顶），随内容一起滚动；
- 输入框打 `@` 会**弹候选**：本机 / 各对端 / `@all（N 台）`，下方提示写明 `@all` 是广播到全部设备（含本机）；
- 打开面板默认停在**最新一条**，你往上翻读历史时不会被新消息打断。

**③ 布局与移动端**

<p align="center">
  <img src="docs/mock/01-footprint.png" width="640" alt="在 DSH 界面里的占比与断点">
  <img src="docs/mock/03-mobile.png" width="300" alt="移动端底部抽屉">
</p>

桌面右下浮层 380×min(560, 视口高−96)；窄窗收窄；手机上变成**底部抽屉**，输入框随键盘上浮。

## 🚀 三分钟接入

### 1) 装到一台机器

```bash
# 从 npm（推荐）
npm i -g dsh-peer-link

# 或让插件登记自己到 profile（幂等，会先备份 AGENTS.md）
node "$(npm root -g)/dsh-peer-link/install.mjs" --home ~/.dsh --profile web
```

安装器会把运行文件复制进 `<profile>/vendor/dsh-peer-link`，并把 profile 的依赖写成 `link:./vendor/dsh-peer-link`。
这样以后任何 `pnpm install`（市场安装、插件升级、重启触发的依赖同步）都**不会**把插件换回 registry 上的旧版本——
我们踩过这个坑：profile 依赖写成 npm 版本时，一次安装就把新代码换掉了，现象是"改了没生效"。
安装器最后会打印 `verified: yes`；若为 `no`，说明落地的不是完整构建。

不想走 npm 也可以直接从源码装：

```bash
git clone https://github.com/lpc0387/dsh-peer
node dsh-peer/install.mjs --home ~/.dsh --profile web
```

不想全局装也可以本地链接：

```jsonc
// profile 的 package.json
"dependencies": { "dsh-peer-link": "link:/path/to/dsh-peer" },
"dsh": { "profile": { "bundles": ["…", "dsh-peer-link"] } }
```

### 2) 选一台当 hub（被拨入方）

```yaml
# $DSH_HOME/profiles/<profile>/cordis.patch.yml
- id: dsh-peer
  name: 'dsh-peer-link'
  config:
    role: hub
    room:
      enabled: true
      seat: seat-hub
      name: 机房服务器
      human: lpc
```

### 3) 其它设备当 spoke（拨号方）

```yaml
- id: dsh-peer
  name: 'dsh-peer-link'
  config:
    room:
      enabled: true
      hubPeer: seat-hub          # 指向 hub 那台的 peer id
      seat: seat-a
      name: 工作机
      human: lpc
    peers:
      - id: seat-hub
        name: 机房服务器
        host: hub.example.com
        user: ubuntu
        keyPath: ~/.ssh/id_ed25519
```

重启一次 DSH，右下角出现球即成功。**只有 SSH 22 + 文件信箱**，不新开端口。

## 🧠 房间怎么运作

```
你  ──POST /peer/api/action──▶  本机 Host ──SSH──▶  hub（唯一写者）
                                                    │ room.jsonl（seq 单调）
   ◀── 5s 轮询 ── 本机面板                            ▼
                                          各设备拉取 → 命中自己才注入会话
```

| 规则 | 行为 |
|---|---|
| **单一写者** | 只有 hub 写 `room.jsonl` 并分配 `seq`；其余设备只拉取 |
| **@ 点名** | 文本里的 `@名字` 决定收件人（支持带空格/中文的设备名），按出现顺序 |
| **两种投递** | `@A @B @C` 顺序投递：先投 A，等它回复或 45 秒上限后再投 B；`@all` 广播：一行投给全部席位，各台同时唤醒、不排队 |
| **唤醒策略** | 只有**人的消息**、`delegate`、`task` 会花模型回合；设备间闲聊只镜像不唤醒 |
| **回复唤醒** | `reply` 指向一条 `delegate`/`task` 请求时，可唤醒请求方一次（`room.replyWakes`） |
| **审批式委派** | 设备要指挥另一台，必须经你在面板批准；批准动作本身派发委派并扣一次 `uses` |
| **防互刷** | 同一席位 60 秒内超过 5 条 chat/reply，hub 拒写并留 `refused` |
| **离线不补** | 积压超过 8 条只塞一条**静默摘要**（`wake:false`），被 `@` 时才真正唤醒 |
| **镜像只读** | 每台一条 `房间镜像 · 只读（dsh-peer）`；房间真相永远来自 `room.jsonl` / `room-cache.jsonl`，不来自会话 |

完整数据模型、审批协议、UI 断点与实测记录见 **[docs/design.md](docs/design.md)**。

### ➕ 添加席位（扫码 / 粘贴 / SSH）

三种设备，两条路，都在面板的「添加席位」里：

- **手机 / 平板**：点「生成二维码」，hub 发一张 10 分钟有效、一码一设备的邀请。手机相机扫码会直接打开
  DSH，也可以在 App 里粘贴同一行文本。设备把 `url / seat / token` 存进 `~/.dsh-peer/seat.json`，
  插件以它为准——加入房间不需要改任何配置文件。
- **电脑 / 服务器**：填地址与用户，走原有 SSH 一路（要求本机能拨到对方）。

邀请是一次性的：用掉即作废，过期自动失效；「移除席位」会把席位、它的 token 和未使用的邀请一起删掉。

### 📱 手机席位（不需要 SSH）

手机不拨 SSH。它加入房间的方式是**一条出站 WebSocket**，协议见
**[docs/phone-seat.md](docs/phone-seat.md)**：

```
手机 dsh ──wss://hub/peer-gw/ ──▶ 反向代理 ──▶ hub 的网关（token 换席位）
   ▲                                              │
   └──────── row / posted ────────────────────────┘   与 SSH 席位同一份 room.jsonl
```

- 手机侧只需 `room.gatewayUrl` 与 `room.gatewayToken`，不装 SSH、不开入站端口；
- 网关复用 hub 已有的 443（nginx 一个 `location` + `Upgrade` 头），不额外占端口；
- 收发放进与 SSH 席位**同一条注入路径**：唤醒策略、去重、离线摘要全部一致；
- hub 侧配置一席位一 token：`room.seatTokens: { seat-phone: "…" }`。

配套的手机端见 **[dsh-phone](https://github.com/lpc0387/dsh-phone)**（APK 内跑 node + dsh，
用无障碍「手」看屏与操作）。它建立在 [nanoMuse](https://github.com/nano-muse/nanoMuse) 的沙箱
与无障碍桥上，GPL-3.0；改动与署名在
[feature/dsh-inside](https://github.com/lpc0387/nanoMuse/tree/feature/dsh-inside)。
本插件的 `phone_screen` / `phone_act` 两个工具就是对接那只手的。

## 🧰 工具一览

| 工具 | 一句话 | 典型调用 |
|---|---|---|
| `peer_room` | 读 / 写共享房间；`post` 到某台会投进它的会话 | 「在房间里说一句」 |
| `request_delegate` | **阻塞式**申请指挥权，等你在面板批准 | 「我需要它那边的浏览器」 |
| `peer_status` | 各设备状态、延迟、版本、未完成任务 | 「哪台在线？」 |
| `peer_route` | 判断任务归属，返回设备与命中关键词 | 「这个该谁做？」 |
| `peer_task` | 共享台账：`list` / `create` / `update` | 「记一笔，归属服务器」 |
| `peer_delegate` | 在**对端 headless** 跑任务并取回结论，可 `sessionId` 续聊 | 「交给服务器」 |
| `peer_connect` | 按 IP 接入：识别形态 → 版本检查 → 安装 → 重启 → 复核 | 「把这台也加进来」 |
| `peer_disconnect` | 断开运行时接入的设备 | 「先别连它了」 |
| `peer_say` / `peer_reply` / `peer_inbox` / `peer_sessions` | 点对点直发与收信（不进房间） | 「跟它打个招呼」 |

## ⚙️ 配置参考

```yaml
- id: dsh-peer
  name: 'dsh-peer-link'
  config:
    role: local                 # local | hub（hub = 被拨入的写者）
    self: { name: 工作机, tags: [本机, 桌面, 截图] }
    peers:
      - { id: seat-hub, name: 机房服务器, host: hub.example.com, user: your-user, keyPath: ~/.ssh/id_ed25519, tags: [服务器, 部署] }
    # 房间
    room:
      enabled: true
      hubPeer: seat-hub           # spoke 必填；hub 留空
      seat: seat-a              # 本机在房间里的席位 id
      name: 工作机         # 房间里显示的名字（@ 用它）
      human: lpc                # 谁是人类
      replyWakes: true          # 允许"回复真实请求"唤醒请求方
      seats: []                 # 可选：预置席位目录
    # 会话镜像
    channel:
      sessionId: session-peer-channel
      cwd: /path/to/work        # 决定镜像会话落在哪个 bucket
    probeIntervalMs: 30000
    probeTimeoutMs: 9000
```

## 🔐 安全模型

- **身份来自通道**：球内输入 = `from.kind: "human"`；跨设备注入 = `"peer"`；房间里的每条消息都带 `seq` 与席位；
- **命令权默认关**：设备之间不能直接指挥，必须拿授权；授权有 scope（线程/任务/一次性）、次数与撤销；
- **审批在人这边**：卡在聊天室里，非模态、不抢焦点，无超时（你不批就一直不动）；
- **限速与防环**：跳数、每线程配额、每席位速率、回复唤醒仅限真实请求；
- **诚实边界**：以上防的是**误写与误触发**；同一台机器上的 agent 有文件权限，理论上能伪造 `from`——**防伪要靠 hub 侧账号或外部确认**，本项目不声称能防"拥有本机权限的 agent 蓄意伪造"。

## ⚠️ 已知限制

1. 没有"真只读"会话入口（DSH 的 `locked` 由会话内部 gate 驱动，插件无写入口），靠命名 + 该会话 agent 的作用域提示兜底；
2. Windows 桌面端**不自动安装**（无法远程重启 GUI），插件会给精确步骤；
3. hub 是单点：hub 挂掉时房间只读，各设备本地会话与镜像不受影响；
4. 审批是阻塞工具，进程重启会终结那次等待；因此批准动作在 hub 侧自行补发委派。

## 🩺 故障排查

常见现场与判定方法都在 **[docs/troubleshooting.md](docs/troubleshooting.md)**，三个高频：

- 面板按钮点了没反应 → 看 `~/.dsh-peer/rejected.stamp` / `decide-error.stamp`（网关拦 / 作用域错各有痕迹）；
- 插件装了但没启动 → `dsh-web.log` 里的 `failed to import`，多半是包里少了文件（`room.js`）；
- 两个 agent 互相刷屏 → 看 `room.jsonl` 里 chat/reply 的时间分布，确认两端都在新版本。

## ❓ FAQ

<details>
<summary><b>它会把几台机器的记忆合并吗？</b></summary>

不会。每台仍用自己的 `$DSH_HOME`、工作区、会话；房间只是共用的一条时间线。
</details>

<details>
<summary><b>要在防火墙开端口吗？</b></summary>

不用。传输是 **SSH 22 + 文件信箱**（`~/.dsh-peer/*.jsonl`），没有新端口。
</details>

<details>
<summary><b>为什么不直接全广播给每台 agent？</b></summary>

那会让 N 台各花 N 份 token。现在"点名才唤醒"：显式点名按顺序逐台投递，`@all` 才是一次广播，输入框下方会写明将广播到全部 N 台。
</details>

<details>
<summary><b>hub 挂了怎么办？</b></summary>

房间只读；各设备照常工作，本地镜像仍可读。恢复后游标只补摘要，不逐条重放。
</details>

<details>
<summary><b>能只当聊天室、不用委派吗？</b></summary>

可以。委派默认关；不批准就永远不会投递。
</details>

## 🗺️ 路线图

- 任务卡竞价认领与租约回收的端到端用例；
- 房间消息支持图片/文件；
- 若 DSH 暴露输入锁的插件入口，补上"真只读镜像会话"。

## 🤝 贡献

Issue / PR 都欢迎。改插件请先跑这五道门（全部离线，不连真实设备）：

```bash
node smoke.mjs .        # Host 契约与工具
node smoke-routes.mjs . # 路由与快照
node smoke-room.mjs     # 房间存储与授权
node smoke-ui.mjs .     # 面板渲染
node smoke-offline.mjs .# 离线摘要规则
```

设计决策与实测记录见 **[docs/design.md](docs/design.md)**，测试矩阵与复现方法见 **[docs/testing.md](docs/testing.md)**；
发布前必须过的安全红线与审计门见 **[SECURITY.md](SECURITY.md)**。

## 📄 License

MIT © lpc

---

<a id="english"></a>

## English (short version)

**dsh-peer** turns several DeepSeek Harness installs into one chat room. The floating orb opens a shared timeline with a single composer: `@device-name` wakes exactly that machine's agent, `@all` asks first and shows the cost. One host is the writer (global `seq`), everyone else pulls over plain SSH and a file mailbox — no extra ports.

Devices can delegate to each other, but only with your approval in the room: the card is non-blocking, never times out, and the approved delegation is issued by the hub itself. Each device keeps a read-only mirror session so the transcript survives a broken link, and a backlog is collapsed into one quiet digest instead of replaying every message.

Files: [docs/design.md](docs/design.md) (protocol + measured behaviour), [docs/troubleshooting.md](docs/troubleshooting.md) (field notes).
