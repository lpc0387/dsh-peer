![dsh-peer](docs/banner.svg)

<h1 align="center">dsh-peer</h1>

<p align="center">
  <b>多台 DeepSeek Harness（DSH）之间的联系层</b><br/>
  <sub>A multi-device peer link for DeepSeek Harness — floating status orb, cross-device chat, task routing, shared ledger, SSH delegation.</sub>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-34d399.svg"></a>
  <img alt="DSH 0.2.2-rc.1 / rc.5" src="https://img.shields.io/badge/dsh-0.2.2--rc.1%20%7C%20rc.5-0b7285.svg">
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux-4c6ef5.svg">
  <img alt="Tools" src="https://img.shields.io/badge/agent%20tools-10-7c3aed.svg">
  <img alt="Transport" src="https://img.shields.io/badge/transport-SSH%20%2B%20file%20mailbox-0891b2.svg">
</p>

<p align="center">
  <a href="#-它解决什么问题">为什么</a> ·
  <a href="#-你会看到什么">效果</a> ·
  <a href="#-三分钟接入">快速开始</a> ·
  <a href="#-工作原理">原理</a> ·
  <a href="#-工具一览">工具</a> ·
  <a href="#-故障排查">排查</a> ·
  <a href="#-faq">FAQ</a> ·
  <a href="#english">English</a>
</p>

---

## 🎯 它解决什么问题

你有多台机器（Windows 工作站、Linux 服务器、可能还有更多），每台都跑着 DSH。
**它们各自有一份记忆、一个工作区、一堆会话——互不相识。**

于是每次都要你人肉转发：「把这条任务发到服务器」「那边跑完把结果贴回来」。
`dsh-peer` 把这件事变成三个动作：

| 你想要的 | 插件给的 |
|---|---|
| 一眼看到哪台在线、延迟多少 | 右下角**悬浮呼吸球**，中心球是本机，卫星点是各台对端 |
| 让两台 agent 直接说话 | **固定渠道会话**，消息以真正的对话气泡落下，打开就能看 |
| 判断这件事该在哪台机器做 | **任务归属路由**：按每台设备的能力标签裁决，判不准就问你不瞎猜 |
| 把活派过去并拿回结果 | **`peer_delegate`** 在对端跑 headless，用**那台机器自己的**记忆与工具 |
| 事后知道谁做了什么 | **append-only 任务台账**，两端各存一份、探测时互相补齐 |
| 新机器怎么加入 | 面板输入 IP，**自动装 DSH、自动装本插件、自动重启**，然后它也能继续接下一台 |

> 一句话：**点一下接入，两台机器就开始互相认识；之后它们是彼此的同事，而不是两台孤岛。**

## ✨ 你会看到什么

<p align="center">
  <img src="docs/orb-preview.svg" width="640" alt="dsh-peer 面板与悬浮呼吸球示意">
</p>

**① 呼吸球**（Web GUI 右下角常驻，`shell.overlay` 座位）

```
        ⬤ 绿 = 全部在线      ⬤ 琥珀 = 延迟偏高 / 部分离线
        ⬤ 红 = 全部离线      ⬤ 灰 = 未配置
        卫星点 = 每台对端设备；在线时带扩散波纹；有对端回信时右上角出现未读角标
```

**② 渠道会话**（默认 `session-peer-channel`，插件自建自恢复）

```
 [远端 DSH · 机房服务器]  这份数据要从你那边拿                    ← source.kind = peer
 机房服务器：已收到，正在抓取，3 分钟后给你结果
 [你]                     顺便把证书也换了吧                      ← source.kind = user
 [远端 DSH · 机房服务器]  证书已续期，下次探测会带上新指纹
```

人类输入 `source.kind = "user"`，跨设备投递 `source.kind = "peer"` 且带 `device` 字段 ——
**身份是日志里的结构化字段，不靠语气猜。**

**③ 设置与状态**：面板里是设备列表、归属规则、任务台账；`/peer/api/state` 是同一份数据的 JSON。

## 💬 多设备聊天室

球点开就是**一个聊天室**：一条全局时间线、一个输入框、`@` 指定链路里的某台设备。

```
[你 · lpc @本机] 02:10 #45      @机房服务器 把 nginx 续期后 reload
[机房服务器]    02:10 #46      ✓ 已 reload，证书 2027-03 到期
◆ 待你批准：实验室NUC → 机房服务器      [批准一次] [批准本线程 3 次] [拒绝]
```

- **单一真相**：只有 hub（被拨入的那台）写 `room.jsonl`，`seq` 单调；其余设备拉取尾部 + 本地镜像；
- **唤醒有规矩**：只有人的消息或显式 `delegate`/`task` 会花一个模型回合；设备之间的闲聊只镜像、不唤醒，避免 agent 互刷；
- **离线不补**：超过 8 条未达消息时只塞一条**静默摘要**（不唤醒），被 `@` 时才真正唤醒它复习；
- **指挥权默认关**：设备想指挥另一台，必须先在房间里拿到授权（可撤销、限制次数与线程），未授权会被拒并留痕；
- **镜像会话**：每台设备保留 `房间镜像 · 只读（dsh-peer）`，断链可读，插件卸载后仍能在侧栏打开。

完整设计（数据模型、唤醒规则、审批协议、UI 尺寸与移动端）见 **[docs/design.md](docs/design.md)**。

## 🚀 三分钟接入

### 1) 装到一台机器

```bash
# 方式 0：从 npm（推荐）
dsh plugin --profile <profile> add dsh-peer-link

# 方式 A：本地目录链接（开发/自用）
# package.json: "dependencies": { "dsh-peer-link": "link:/path/to/dsh-peer" }
# dsh.profile.bundles 追加 "dsh-peer-link"

# 方式 B：让它自己登记 + 写入认知说明（幂等，会先备份 AGENTS.md）
node install.mjs --home ~/.dsh --profile desktop
```

### 2) 配置对端

```yaml
# $DSH_HOME/profiles/<profile>/cordis.patch.yml
- id: dsh-peer
  name: "dsh-peer-link"
  config:
    role: local
    self:
      name: 工作机
      tags: [本机, 桌面, 截图, 微信, 浏览器, Excel]
    peers:
      - id: seat-hub
        name: 机房服务器
        host: hub.example.com
        user: ubuntu
        port: 22
        keyPath: ~/.ssh/id_ed25519
        tags: [服务器, 部署, nginx, 域名, 证书, 定时任务, 日志]
```

### 3) 重启一次 DSH

> 客户端半边只在页面引导时加载；**Host 半边改了也要重启**（HMR 只重放配置、不重新 import 模块）。

装好后球出现在右下角。之后**接入新设备不用再改配置**——在面板里填 IP，或者让 agent 调 `peer_connect`。

## 🛒 从插件市场安装

本仓库自带一份 **format 1 的插件索引**（[`index.json`](index.json)，已用 DSH 的
`parseMarketIndex` 校验通过），可以直接加进 Discover：

1. **设置 → 插件 → Discover → 添加索引**
2. 填入 `https://raw.githubusercontent.com/lpc0387/dsh-peer/main/index.json`
3. 搜索 `dsh-peer` → 安装

该索引里这一版的安装目标是一个 Git 源（不需要 npm 账号）：

```
git+https://github.com/lpc0387/dsh-peer.git#<pinned commit>
```

也可以直接命令行装：

```bash
dsh plugin --profile <profile> add "git+https://github.com/lpc0387/dsh-peer.git#<commit>"
```

> 想让它出现在更大众的市场里，需要发布到 npm（`dsh plugin … add dsh-peer`）；
> 插件索引只要求一个可访问的 HTTPS JSON，所以自建/第三方索引都能收它。

## 🔧 工作原理

```mermaid
flowchart LR
  subgraph L["本机 · dsh desktop"]
    L1["peer 插件<br/>球 + 10 个工具"]
  end
  subgraph S["对端 · dsh web"]
    S1["peer 插件<br/>球 + 10 个工具"]
  end

  L1 -- "① 探测 / 心跳 / 台账镜像（SSH 22）" --> S1
  L1 -- "② 投递消息 → ~/.dsh-peer/inbox.jsonl" --> S1
  S1 -- "③ 排空 inbox → agent.followup()" --> S2["渠道会话<br/>source.kind=peer"]
  S2 -- "④ agent 处理 → peer_reply" --> S3["~/.dsh-peer/outbox.jsonl"]
  S3 -- "⑤ 本机下次探测拉取 → 注入本机会话" --> L1
```

**为什么不用 WebSocket，也不用 MCP？**

| 方案 | 为什么不选 |
|---|---|
| 开 WebSocket 端口 + 共享密码 | 对端要新开公网端口；NAT 后面的一侧根本连不上 |
| 直连对端 Web API | Host 的浏览器鉴权属于它自己的插件，程序化拿不到 cookie |
| MCP | MCP 描述「工具」；这里要的是「另一个有记忆的 agent」，方向不对 |
| **SSH + 文件信箱** | 复用已有的 22 端口与密钥；被拨入侧零监听；消息落进**真实会话**，人和 agent 都看得见 |

## 🧰 工具一览

| 工具 | 一句话 | 典型调用 |
|---|---|---|
| `peer_status` | 各设备状态、延迟、版本、未完成任务 | 「哪台在线？」 |
| `peer_room` | 读 / 写共享房间；`post` 到某台会投进它的会话 | 「在房间里说一句」 |
| `request_delegate` | **阻塞式**申请指挥权，等人在面板批准 | 「我需要它那边的浏览器」 |
| `peer_connect` | 接入前先识别设备形态（Linux web / headless / Windows 桌面），再决定装法 | 「把这台也加进来」 |
| `peer_disconnect` | 断开运行时接入的设备 | 「先别连它了」 |
| `peer_route` | 判断任务归属，返回设备与命中关键词 | 「这个该谁做？」 |
| `peer_delegate` | 在对端跑任务并取回结论，可 `sessionId` 续聊 | 「交给服务器」 |
| `peer_task` | 共享台账：`list` / `create` / `update` | 「记一笔，归属服务器」 |
| `peer_say` | 往对端的渠道会话投一条消息 | 「跟它打个招呼」 |
| `peer_reply` | 回给拨号方（下次探测取走） | 对端 agent 回话 |
| `peer_inbox` | 读对端留下的回信 | 「它刚回了什么？」 |
| `peer_sessions` | 列本机最近会话，供 `peer_say` 定位 | 「发到哪个会话」 |

`peer_delegate` 跑的是对端的 `dsh --profile headless`：**独立上下文、对端自己的 `$DSH_HOME`、自己的工作区与工具**。
传同一个 `sessionId` 才能接着对端上一轮——这也是「每台设备有自己的记忆」的落地方式。

## ⚙️ 配置参考

| 字段 | 默认 | 说明 |
|---|---|---|
| `role` | `local` | `local` 主动拨号；`server` 被拨入（靠心跳显示对端） |
| `self.name` / `self.tags` | 主机名 / 桌面词表 | 本机标识与能力关键词 |
| `peers[].host/user/port` | — | SSH 目标 |
| `peers[].keyPath` | — | 私钥路径；Windows 写成 `C:/Users/...` 避免反斜杠转义 |
| `peers[].dshHome` / `dshBin` | `~/.dsh` / `dsh` | 对端 DSH 位置 |
| `peers[].workspace` | 空 | `peer_delegate` 的工作目录 |
| `peers[].tags` | 服务器词表 | 归属路由用的能力关键词 |
| `channel.sessionId` | `session-peer-channel` | 渠道会话 id（固定，便于恢复） |
| `channel.cwd` | 进程工作目录 | 渠道会话落在哪个工作区分组 |
| `probeIntervalMs` | `30000` | 探测 + 心跳 + 拉取回信的周期 |
| `probeTimeoutMs` | `9000` | 单次 SSH 超时 |

运行时接入的设备写入 `$DSH_HOME/peer/peers.json`，与配置按 id 合并。

## 🔐 安全模型

- **不新开任何监听端口**：只复用 SSH 22；被拨入侧不暴露新服务。
- **权限边界属于对端自己**：`peer_delegate` 固定 `--approval-policy never`，对端能做什么由它的 profile 与 sandbox 决定。
- **身份可审计**：`user` / `peer` 两种 `source.kind`，日志 append-only。
- **安装可回滚**：改 `AGENTS.md` 前备份为 `AGENTS.md.bak-dsh-peer`，写入带标记、幂等。
- **密钥不外泄**：私钥只在拨号方本机，插件不读取内容、不转发。

## 🩺 故障排查

出问题先看 **[docs/troubleshooting.md](docs/troubleshooting.md)**：那里是这个项目**真实踩过**的每一个坑
（症状 → 根因 → 修法），包括 `lacks an identified message`、`already owned by an active write handle`、
`MISSING_CREDENTIAL`、`output` 契约差异，以及 `~/.dsh-peer/*.stamp` 现场诊断入口。

一句话版：**改了 Host 半边必须重启 DSH**；**不要手删正在使用的会话目录**。

## ❓ FAQ

**Q：能连几台？**
A：链式，无硬上限。每台设备既可以被拨入、也可以继续拨下一台；球上直接显示一跳，心跳里带对端的下一跳。

**Q：对端在 NAT 后面怎么办？**
A：让 NAT 里那台去拨号，公网那台被拨入即可——被拨入侧不需要任何入站能力，靠心跳显示在线。

**Q：消息会不会和用户的话混在一起？**
A：不会。`source.kind` 区分 `user` 与 `peer`，并带 `device` 字段；界面文本也带 `[远端 DSH · 名称]` 前缀。

**Q：会不会偷偷花我的 token？**
A：插件本身不调用模型。只有 `peer_delegate` 会在**对端**起一个 headless 回合，花的是对端的账；`peer_route` / `peer_say` / `peer_task` 都不产生模型请求。

**Q：和 ACP / MCP / 官方 subagent 什么关系？**
A：互补。ACP 适合「一次性、隔离、无状态」的远程子代理；`dsh-peer` 面向「长期存在的对端 agent + 双向对话 + 归属裁决」。两者可以同时用。

## 🗺️ 路线图

- [x] 呼吸球 + 多设备探测 + 心跳
- [x] 归属路由 + 共享台账 + `peer_delegate`
- [x] 渠道会话（自建 / 恢复 / 自愈）+ `peer_say` / `peer_reply` / `peer_inbox`
- [x] 接入即装（含裸机自动装 DSH）+ 认知说明自动写入
- [ ] 设置页图形化配置（免手改 YAML）
- [ ] 文件直传（大文件走分块 + 校验）
- [ ] 渠道会话的多设备合并视图（一个会话看全网对话）

## 📦 兼容性

- DSH `0.2.2-rc.1` 与 `0.2.2-rc.5` 均已实测（`output` 契约差异已兼容）。
- 平台：Windows（桌面版）、Linux（`dsh web`）。
- 依赖：SSH 客户端；自动安装 DSH 需要目标机有 `node`/`npm`。

## 📄 License

[MIT](LICENSE)

---

<a id="english"></a>
## English

**dsh-peer links several DeepSeek Harness installations into one network.** Every machine keeps its own
memory, workspace and sessions — the plugin answers two questions instead: *where should this task run?*
and *how do the two agents talk?*

- **Floating status orb** in the Web GUI: one core for this machine, one satellite per peer, breathing with link state.
- **Dedicated channel session** (`session-peer-channel`): messages from the other device land as ordinary chat
  bubbles with `source.kind = "peer"`, while anything you type stays `source.kind = "user"` — identity is a
  structured field, not a guess.
- **Ownership routing** from per-device capability tags; ambiguous cases return *ask* instead of guessing.
- **Shared task ledger**, mirrored on both sides over SSH.
- **`peer_delegate`** runs `dsh --profile headless` on the peer, using that machine's own memory and tools.
- **Connect by IP**: it installs DSH when missing, installs this same plugin, restarts the target, then verifies.
  The new device shows the same orb and can dial further devices — a chain.

Transport is deliberately boring: **SSH 22 plus a file mailbox under `~/.dsh-peer/`**.
No extra listening port, no cookie dance with the peer's browser auth, no protocol to invent.

## ✅ 验证 / Verification

```bash
node install.mjs --home ~/.dsh --profile desktop   # 登记 bundle + 写入 AGENTS.md 认知说明（幂等）
node smoke.mjs .                                    # Host 半边：两条路由、10 个工具、output 契约、归属裁决
node smoke-client.mjs .                             # Client 半边：注册到 shell.overlay
node smoke-ui.mjs .                                 # 面板与角标：真实客户端代码 + 合成状态，14 条断言
node scripts/check-index.mjs                        # 插件索引符合 format 1 并通过 DSH 校验器
```

`smoke-ui.mjs` 不启动浏览器、不连 Host：它用桩 React 渲染真实的 `Panel` / `Badge`，断言人到底看到什么
（设备行、延迟、离线原因、链路串、归属规则、台账本地化状态、接入表单、角标有无、空状态文案）。
这三条冒烟测试与索引校验都在 CI 里跑。

MIT licensed. Tested against DSH `0.2.2-rc.1` and `0.2.2-rc.5` on Windows and Linux.
