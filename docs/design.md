# dsh-peer 多设备聊天室 · 设计说明

> 状态：已落地并在两台设备（工作机 桌面版 + 广州 web 版）上验证。
> 本文是决策的唯一出处；实现与取舍以这里为准。

![在 DSH 界面中的占比](mock/01-footprint.png)

---

## 1. 目标

多台 DSH（各自有独立记忆、工作区、会话）之间：

1. **一个聊天室**：悬浮球点开就是时间线，一个输入框，`@` 指定链路里的某台设备；
2. **一个真相**：只有 hub 写 `room.jsonl`，全局 `seq` 单调；
3. **能派活**：设备间可以互相指挥，但**默认关**，必须由人授权；
4. **不浪费**：每台设备都保留一条镜像会话作本地备份，断开链路也能读。

## 2. 形态

```
        ┌──────────── hub（公网服务器，role: hub）────────────┐
        │ room/room.jsonl   room/seats.json   room/grants.jsonl │
        │ room/delivery.jsonl                                   │
        └──────┬──────────────────────────────┬────────────────┘
       SSH 拨入│                              │SSH 拨入
       ┌────────┴────────┐            ┌────────┴────────┐
       │ 工作机 桌面 │            │ 实验室 NUC       │
       │ 球 · 聊天室 · 镜像 │            │ 球 · 聊天室 · 镜像 │
       └─────────────────┘            └─────────────────┘
```

- 星形：所有设备只连 hub；
- 传输仍是 **SSH 22 + 文件信箱**（`~/.dsh-peer/inbox.jsonl` 等），不新开端口；
- 只有被拨入方能当 hub（NAT 那台拨不进去）。

## 3. 已锁定的决策

| 项 | 决定 |
|---|---|
| hub 位置 | 固定，配置里的 `room.hubPeer` |
| 人类身份 | `room.human`（默认 `lpc`），任意设备说话都算同一个人 |
| `@all` | 广播式：一次投递给全部在线席位，同时唤醒、不排序（UI 说明"广播到全部 N 台（含本机）"） |
| 离线 | **不逐条补**；超过 8 条未达消息时只发一条**静默摘要**（`wake:false`），被 @ 时才唤醒 |
| 任务派发 | 规则路由默认（0 额外回合）；竞价认领是任务卡上的勾选项 |
| 设备间指挥 | **默认关**；授权来自房间 / 配置 / 任务卡；`hop ≤ 1`，每线程 ≤3，每席位每分钟 ≤5，用尽即拒。**`delegate` 与 `task` 同权**：两者都会唤醒目标，因此设备发起的两种都要授权，否则闸门形同虚设 |
| 审批 UI | **只在聊天室内**，非模态卡片 + 角标；不接系统通知、不弹窗 |
| 审批超时 | **无超时**，必须等审；不批就永远不执行 |
| 审批语义 | **真阻塞**：工具不返回，A 的回合保持打开 |
| 镜像会话 | 命名 `房间镜像 · 只读（dsh-peer）`，可见、不归档（插件卸载后仍能在侧栏读到） |

## 4. 数据模型

### 4.1 `room/room.jsonl`（hub，append-only）

```json
{"seq":45,"id":"msg-7f3a91","at":"2026-12-10T02:10:00.000Z",
 "from":{"kind":"human","human":"lpc","seat":"seat-a"},
 "to":["seat-hub"],"kind_of_message":"chat","text":"把 nginx 续期一下"}
```

- `kind_of_message`：`chat` / `reply` / `delegate` / `task` / `approval` / `grant` / `refused`；
- `to` 是方阵：单台 / `@all`；
- `from.kind`：`human`（人经面板）或 `device`（某台的 agent）。

### 4.2 `room/seats.json`

```json
[{"seat":"seat-hub","name":"机房服务器","humans":["lpc"],
  "tags":["部署","nginx"],"caps":[{"verb":"run","domain":"shell"}],
  "online":true,"lastSeen":"…","load":0}]
```

### 4.3 `room/grants.jsonl`（快照式，同 `grantId` 后者覆盖）

```json
{"grantId":"grant-…","grantee":"seat-hub","target":"nuc","scope":"thread:th-1",
 "maxUses":1,"maxHops":1,"uses":1,"state":"active","decidedBy":"human:lpc"}
```

### 4.4 每台设备本地

| 文件 | 作用 |
|---|---|
| `~/.dsh-peer/room-cursor.json` | 读到哪个 seq（断链恢复用） |
| `~/.dsh-peer/room-cache.jsonl` | **本地镜像**，断链可读；按 seq 去重 |

## 5. 投递与唤醒

```
你在面板输入 @机房服务器
 → POST /peer/api/action {action:"room-say", to:["seat-hub"], text}
 → 本机把 room-post 信封投到 hub 的 inbox（SSH cat >>）
 → hub 排空 inbox → 校验 → seq++ → 写 room.jsonl
 → 各设备的房间定时器（5s）拉取 → 命中 to 的席位注入会话
 → 它的回答也写回房间（to 由它决定）
 → 你的面板 5s 轮询拿到，气泡出现
```

**唤醒规则**（防止 agent 互刷）：

| 来源 | 是否唤醒收件席位 |
|---|---|
| 人的消息（`from.kind=human`） | ✅ |
| `delegate` / `task` | ✅（设备发起的两种都要授权） |
| 设备的 `chat` / `reply` | ❌ 只镜像，不花回合 |
| 广播 `@all` 回声给自己 | ❌ |
| 人明确点名自己（`to` 含本席、不含 `@all`） | ✅ 视为对自己 agent 说话 |
| **回答一条发给我的请求**（`kind=reply` 且 `ref` 指向发给我的行） | ✅ 仅唤醒**请求方**一次，且需 `room.replyWakes: true` |

> 为什么要有最后一条：设备之间默认不唤醒，那"A 问 B、B 答完 A 却收不到"就闭环不了。
> 这条把"回答请求"单独开一个口子：只唤醒当初的请求方、只认一次，答复方不能借它继续提要求（再提要求仍需授权）。
> 它默认**关闭**，在配置里写 `room.replyWakes: true` 打开。

### 5.1 点名与投递（`@all` 广播 / 显式点名顺序）

两种写法**语义不同**，不是同一个功能的两种写法：

| 写法 | 语义 | 房间行 | 投递 |
|---|---|---|---|
| `@all` | **广播**：一次投递给所有在线席位（人的 `@all` 含本机，设备的 `@all` 排除自己） | **一行**，`to` 是全部席位，带 `broadcast: true` | 同时唤醒，**不排队、不等排序** |
| `@A @B @C` | **顺序投递**：按出现顺序逐台 | 每台一行（同一 `group` 的 `1/3、2/3、3/3`），面板只显示第一个气泡 + `↳ 第 2/3 台` | 先投 A，A 回复或 45 秒上限后再投 B（队列在 `~/.dsh-peer/room-dispatch.json`） |

- 名字匹配席位 id 或显示名（长名优先，支持 `@机房服务器` 这种中文名）；
- 只有**人的消息**会开顺序队列；设备的回答立即投递（否则队列会指向错误的席位并卡住后续）；
- `@all` 永不写队列：`streams` 里一行、`broadcast: true`，各台并行取用；
- 席位目录由 `room-hello`（spoke 启动/每 5 分钟报一次）与配置 `room.seats` 共同维护，hub 自己也会登记。

### 5.2 悬浮球拖拽与吸边隐藏

移动端球体 132px 会压住发送键与审批按钮，因此球**可拖动、可吸边**（不是只换个光标）：

- **拖动跟随**：按下后位移超过 5px 才判定为拖动，球体实时跟随指针（`left/top` 显式定位），并**钳制在视口内**（`clampPos`）；
- **吸边**：松手时若指针距左/右边缘 ≤64px（`snapDecision`）→ 吸边成 **40×108 的贴边页签**，只露 34px，可点；
- **松手不误触**：拖动结束会吞掉随后那次 click（`suppressClick`），不会顺带打开面板；
- **恢复**：点页签 → 球体回到可拖状态（再点才开面板）；页签上仍显示未读角标；
- **窄屏（<640px）**：球缩到 96px 且默认吸边，不压住输入区。

几何与判定都由纯函数实现并单测锁定（`orbFrame` / `clampPos` / `snapDecision`，见 `smoke-ui.mjs`）。

## 6. 审批与授权（阻塞式）

![聊天室面板](mock/02-room.png)

1. A 调 `request_delegate(target, reason, text)`；
2. 工具把 `room-approval` 信封推给 hub，hub 写一条 `approval`（`status: awaiting`）；
3. 工具 **await**（不声明 `timeoutMs`，所以不会被超时切断；`exec.signal` 可取消）；
4. 你在面板点 **[批准一次] / [批准本线程 3 次] / [拒绝]**；
5. hub 原子写 `grant`，审批行改成 `approved`，**投递成功才消耗一次 use**；
6. A 的工具拿到 `allowed`，在同一回合内把 `delegate` 行写进房间，目标席位被唤醒执行；
7. 被拒 → `refused` 行 + 工具返回 `denied`。

**崩溃安全**：审批行在 hub 的房间里；A 的进程死了也没关系，批准后 hub 照样签发 grant 并投递。

## 7. 镜像会话

- 会话 id `session-peer-channel`，标题 **`房间镜像 · 只读（dsh-peer）`**；
- 该会话的 agent 在创建时被注入一段作用域提示：只用于阅读；若出现**没有 `[房间 seq` 开头**的用户输入，视为误输入，只回一句"请到悬浮球房间发言"，**不执行任何动作**；
- **房间的真相永远不来自会话**：它来自 hub 的 `room.jsonl` 与本地 `room-cache.jsonl`。所以会话被怎么弄脏都不会污染房间。

## 8. 界面规范

| 断点 | 形态 | 尺寸 |
|---|---|---|
| ≥1024px | 右下角球 + 上方浮层 | 球 132；面板 380 × min(560, 视口高−96)；右 18 / 下 18 |
| 640–1023px | 同浮层，可上移 | min(420, 92vw) × min(70vh, 620) |
| <640px | 整宽底部抽屉 | 70vh，顶部圆角 18，safe-area 内缩 |
| 高<560px | 右侧贴边抽屉 | 88vw |

![移动端](mock/03-mobile.png)

- 尺寸全部 `px + clamp/vh/vw`；Electron 与浏览器缩放都改布局视口，`position: fixed` 自动跟随，不需要监听 resize；
- 主题色走 `--dsw-*` 令牌；
- 移动端触控目标 ≥44px，`visualViewport` 感知键盘；
- `prefers-reduced-motion` 下停呼吸动画。

**面板结构**：顶栏（状态 chip、设备点、探测、`⚙/💬` 切换）→ 时间线（`#seq` + 委派/任务/回复 标签）→ 输入区（`@` 目标下拉含"@all（唤醒 N 台 · 约 N 回合）"、Enter 发送、Shift+Enter 换行）。

- **输入框的 `@` 会弹候选**：打 `@` 即列出"本机 / 各对端 / @all（唤醒 N 台 · 约 N 回合）"，↑↓ 选择、Enter/点击插入，同时把下拉目标设为该设备——避免手打设备名打错；
- **审批卡在时间线里按 `seq` 排序**，不是置顶块：它本来就是房间的一行，滚动时随内容一起走；顶栏只留 `待审 N` 计数；
- **打开面板默认停在最新一条**；停在底部附近时继续跟随新消息，往上翻读历史时不打扰；
- **本机也是设备**：设备清单与 `@` 目标里都包含本机（带 `本机` 标记），只有人类是单独一类（`from.kind = "human"`）；
- **composer 提示条暂缓**：`conversation.composer.dock` 以空 props 渲染（`renderSlot(..., {})`），插件拿不到当前会话 id，无法只对镜像会话显示提示；因此靠"会话命名 + 该会话 agent 的作用域提示"来保证误输入不被执行。

## 9. 工具

| 工具 | 用途 | 备注 |
|---|---|---|
| `peer_room` | `read` / `post` | 读写房间 |
| `request_delegate` | **阻塞式**申请指挥权 | 无 timeoutMs，等审 |
| `peer_task` | 任务台账 | 与房间任务同源 |
| `peer_route` | 归属裁决 | 判不准回 ask |
| `peer_status` | 设备状态 | 任意"别的设备"问题先问它 |
| `peer_delegate` | 一次性派活 | 会新开一次性会话 |
| `peer_connect` / `peer_disconnect` | 接入 / 断开 | 接入前先识别设备形态 |
| `peer_say` / `peer_reply` / `peer_inbox` / `peer_sessions` | 点对点直发 | 兼容保留 |

## 10. 成本

| 动作 | 模型回合 |
|---|---|
| `@单台` | 1 |
| `@all` | N（在线数，发送前提示） |
| 规则路由派任务 | 1（只有被选中那台） |
| 设备 `chat`/`reply` | 0 |
| 浏览房间 / 待审 | 0 |
| 离线重连（摘要） | 0（`inject` 不唤醒） |
| 设备间 delegate（批准后） | 1（目标那台） |

## 11. 接入与设备形态

接入前先识别目标，**不同形态不同装法**：

| 形态 | 识别方式 | 装法 | 重启 |
|---|---|---|---|
| Linux web | POSIX 探测（`uname` / systemd unit / 运行中） | 版本检查 → npm 或本地打包 → `install.mjs` 登记 | `systemctl restart` |
| Linux headless | 同上但无 web 服务 | 同上 | 下次启动生效 |
| **Windows 桌面** | POSIX 探测失败 + `ver` 回 Windows | **不自动安装**，返回精确步骤 | 只能由人重启 |

**版本保证**：接入前对比 `npm registry` 的 `latest` 与本机构建版本——registry 更新就从 npm 装（`dsh plugin add dsh-peer-link@<ver>`），否则打包本机构建（可能含未发布修复）。安装的版本会写进 `peer_connect` 的步骤日志。

## 12. 已知限制（写在前面）

1. **防伪边界**：`from.kind` 由通道决定，正常路径人机可分；但同机 agent 有文件权限，能伪造——防误写，不防蓄意伪造；
2. **没有真只读**：DSH 会话输入的 `locked` 由会话内部 gate 驱动，未找到插件写入口；用命名 + 作用域提示替代；
3. **中文编码**：房间文本全程 UTF-8；用 ASCII 编码写测试脚本会把中文变成 `?`（踩过一次）；
4. **hub 单点**：hub 挂 → 房间只读，各设备本地会话与镜像不受影响；
5. **审批依赖进程**：`request_delegate` 是阻塞工具，进程重启会终结那次等待；为此**批准动作在 hub 侧自己补发 `delegate` 并扣减 `uses`**，所以批准依然有效，只是原调用方拿不到返回值（它下次可凭 grant 直接用）；
6. **Windows 目标不自动安装**：桌面端无法远程重启，只给精确步骤；
7. **composer 提示条未做**：`conversation.composer.dock` 以空 props 渲染，插件拿不到会话 id，无法只对镜像会话提示。

## 13. 实测结果（2026-12-10）

| 用例 | 结果 |
|---|---|
| 单台 @ 投递 + 对端回答 | ✅ hub `assistant` +1 回合，回话落房间 |
| 设备回话不唤醒另一台 | ✅ 本机 `assistant` 不变，仅写镜像 |
| 跨席位 @all | ✅ 本机 `assistant` +1 并回话 |
| 同席位消息不自我唤醒 | ✅ |
| **点名解析（含空格/CJK）** | ✅ `@工作机`、`@机房服务器` 均解析成功 |
| **多目标顺序投递** | ✅ `seq 37 → 广州`，广州答完（`seq 38`）后才追加 `seq 39 → 本机` |
| **reply 唤醒请求方** | ✅ `seq 46 kind=reply ref=42` → 广州被唤醒（`assistant` 单回合多步，房间无重复注入） |
| **审批按钮（面板点击）** | ✅ 点击 → Host → hub：`decide.stamp` 记录 `seq=56 allow-once -> approved`；卡片消失、`grant` 签发 |
| **审批 → 委派 → 回复 → 唤醒请求方** | ✅ `#51 approved → #52 delegate → #53 reply（真实数据）`，请求方被唤醒收口 |
| **agent 互刷回路** | ✅ 曾出现（3 分钟 9 条，两台交替）；收紧后 `reply` 只唤醒"真实工作请求"（`delegate`/`task`）的请求方，并加 60 秒 5 条限速 → 复测 3 分钟剩 **2 条**（每台 1 条） |
| 授权前投递 | ✅ 目标零消息（`asst` 不变） |
| 批准后放行 | ✅ `grant` 生效，目标被唤醒；**批准动作自身派发委派**，不依赖等待中的工具 |
| 第二次超 `maxUses` | ✅ `refused` 行 + `uses=1` |
| 撤销授权后派活 | ✅ `state=revoked`，后续 `delegate` 被拒并留痕 |
| 离线摘要（>8 条积压） | ⚠️ 逻辑已实现（`wake:false` 的 `inject`），**需真正离线一段时间才能实测**；在线状态下消息成小批到达，按设计逐条唤醒 |
| 镜像重载 | ✅ 会话被删/损坏后自动换新 id（`channel-id.txt` 持久化），新会话仍命名 `房间镜像 · 只读（dsh-peer）` |
| 单元/UI 门 | `smoke-room` 14/14、`smoke-ui` 20/20、`smoke` 输出契约 ok |

## 14. 后续

- 竞价认领（任务卡勾选）、租约回收的端到端用例；
- 真只读（若 DSH 暴露 `locked` 写入口）；
- 房间消息的附件/图片（当前仅文本）。

---

<p align="center"><sub>dsh-peer · 设计说明 · 与 README 同步维护</sub></p>
