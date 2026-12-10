# 手机席位：给 dsh-peer 补一套非 SSH 的传输

## 为什么需要新协议

现有 spoke 靠 **SSH 拨号**：把信封写进 hub 的收件箱目录，再读房间尾部。
手机端做不到这件事：没有 ssh 客户端、没有私钥、也不该被要求开端口。手机能做的只有**出站 WebSocket**。
所以"手机上的 dsh 成为房间里的一员"必须新增一条传输，而不是复用 SSH。

## 目标

- 手机端 dsh 与其它席位**同权**：能收 `@`、能 `@all`、能回话、能被批准后派活；
- 传输只用**一条出站 WSS**，不做端口映射；
- 复用现有房间逻辑（`postHuman` / `appendRoom` / `seatDirectory`），不重写投递语义。

## 帧格式（JSON，一行一帧）

握手：

```json
// 手机 → hub
{"kind":"hello","seat":"seat-phone","name":"手机","human":"lpc","token":"<seat-token>","caps":"chat,approve"}
// hub → 手机
{"kind":"hello-ack","seat":"seat-phone","seq":128,"seats":[{"seat":"seat-hub","name":"机房服务器","online":true}]}
```

发送与接收：

```json
// 手机 → hub
{"kind":"post","to":["seat-hub"],"kind_of_message":"chat","text":"帮我看看这台机器的 nginx","thread":"th-1"}
// hub → 手机
{"kind":"posted","seq":129}
// hub → 手机（新行主动推送，不用轮询）
{"kind":"row","row":{"seq":130,"from":{"kind":"device","seat":"seat-hub"},"to":["seat-phone"],"text":"已 reload"}}
// 手机补拉（断线重连后）
{"kind":"pull","since":130}
// hub → 手机
{"kind":"rows","rows":[...]}
```

错误与限额：

```json
{"kind":"refused","reason":"rate-limit"}
{"kind":"refused","reason":"bad-token"}   // 随后断开
```

心跳：客户端每 25 秒一个 `{"kind":"ping"}`，hub 回 `{"kind":"pong"}`；60 秒无帧视为离线。

## 认证

- 每个席位一个 token（配置 `room.seatTokens`，或 hub 生成后写进 `seats.json` 旁边的 `tokens.json`）；
- 比较用定时安全比较（长度固定的 SHA-256 后再比）；
- token 只走 WSS；hub 日志里只记席位与 token 前 6 位。
- 与 SSH 席位的关系：SSH 席位靠"能写 hub 的目录"证明身份，WS 席位靠 token；两者都进入同一份 `seats.json`。

## 与现有语义的关系

| 语义 | 是否改变 |
|---|---|
| `@单台` 顺序投递 | 不变；手机只是多一种收件通道 |
| `@all` 广播 | 不变；手机在同一行里收到 |
| 审批卡 | 不变；手机收到 `approval` 行，`decide` 走 `POST /peer/api/action` |
| 离线不补 | 不变；重连后用 `pull since` 补齐，超过 8 条仍是摘要 |
| 防刷 | 不变；60 秒 5 条的限制在 hub 侧 |

## 实现位置

- hub：`index.js` 里新增 `startRoomGateway()`（独立 `http` 监听，默认 `8789`，可配 `room.gatewayPort`），
  收到 `post` 时调用现有的 `postHuman()`；
- 手机：由手机端插件连接该 WS（APK 内是 `ws://127.0.0.1:8789`，跨设备是 `wss://hub:8789`）；
- 测试：`smoke-gateway.mjs` 用裸 WebSocket 客户端模拟手机，断言
  握手 → 发帖 → hub 写房间 → hub 推 `row` → 断线重连 `pull since` 补齐。
