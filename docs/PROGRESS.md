# MoonLight 2.0 本机进度与复验

## 2026-12-25 分组授权与模型可见性

从 `20bc6135` 复核首期 PRD 1.2，代码提交 `acf1c75b`。逐项证据、缺口及复验步骤见[A01–A36 验收进度](ACCEPTANCE.md)。

- 在 Debian 12、Node.js 24.24.0、npm 11.21.3 和隔离 PostgreSQL 16.16 上运行 `npm run db:migrate:pg`。空库执行 45 项，重复运行跳过 45 项。
- 管理测试从 `createAdminApp` 注入已认证主体，经权限中间件验证五条路由、字段默认值、非法输入、换组保留清单、并发绑定与撤权、重授和删组重建。登录与密钥签发另验。
- `createProxyApp` 连接隔离库与本机 HTTP 模拟上游。用内部 ID 与调用名不同的独立模型核对列表、清单及实际出站，覆盖组停用、资源移除和恢复。结算沿用既有请求快照和事务写入。外部供应商扣款未核验。
- 构建 core 后设置 `MOONLIGHT_TEST_DATABASE_URL` 与 `OCTAFUSE_WEBSITE_ROOT`，运行 `npm run test:unit` 通过 2,750 项，零跳过。部署脚本单测 15、文档 4、数据库 46、关键写入 10、core 712、工具 17、proxy 835、admin 1,111。
- `npm run typecheck`、core 和 proxy 的 `build`、`npm run verify:proxy-bundle`、admin 的 `build:docker` 通过。`npm run lint -w @octafuse/admin` 有 4 条既有警告，零错误。

## 2026-12-25 mysql2 修复后续失败项

- `scripts/db/lib/migration-tables.test.ts` 的 17 项全部通过。0042/0043 新增的 11 张 MoonLight PostgreSQL-only 表已按父表到子表顺序登记为保留数据，`api_keys.moonlight_group_id → moonlight_gateway_groups` 外键已纳入校验。ETL `--truncate` / `--prune` 在检测到这些表或 API Key 扩展设置时停止，避免清理时级联丢失。
- Admin 路由适配器过滤改为在供应商模型名命中专用适配器时隐藏无规则的泛型转换项，同时保留当前已选项和未识别名称时的全量候选。`route-utils.test.ts` 85 项全部通过。
- `en`、`zh`、`ja`、`ko` 补齐 `gemini-image-edit`、四个 OpenAI 文本转换适配器的 purpose/mapping，以及对应 lossiness 文案。

[项目入口](PRODUCT.md) · [工作区与分支](UPSTREAM.md) · [路线图](ROADMAP.md) · [上游开发说明](developers/local-development.md)

## 2026-12-25 分组计费、故障切换与断流结算复验

基线为 `origin/v2/develop` 的 `fbe28743`。在独立工作树安装依赖，使用 Debian 12、Node.js 24.24.0、npm 11.21.3、Git 2.39.5 和临时 PostgreSQL 16.16。入口测试通过 `createProxyApp` 发起请求，通过本机 HTTP 模拟上游，等待后台记账完成后核对数据库。

| 验证项 | 实测结果 |
|---|---|
| 迁移 | `npm run db:migrate:pg` 在空库执行 45 项，重复运行跳过 45 项。另在带有模型和分组的 `0044` 测试库升级，执行 1 项、跳过 44 项，保留 0.8 倍率和已开启的保本设置。新增模型价默认为空，粘性空闲期默认为 3600 秒。 |
| 分组与成本 | 本地价 1.00 美元，主备成本 0.30、0.60，实扣均为 0.80。调价至 1.20 后实扣均为 0.96。成本 0.95 时保本开启扣 0.95，关闭扣 0.80，差额 −0.15。含用量的失败与随后成功的两次出站累计成本 0.90，按成本只扣一次。核对了明确零价、缺价跳过、协议优先、粘性、折扣和改绑审计。 |
| 文本与图片 | 设置 `MOONLIGHT_TEST_DATABASE_URL` 后，`node_modules/.bin/tsx --test packages/proxy/src/routes/v1/moonlight-*.integration.test.ts` 通过 44 项（含两个外层测试）。覆盖原生及六向转换、工具调用、首事件前切换、输出后断流和取消。两段式转换中断时保留 2 个输出 Token，成本 0.12，实扣 0.32。图片核对按张和按 Token、思考图、缺用量、首图后断流和出站次数。 |
| 事务 | 两次并发调用各扣 0.80，周期额度合计扣 1.00，永久余额扣 0.60。用无效分组触发外键错误后日志和余额回滚。恢复分组后并发重放同一记账事件 3 次，仅生成一条日志、一条结算和一条扣费审计。调用不产生现金实收记录。 |
| 工程检查 | `npm run typecheck` 含管理端通过。`npm run test:unit -w @octafuse/core` 通过 711 项，设置隔离库后 `npm run test:unit -w @octafuse/proxy` 通过 831 项（含上述入口测试），`npm run test:critical-writes` 通过 10 项，均为零跳过。依次构建 core、proxy 并运行 `npm run verify:proxy-bundle` 通过。`OCTAFUSE_WEBSITE_ROOT=/tmp/octafuse-website npm run test:docs` 通过 4 项，`git diff --check` 通过。 |

## 2026-12-25 已授权请求与分组删除并发结算修复

基于本工作树 `a71c21ec` 增量修复，未触碰主仓或参考仓。临时 PostgreSQL 16.16 上通过真实代理入口和本机 HTTP mock 控制上游响应时机。

| 验证项 | 实测结果 |
|---|---|
| 修复前复现 | 文本入口上游已接收请求并暂停响应，测试提交删除原分组后再放行响应。客户端仍收到 200，但结算写入触发 `23503`，日志与扣费事务整笔回滚。 |
| 修复后文本与图片 | 同一时序分别覆盖文本和图片入口。请求日志及结算各 1 行，预算或钱包合计只增加 0.80，审计各 1 行；上游成本 0.30、计费资源和请求时分组 ID/名称/倍率快照保留，实时 `gateway_group_id` 为 NULL。删除后创建同名分组仍不绑定旧 Key，后续请求 403、上游 0 次、余额无变化。 |
| 事务错误与幂等 | 将回滚用例改为钱包金额精度溢出，在真实结算事务中得到 `22003`。请求日志、结算和审计均未残留，修复余额后并发重放 3 次仍仅写 1 份结算和审计、只扣 0.80。未吞数据库异常。 |
| 实现与专项 | `critical-writes.impl.ts` 在用户余额锁之前对请求时分组执行同事务 `FOR KEY SHARE`。另用隔离连接让结算等待用户行锁，并观测并发删组等待持有中的分组行锁；结算提交后删组完成，历史快照保留且外键置空。文本与图片入口专项共 46 项通过，0 失败、0 跳过。 |
| 工程检查 | 全仓 `npm run typecheck` 通过（含 admin），core 711 项、proxy 833 项、critical-writes 10 项均通过且 0 跳过。core 与 proxy 依序构建、`npm run verify:proxy-bundle` 通过，文档测试 4 项通过，`git diff --check` 通过。 |

验证边界为本机 Node 代理、临时 PostgreSQL 和 HTTP mock，未连接真实供应商、生产库或付费服务。

`0045` 在网关模型和资源映射上分别提供 `pricing_profile` 和 `upstream_pricing_profile`，空值按网关模型 ID 和出站模型名分别精确匹配目录 ID。成本按已报告用量和配置估算。无法核算的成本在结算表保留空值，日志的 `metered_cost` 记录可核算小计。粘性按用户、分组、网关模型、协议、操作和策略版本查询最近成功结算。管理员自用沿用归属用户的密钥入口。

待验收范围包括真实供应商账单与现金流水对账、部署环境的断网及备份恢复，以及管理端价格目录差异预览、勾选更新和自用密钥签发交互。本轮以数据库配置和本地模拟上游完成代理联调。

## 2026-12-24 图片协议转换增量复验（C2、R4、A32–A34）

在 `v2/develop` 的 `a3c4209d` 干净检出上安装依赖并应用本轮改动。环境为 Debian 12、Node.js 24.24.0、npm 11.21.3、Git 2.39.5。临时 PostgreSQL 16.16 仅监听回环端口 `43013`，首次迁移执行 44 项、跳过 0 项，测试后已停机。

| 验证项 | 实测结果 |
|---|---|
| 真实代理入口 | `moonlight-image.integration.test.ts` 共 19 项通过（含外层测试）。使用隔离库和本地 HTTP 模拟上游，核对双向文生图、单参考图编辑、原生 Gemini JSON 和 SSE 事件顺序、OpenAI 生成和 JSON、表单编辑的模型、遮罩及返回格式 |
| R4 选路 | 同资源四种开关组合均直达。关闭转换且仅有异协议端点时零出站。关闭同协议优先后按资源优先级选择。两项开启且原生端点依次返回 503 时，Gemini 按 B → C → A、OpenAI 按 A → C → B 尝试 |
| 转换预检 | 排除多轮、模型回复、带状态的片段、多候选、多图、遮罩、透明背景和无法保留的尺寸、输出或流式要求。无兼容路径时核对 400、模拟上游零请求、测试用户周期和钱包支出为零。有可用备选时核对实际出站路径 |
| 工程检查 | 全仓 `typecheck` 含管理端通过。core 711 项、proxy 822 项（含上述图片用例）通过，均为 0 失败、0 跳过。依次构建 core、proxy 后 `verify:proxy-bundle` 通过。文档测试使用 `OCTAFUSE_WEBSITE_ROOT=/tmp/octafuse-website`（`c65a788`），4 项通过 |

跨协议仅支持非流式单图。显式尺寸按 1K 的 1:1、3:2、2:3 映射。OpenAI Images 入口当前只处理 JSON 响应，要求流式或分段出图时在出站前拒绝。模拟验证覆盖协议字段和返回结构，真实成图像素、付费上游、生产环境、断流结算及独立计费联调待验收。

## 2026-12-24 MoonLight 协议转换与 R4 默认值复验

本轮完成来源切片合并、六向文本协议转换、图片双向文生图与参考图编辑、A27/A34 真实入口测试，以及 R4 新建分组默认值修正。主工作树原有的文档、后台与 billing 未提交改动保持原样。

| 项目 | 实测结果 |
|---|---|
| 环境 | Debian 12 容器，Node.js 24.22.3、npm 11.21.3、Git 2.39.5，8 个逻辑核、8.7 GiB 内存；用户态 PostgreSQL 16.16（`127.0.0.1:55432` 临时集群）；官网目录模板克隆到 `/tmp/octafuse-website`（`c65a788`）并设置 `OCTAFUSE_WEBSITE_ROOT` |
| 提交 | 来源切片 `bea02dc2`；合并提交 `1035e5b3`（`v2/develop`）；实现提交 `983ddda0`、`56576a4c`、`4cc56a34`；R4 默认值增量提交 `9287ce6d` |
| R4 默认值 | `0042` 与 `validateMoonlightGatewayGroupInput` 新建默认均为 `allow_protocol_conversion=true`；显式 `false` 的校验与入库保持 `false`；新增 `0044` 仅执行 `SET DEFAULT TRUE`，不回写既有分组 |
| 旧库升级 | 临时库先执行 43 个迁移并模拟旧默认 `false`，写入 `legacy-default-false` 与 `legacy-explicit-false`；执行 `0044` 后列默认变为 `true`，两条既有记录仍为 `false`，新建未指定记录为 `true` |
| 干净 HEAD | 在 `/tmp/moonlight-clean-verify2` 检出 `9287ce6d`，`npm ci` 后在全新库执行 44 个迁移；`typecheck`、core 711 项、proxy 810 项（含 23 项真实代理入口 Postgres 集成测试，0 skipped）、core/proxy 构建、`verify:proxy-bundle`、`test:docs`（4 项）全部通过 |
| 收尾 | 临时验证数据库、隔离 worktree 与 PostgreSQL 实例已停止或移除；生产库与付费上游未触碰 |

已通过范围：六向文本 JSON/SSE/工具、并行工具与下一轮；OpenAI Images 与 Gemini 非流式文生图及单参考图编辑双向；遮罩、多输出、多参考图、透明背景、流式与不支持尺寸在出站前返回 400。

待验收项：真实部署旧库升级演练与备份恢复；管理端分组创建界面默认值与显式关闭的交互；多轮图片编辑状态、Mask、多输出/多参考图、透明背景、流式图片转换；PRD A32–A36 的计费/成本/断流全量联调；生产镜像与真实上游付费请求。

## 2026-12-17 本地基线

本机固定 OctaFuse `v2.23.0`，开发分支 `v2/develop`。初始化覆盖工程、文档与原版运行验证。待开展的首期任务为 New API 只读发现。

| 项目 | 实测结果 |
|---|---|
| 环境 | Debian 12 容器，Node.js 24.24.0、npm 11.21.3、Git 2.39.5。8 个可见逻辑核、8.73 GiB 内存、采样可用约 6 GiB、无交换区。构建和测试串行 |
| 安装与类型 | `npm ci --no-audit --no-fund` 约 22 秒，全仓类型检查含管理端约 29 秒，均通过 |
| 单元测试 | 首轮因缺官网目录模板中断。按官方 CI 补齐 `catalog` 后重跑，2660 项通过，0 失败、0 跳过，约 33 秒 |
| 构建 | 核心约 1 秒，代理及打包检查各不足 1 秒，管理端约 26 秒，均通过 |
| 数据库 | 用户态 PostgreSQL 16.16，首次执行 41 项，第二次新增 0 项、跳过 41 项 |
| 启动与严格冒烟 | 数据库初始化至停机约 10 秒。代理 `/health` 返回 200，管理端 `/` 返回 307，仪表盘 HTML、管理配置、创建与回读两把测试密钥、审计、MCP 测试服务初始化、删除临时用户均通过。预置用户密钥检查跳过，使用新建测试密钥访问 `/v1/models` 通过 |
| 收尾 | 临时库与两个进程停止，`15432`、`18787`、`18789` 监听释放 |

验证边界为本机 Node 代理构建产物和管理端开发运行时。生产镜像、旧库升级、界面交互、真实上游、付费请求、各协议转换、SSE 断流和跨站分配均待专项验收。具体断言见[架构](ARCHITECTURE.md)。

## 安装和验证命令

以下命令从 `/workspace/AI网关开发/moonlight` 执行。当前容器没有 Docker CLI 及默认 socket。已安装依赖时从需要复验的步骤开始。首次准备官网模板时使用独立临时目录，固定本次验证通过的提交。后续按目标版本核对模板。[官方 CI](../.github/workflows/docker-compose-smoke.yml)

```bash
node -v
npm -v
npm ci --no-audit --no-fund
export OCTAFUSE_WEBSITE_ROOT="$(mktemp -d)/website"
git clone --filter=blob:none --sparse https://github.com/OctaFuse/octafuse-website.git "$OCTAFUSE_WEBSITE_ROOT"
git -C "$OCTAFUSE_WEBSITE_ROOT" sparse-checkout set catalog
git -C "$OCTAFUSE_WEBSITE_ROOT" switch --detach c65a788121524d8812c864df58752c44a2451e12
npm run typecheck
npm run test:unit
npm run build -w @octafuse/core
npm run build -w @octafuse/proxy
npm run verify:proxy-bundle
npm run build -w @octafuse/admin
npm run test:docs
git diff --check
git status --short --branch
```

## 隔离 PostgreSQL 与运行入口

本机原服务占用 `8787` 和 `8789`。先确认测试端口空闲，创建全新本地临时集群。以下示例适用当前 Linux x64 普通用户，使用包自带的安装脚本补齐共享库链接。使用交互提示设置一次性数据库口令。

```bash
export ML_PG_DIR="$(mktemp -d)"
npm install --prefix "$ML_PG_DIR" --no-audit --no-fund @embedded-postgres/linux-x64@16.16.0-beta.19
export ML_PG_BIN="$ML_PG_DIR/node_modules/@embedded-postgres/linux-x64/native/bin"
"$ML_PG_BIN/postgres" --version
"$ML_PG_BIN/initdb" -D "$ML_PG_DIR/data" -U moon -A scram-sha-256 -W --locale=C -E UTF8
"$ML_PG_BIN/pg_ctl" -D "$ML_PG_DIR/data" -l "$ML_PG_DIR/server.log" -o "-h 127.0.0.1 -k $ML_PG_DIR -p 15432 -c shared_buffers=32MB" -w start
```

为以下各终端私下提供一致的临时 `DATABASE_URL`、`DATABASE_DRIVER=postgres`、`ADMIN_USERNAME` 和 `ADMIN_PASSWORD`。确认目标为回环地址、端口 `15432`、新集群的 `postgres` 库、角色 `moon`。使用干净的开发环境和临时凭据，检查本地配置覆盖项。运行两次迁移，核对第二次全部跳过。

```bash
npm run db:migrate:pg
npm run db:migrate:pg
```

分别启动两个进程。代理入口默认只指定端口，本次通过临时 Node 预加载脚本将监听限定在回环。以下等效复验命令在临时文件中限定监听地址。管理端的根开发脚本会固定 `8789`，因此直接运行其底层入口。

```bash
# 终端一，在主仓根目录执行
cat > "$ML_PG_DIR/loopback.cjs" <<'JS'
const net = require('node:net');
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (port, ...args) {
  if (port === 18787) return listen.call(this, port, '127.0.0.1', ...args);
  return listen.call(this, port, ...args);
};
JS
PORT=18787 node --require "$ML_PG_DIR/loopback.cjs" packages/proxy/dist/runtime/node.js
```

```bash
# 终端二，从主仓进入管理端
cd packages/admin
HOSTNAME=127.0.0.1 PORT=18789 node --import tsx runtime/node-server.ts
```

```bash
# 终端三，在主仓根目录使用全新开发库的测试身份
export GATEWAY_BASE_URL=http://127.0.0.1:18787
export GATEWAY_MASTER_URL=http://127.0.0.1:18789
curl -fsS "$GATEWAY_BASE_URL/health"
GATEWAY_SMOKE_STRICT=1 npm run test:gateway:postgres-smoke
```

冒烟会写入临时用户、密钥及 MCP 测试记录。完成后在前两个终端分别按 Ctrl+C，并在创建集群的终端执行停止命令。确认监听释放后再进行下一轮验证。

```bash
"$ML_PG_BIN/pg_ctl" -D "$ML_PG_DIR/data" -m fast -w stop
```
