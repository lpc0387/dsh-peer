# 安全红线

这个仓库被公开，且包会发布到 npm。**任何真实基础设施信息一旦进入产物，就是一次事故**——已经发生过一次（README、docs、git 历史、README 图片都泄露过地址与设备名），所以规则写成硬的。

## 绝对禁止进入仓库 / npm 的内容

| 类别 | 例子 | 允许的写法 |
|---|---|---|
| 公网 IP | 真实服务器地址 | `203.0.113.10`（RFC 5737 TEST-NET） |
| 域名 / 主机名 | 真实站点、机器名 | `hub.example.com`、`workstation` |
| 用户名 / 账户 | 真实账号 | `user@`、`your-user` |
| 设备名 / 席位 | 真实设备昵称、seat id | `机房服务器`、`seat-a`、`seat-b` |
| 私钥 / 路径 | `~/.ssh/<真实文件名>`、个人 home 路径 | `~/.ssh/id_ed25519`、`~` |
| token / key | npm、GitHub、模型 API key | 绝不出现，用环境变量 |

脚本里的主机、用户、密钥路径**必须是参数或环境变量**，不能硬编码（参考 `deploy-hub.ps1`）。

## 发布产物 = 四件东西，逐一检查

1. **文本**：README、docs、示例、测试夹具、CI、commit message；
2. **图片**：PNG/SVG 是像素，`git grep` 看不见——mockup 必须由占位符生成，**提交前逐张看图**；
3. **git 历史**：`git log --all -S '<敏感串>'` 必须为 0 条；历史泄露要 `filter-branch`/`filter-repo` 重写并强推；
4. **npm tarball**：发布后下载并 `tar -xzf` 拆开，验 README + docs + 图片，不能只看仓库。

另外：**清洗脚本不能进仓库**——它自身会列出全部敏感串；放在仓库外，敏感串运行时拼接。

## 强制门

```bash
node scripts/audit.mjs --strict     # 必须输出 audit: clean
```

它已挂在两处，绕过即违规：

- `package.json` → `scripts.prepublishOnly`（`npm publish` 前自动跑）；
- CI 第一步（`.github/workflows/smoke.yml`）。

## 发现已泄露时的处置顺序

1. 清工作树（含重画图片）；
2. 改写 git 历史并 `--force` 推送，删 `refs/original`、`reflog expire`、`gc --prune=now`；
3. 发布干净新版本，让 npm 页面与默认安装覆盖为干净内容；
4. 下架 / 弃用所有泄露版本（`npm unpublish … --otp` 或整包 `npm unpublish <pkg> --force`，注意删除后包名锁 24 小时）；
5. 复核：`git log -S` 为 0、tarball 拆开无命中、`dist-tags.latest` 指向干净版本。

## 报告问题时

- 不要在 issue / PR / 对话汇报里贴真实地址、token 或设备名；用占位符描述。
- 若怀疑某个版本已泄露，先按上面第 4 步处置，再开 issue。
