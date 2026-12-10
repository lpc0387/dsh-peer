# 测试矩阵与复现方法

这份文档回答两件事：**怎么证明它能用**，以及**跑测试时不会碰坏什么**。

所有离线门都不连真实设备、不读写你的 `~/.dsh`（用临时 HOME 隔离），可以直接在 CI 跑。

---

## 1. 离线门（CI 每次 push 都跑）

| 门 | 命令 | 断言什么 |
|---|---|---|
| Host 契约 | `node smoke.mjs .` | 12 个工具都带 `output { schema, render }`；两条路由注册；`/peer/api/state` 返回快照；归属路由表命中 |
| 房间存储 | `node smoke-room.mjs` | `seq` 单调、寻址过滤、`@all` 展开、grant 消耗/用尽/撤销/过期、审批记录原地改写、末尾半行不炸读取 |
| 动作路由 | `node smoke-routes.mjs .` | 真的对路由发 POST/GET（事件型 request）：`probe`、`room-decide`、`room-say` 都返回 JSON；失败信息不是作用域错误；hub 角色下能写入房间并出现在 state |
| 离线规则 | `node smoke-offline.mjs .` | 10 条积压 → **只产生 1 条静默摘要**（`inject`，不唤醒）；游标推进到 10 |
| 客户端注册 | `node smoke-client.mjs .` | 客户端半边注册进 `shell.overlay`，返回 `{ inject: ['slots'], apply }` |
| 面板渲染 | `node smoke-ui.mjs .` | 用真实客户端代码 + 合成 state：时间线、`#seq`、待审卡在时间线里（不是置顶）、`@` 目标（含本机）、骨架占位、角标 |
| 市场索引 | `node scripts/check-index.mjs` | `index.json` 符合 format 1，指向 npm 上的版本 |

一口气全跑（Windows PowerShell 里把 `node` 换成宿主的 node 即可）：

```bash
for f in smoke.mjs smoke-room.mjs smoke-routes.mjs smoke-offline.mjs smoke-client.mjs smoke-ui.mjs; do
  node "$f" . || exit 1
done
node scripts/check-index.mjs
```

## 2. 真机测试（已做过的，两台）

环境：工作机 桌面版（spoke，`seat: seat-a`）+ 机房服务器 web 版（hub，`seat: seat-hub`）。

| 用例 | 做法 | 结果 |
|---|---|---|
| 单台 `@` 投递 | 以人类身份发 `@机房服务器 …` | hub 起来答话，房间 `seq` 递增 |
| 顺序投递 | 一条消息里 `@机房服务器 @工作机` | 先投广州，广州答完才投本机（`room-dispatch.json` 队列） |
| 设备间不打扰 | 设备回话 `to: [对方]` | 对方 `assistant` 计数不变，只写镜像 |
| `reply` 唤醒请求方 | 本机 `reply` + `ref=<请求 seq>` | 请求方被唤醒一次；`chat` 回复不再唤醒 |
| 审批 → 委派 → 回执 | 面板点批准 | `grant uses 1/1`、`delegate` 落盘、本机执行并回真实数据 |
| 撤销授权 | 房间撤销后再派活 | `refused` 行 + `state=revoked` |
| 离线摘要 | 单测模拟 10 条积压 | 1 条摘要、不唤醒、游标推进 |
| 防互刷 | 两台连续对话 | 收紧后 3 分钟从 9 条降到 2 条 |

## 3. 三端测试（第三台设备）

第三台是**别人的机器**，所以规则是"可证明的零污染"：

- **独立 `DSH_HOME`**：`DSH_HOME=/tmp/peer-test-home`，不碰对方的 `~/.dsh`；
  对方的侧栏、会话、记忆一条都不会多出来；
- **独立 profile**：只在那个临时 DSH_HOME 里写 `profiles/peer-test/`；
- **一个临时端口**：`dsh web --profile peer-test --port 4155`，只监听 `127.0.0.1`；
- **插件包**：`npm i -g dsh-peer-link`（约 473KB），跑完 `npm rm -g dsh-peer-link`；
- **借用 hub 钥匙**：临时放到测试账户 `.ssh/hub_key`（600），跑完删除。

跑之前与跑之后各拍一次 `/home/<对方账户>/.dsh` 的快照（文件列表 + 大小 + `storages/workspace.json` 的 sha256），逐项对比，预期差异为零。

脚本：`scripts/third-device/setup-third.sh`、`scripts/third-device/teardown-third.sh`。
`teardown` 会删除 profile、状态目录、工作目录、借用钥匙与 npm 前缀，**逐项回读**并打印 `leftovers: N`，干净后才提示你 `userdel -r`。

三端要验的三件事：

1. 一条 `@all` 人话 → 三台都收到，房间 `seq` 只有一份（单写者）；
2. 一条只 `@第三台` 的话 → 只有它被唤醒，另外两台 `assistant` 不变；
3. 三端的 `room-cache.jsonl` 里，同一条 `seq` 的 `text` 完全一致。

### 实测结果（2026-12-10，第三台 `203.0.113.10`）

**结论：三端"投递 + 回复"都跑通了，且每条只回一次。**

第三台是别人的机器，全程隔离：以丢弃账户 `peer-test` 运行，`DSH_HOME=/tmp/peer-test-home`，只监听 `127.0.0.1:4155`，模型凭据用**操作者自己的** `.credentials.yaml` 副本（600，测完删除）。

| 用例 | 房间记录 | 结果 |
|---|---|---|
| **`@all`（人的）** | `#101→seat-hub`、`#103→seat-a`、`#105→seat-b`（同一组 `1/3、2/3、3/3`） | ✅ 三端各回一行：`#102 机房服务器 收到`、`#104 工作机 收到`、`#106 测试机 收到` |
| **显式点名三台** | `#95→seat-hub`、`#97→seat-b`、`#99→seat-a` | ✅ `#96 / #98 / #100` 三端各回一行 |
| 每条只回一次 | 同一 `(席位, ref)` 的第二次写入被 hub 丢弃 | ✅ |
| 一条消息只显示一次 | 行带 `group/part/parts`，面板渲染成 1 个气泡 + `↳ 第 2/3 台` | ✅ |
| 三端同一 `seq` 内容一致 | `sha256(seq 68) = 8ff8cf478e0da73b` | ✅ |

**语义说明**：人的 `@all` 包含自己那台（"@all 报到"自己也该答）；设备发的 `@all` 仍排除自己（防自唤醒循环）。

撤场核对（同一天）：进程 kill、`/tmp` 与测试账户 home 清空、`~/.dsh` 从未为测试创建、我们那把公钥从所有账户移除（`grep -c` 均为 0）、对方 `dsh-gate` 与 `:3080` 实例照常运行。

### 投递语义（2026-12-11 实测）

| 用例 | 房间记录 | 结论 |
|---|---|---|
| **`@all` 广播** | 一行 `seq 107`，`to` = 全部席位，`broadcast: true`，**无** `room-dispatch.json` | ✅ 不排队 |
| **同时唤醒** | `seq 108`（机房服务器）与 `seq 109`（工作机）同 `ref=107` 并行返回 | ✅ 各台独立唤醒 |
| **显式点名顺序** | 首个席位立即收到，其余进 `room-dispatch.json`，单跳上限 45 秒 | ✅ 路由测试 18/18 |

### 悬浮球吸边（2026-12-11）

`orbFrame()` 的几何由单元测试锁定（`smoke-ui` 27/27）：贴边页签 40×108、露 34px、左右边缘偏移 −6px；桌面未吸边 132px、窄屏 96px 且默认吸边。

### 早期一次未通过的记录（保留以说明演进）

第一次三端测试只证明了"投递与记录一致"：第三台全新 `DSH_HOME` 没有模型凭据，`assistant=0`、房间没有它的回复。当时的结论是"对话未跑通"。后来改用操作者自己的凭据副本并修正 `@all`/去重逻辑，才有了上面的完整结果。

撤场（脚本 `scripts/third-device/teardown-third.sh` 的同款逻辑）：

- 进程已 kill、`/tmp` 下所有文件已删、`~/.dsh-peer` 已删、**`~/.dsh` 从未为测试创建**（最终核对为 absent）；
- 对方服务不受影响：`dsh-gate` active、`dsh web --port 3080` 与 catalog 服务仍在运行；
- hub 侧把测试席位从 `seats.json` 移除（其余两个席位保留），过期投递队列清掉。

## 4. 真机测试的取证方式（不靠猜）

房间是唯一真相，所以取证只看文件：

```bash
# 最近几条房间消息
node -e 'const fs=require("fs");const rows=fs.readFileSync(process.env.HOME+"/.dsh-peer/room/room.jsonl","utf8").split("\n").filter(Boolean).map(l=>JSON.parse(l));for(const r of rows.slice(-5))console.log(r.seq,r.kind_of_message,JSON.stringify(r.to),r.from.seat)'

# 审批与授权
tail -2 ~/.dsh-peer/room/grants.jsonl
cat ~/.dsh-peer/decide.stamp 2>/dev/null || cat ~/.dsh-peer/decide-error.stamp 2>/dev/null

# 某台是否被唤醒（会话里 assistant 条数）
# 见 docs/troubleshooting.md 的“现场诊断入口”
```

## 5. 已知未覆盖

- `request_delegate` 在**真实回合里被重启打断**的恢复路径：逻辑已实现（批准侧自补发委派），未做真机演练；
- Windows 桌面端作为**被接入方**的全自动安装：故意不做，只给手动步骤；
- 房间附件/图片：未实现。
