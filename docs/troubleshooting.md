# 故障排查与踩坑记录

这些不是"理论上的错误码"，是这个项目从第一行代码到现在**真实踩过的坑**，每条都附了根因和修法。
README 只保留功能与用法，问题记录集中在这里。

## 客户端半边莫名不更新（root 因：pnpm 把插件换回 npm 版本）

**症状**：改了 `client.js`、也重启了服务，浏览器/手机上的交互仍是旧的（例如"球有 grab 光标但拖不动"）。

**原因**：profile 的 `package.json` 把插件声明成 npm 依赖（如 `"dsh-peer-link": "0.2.0"`）。任何一次 `pnpm install`（市场安装、升级、重启触发的依赖同步）都会把 `node_modules/dsh-peer-link` 换成 registry 上的旧版本，手抄进去的文件被挪到 `node_modules/.ignored/`。

**确认**：

```bash
P="$HOME/.dsh/profiles/web"
node -e 'console.log(require(process.env.HOME+"/.dsh/profiles/web/package.json").dependencies["dsh-peer-link"])'
readlink -f "$P/node_modules/dsh-peer-link"
grep -c snapDecision "$P/node_modules/dsh-peer-link/client.js"   # 0 = 旧代码
```

**修复**（让安装无法再替换它）：

1. 把文件放进 profile 内的 `vendor/dsh-peer-link/`；
2. 依赖改成 `"dsh-peer-link": "link:./vendor/dsh-peer-link"`；
3. 在 profile 目录跑一次 `pnpm install`；
4. 重启并复核 `grep -c snapDecision` 大于 0（重启后再查一次，确认没被再次替换）。

**一键修复（推荐）**：重跑安装器即可，它会把文件复制进 `<profile>/vendor/dsh-peer-link`、把 `node_modules/dsh-peer-link` 指向那份副本、把依赖改写成 `link:./vendor/dsh-peer-link`，最后打印 `verified: yes`：

```bash
node install.mjs --home ~/.dsh --profile web
```

这里以前只写 bundles，不写 vendor/link，所以"安装一次就被降级"的问题对所有用户都存在；现在安装器与 `smoke-install.mjs`（CI 里跑）一起保证这件事不再发生。

**教训**：部署后只做 `node --check` 不够——那只能证明"文件存在且语法正确"，不能证明"服务真的加载了这份文件"。部署脚本必须校验一个**本次改动才有**的字符串。

## 速查表

| 症状 | 根因 | 修法 |
|---|---|---|
| `tool "peer_x" must declare output { schema, render }` | dsh `0.2.2-rc.1` 的 `tools.register` 强制要求 `output`；`rc.5` 允许省略 | 每个工具显式声明 `output: { schema, render }`；插件里统一挂一个 `TEXT_OUTPUT` |
| 球在、工具却没有 | 同上：注册被 `output` 校验拦住，异常被 `try/catch` 吞掉 | 修 `output`；把这条契约写进冒烟测试 |
| 页面报 `session/not-found` | 建会话时没给 `meta.cwd`，会话落到 `sessions/_no-cwd/` | `create({ meta: { cwd } })` |
| 回合 `turn/end error`，没有模型请求 | `agentDefaultModel` 取值方式不对（不是 `current()`） | 用 `currentSelection()` |
| `session "x" already exists` 但恢复不成功 | 恢复参数名是 `resumeSessionId`，写成 `sessionId` 永远找不到 | 改参数名 |
| `already owned by an active write handle` | 进程崩溃/重启留下 `session.lock`；或**在 Agent 还活着时删了会话目录** | 恢复前清锁；**不要手删正在使用的会话目录** |
| `stored session "x" failed validation: event at seq N lacks an identified message` | 注入的 user 消息没有 `message.id` | 见下节 |
| 球上的未读角标永远挂着数字 | 角标数的是 outbox **全部行数**，不是"未取走" | 拉取后归档并清空对端 outbox；只有被拨入的主机才显示角标 |
| `peer_delegate` 报 `MISSING_CREDENTIAL` | 对端的 headless profile 默认关闭凭据仓库，只认 `DEEPSEEK_API_KEY` | 见「headless 复用登录态」 |
| `peer_delegate` 报 `TRANSPORT: Connection error (ETIMEDOUT)` | 对端 headless 的模型路由与 web 不同（缺模型列表/指向了没 key 的路由）；偶发网络抖动 | 把 web profile 的模型配置原样复制到 headless；重试一次 |
| 改了 Host 半边不生效 | HMR 只重放配置，不重新 import 模块 | 重启 DSH |

## 长标题：`lacks an identified message`

**这是本项目最贵的一次 bug**，因为它不报错，只是把会话写坏，直到下次重载才炸。

根因：`agent.followup()` 接受的是**完整 UserMessage**，不是 `{ content, source }`：

```js
// ✗ 写出一条没有 id 的 user 消息，重载时校验失败
await handle.agent.followup({ content, source: { kind: 'peer' } })

// ✓ 与产品自己的 prompt 控制器一致
await handle.agent.followup({ id: randomUUID(), role: 'user', content, source })
```

日志里的区别一目了然（`data.id`）：

```json
{"type":"user/message","seq":8,"data":{"content":[...],"source":{"kind":"peer"}}}       ← 坏的
{"type":"user/message","seq":8,"data":{"id":"1e1b0708-","role":"user",...}}            ← 好的
```

**排查技巧**：会话日志是**多帧 zstd**（append 模式），Node 的 `zstdDecompressSync` 只解第一帧。
按 zstd magic（`28 B5 2F FD`）切帧逐段解压，才能看到全部事件；`scripts/` 里就是这么做的。

## headless 复用登录态

`peer_delegate` 在对端跑的是一条 `dsh --profile headless`。出厂 headless profile **故意关闭**
凭据仓库，所以它永远拿不到 GUI 的登录态，只会报缺 `DEEPSEEK_API_KEY`。

正确做法是把 headless 对齐成"和 web 实例一样"：把它 `profiles/headless/cordis.patch.yml` 写成

```yaml
- id: credentials
  disabled: false
- id: authorization
  disabled: false
- id: deepseek-account
  disabled: false
# 下面两段直接从 profiles/web/cordis.patch.yml 复制，保证 provider、模型列表、
# apiKeyEnv 名字都与这台机器实际可用的路由一致
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config: { providers: { ... } }
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config: { provider: ..., model: ..., reasoningEffort: ... }
```

> 只补偿 `MISSING_CREDENTIAL` 而不改路由，会换来 `TRANSPORT: ETIMEDOUT` —— 因为它指到了
> 一条这台机器没有 key 的默认路由。**两件事要一起改。**

## 渠道会话的三种失败，处理方式相反

| 恢复失败的信息 | 含义 | 正确动作 |
|---|---|---|
| `failed validation` / `corrupt` | 存储层也用不了这个文件 | 删掉重建（插件自动做） |
| `already owned by an active write handle` | 还有活动 Agent 持有该 id | **绝不能删**，只能重启进程 |
| `already exists` | 存储里已有该 id | 先看恢复失败的具体原因，再决定 |

早期版本一律"删掉重建"，结果把 `already owned` 的场景越修越死。现在插件按上表分流，
并在 `inject-error.stamp` 里留下可读原因。

## 现场诊断入口

插件会在 `~/.dsh-peer/` 留几个戳，出问题时先看它们：

| 文件 | 说明 |
|---|---|
| `start.stamp` | 插件实例何时被组合出来（含 role 与 peers 数量） |
| `drain.stamp` | 信箱排空循环最后一次心跳（每 3 秒） |
| `channel.stamp` | 渠道会话是 `created` 还是 `resumed`，用了哪条模型路由 |
| `resume.stamp` | 恢复失败的原文 |
| `inject-error.stamp` | 注入失败的原文（通常就是会话被占/损坏） |
| `seen.json` | 已经从对端取走过哪些回信 id |
| `outbox.jsonl` / `outbox.delivered.jsonl` | 待取走的回信 / 已被取走的历史 |

## 端到端测试怎么做（不要用 `peer_delegate` 验证 UI）

`peer_delegate` 每调用一次就在对端**新开一条一次性 headless 会话**——那是"派活"，不是"对话"。
测插件本身要用三种离线/在线测试，分别覆盖不同层：

```bash
node smoke.mjs .          # Host 半边：路由、10 个工具、output 契约、归属裁决
node smoke-client.mjs .   # Client 半边：是否注册进 shell.overlay
node smoke-ui.mjs .       # 面板/角标：真实客户端代码 + 合成状态，14 条断言
```

`smoke-ui.mjs` 用桩 React 渲染真实的 `Panel` / `Badge`，断言人到底看到什么：
设备行、延迟、离线原因、链路串、归属规则、台账本地化状态、接入表单、角标有无、空状态文案。

## 房间（room）专属

### 中文到了对端变成 `?`

不是房间的问题，是**写测试脚本时用了 ASCII 编码**：`Set-Content -Encoding ASCII` 会把中文直接变成 `?`，之后无论怎么传都是问号。
含非 ASCII 的脚本一律用 `write` 工具写（UTF-8，LF 结尾）；shell 里的 heredoc 遇到 CRLF 还会报 `EOF is not defined`。

### 两个 agent 开始互刷消息

旧版本把"设备回话"也当成唤醒条件，于是 A 回 B、B 回 A，几条就烧掉好几个回合。
现在规则是：**只有人的消息、或显式 `delegate`/`task` 才唤醒**；设备的 `chat`/`reply` 只写镜像、不花回合。自己发的消息也不会回声唤醒自己。

### 批准了但 grant 没生效

先看文件位置：grant 在 **`~/.dsh-peer/room/grants.jsonl`**（房间目录里），不是 `~/.dsh-peer/grants.jsonl`。
审批行状态在 `room.jsonl` 的 `approval.status`；投递记录在 `room/delivery.jsonl`。

### 房间 seq 跳号或回退

`seq` 由 hub 单写者分配，进程内会缓存当前 seq。**手工截断 `room.jsonl` 后必须重启 hub**，否则它会从缓存继续编号。

### 插件改名后页面报 `loaded without registering`

包身份有四处必须一致：目录名、`package.json` 的 `name`、profile 的 `bundles` 列表、以及**包内自带的 `cordis.patch.yml`**（它也会插一行）。
少改一处就会表现为"文件都对、页面就是起不来"。

### 面板报 `isHub is not defined`

房间状态的 `const`（`isHub`/`hubRoom`/`roomEnabled`）必须声明在**读它的 snapshot 之前**，而且要在 `mailboxDir` 之后。
插错位置就是运行时 `ReferenceError`，而 `node --check` 查不出来——单元测试（`smoke.mjs` 会真的执行一次 snapshot）才能抓到。

### 插件装上了但启动没反应（`start.stamp` 不更新）

先看 `dsh-web.log` 有没有 `failed to import ... room.js`。
`package.json` 的 `files` 数组漏了文件时，打包/拷贝就会少文件，插件 import 失败、整行没激活，面板表现为 `/peer/api/state` 回 **404**（而不是 401）。
`dsh-peer` 曾漏过 `room.js`，现在 `deploy-hub.ps1` 会一次拷 7 个文件并在远端 `node --check`。

### 审批卡点了批准，但对方没收到

`request_delegate` 是阻塞工具：DSH 重启会终结那次等待。因此批准动作在 hub 侧**自己补发 `delegate` 并扣一次 use**，不再依赖原调用。
若仍然没收到，按顺序查：`room.jsonl` 里 `approval.status` 是否 `approved` → `grants.jsonl` 是否多了一条 `uses=1` → `room.jsonl` 是否补了一条 `delegate` 行。

### hub 上 `request_delegate` 报 `未配置 room.hubPeer`

旧版本在 hub 上也走 SSH 投递。现在 hub 本地写审批行、本地等待；只有 spoke 才需要 `room.hubPeer`。

### 路由处理器里报 `xxx is not defined`

`apply()` 里的路由处理器**不能**直接引用 `createLink` 内部的量（`isHub`、`hubRoom`、`postToHub`、`stamp`…）。
它们不在同一个作用域，`node --check` 也查不出来，只有点下去才炸，且表现是"按钮没反应"。
约定：路由层只调 `link.*`（`sayRoom/readRoom/decideRoom/revokeRoom/stamp`），新加动作照此办理。
`smoke-routes.mjs` 会真的给路由发 POST，这类作用域错误会让测试失败而不是让用户白点。

### 房间突然被两个 agent 刷屏

`room.replyWakes` 开启后，`reply` 能唤醒请求方；若允许"回复普通聊天"也唤醒，两台 agent 会互相应答。
现在的规则是：**只有 `delegate`/`task` 的回复才唤醒请求方**，并且同一席位 60 秒内超过 5 条 chat/reply 会被 hub 拒写并留 `refused`。
出现刷屏时先看 `room.jsonl` 里 `kind_of_message` 的比例与时间分布，再确认两端都在跑新版本。
