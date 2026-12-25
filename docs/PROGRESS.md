# MoonLight 2.0 本机进度与复验

## 2026-12-25 M1 供应商管理

### M1 最终验收

2026-12-25 在 Solid-Ryzen-Lax 主仓复验。`v2/develop`、`origin/v2/develop` 和远端分支均为 `e1c2fd95`。使用同一工作区、Node.js 24.24.0、npm 11.21.3 和 PostgreSQL 16.16。A01 与 A04 的账号接入部分通过。

1. 按下方隔离环境说明启动回环集群（本轮端口 46220）。分别为联测、升级和管理页面建库。空库连续两次运行 `npm run db:migrate:pg`，执行数与跳过数依次为 46/0、0/46。升级库先按文件名顺序执行至 0045 并登记版本，写入两个地址不同的账号、跨站凭据引用、错误归组、失效引用、映射、下游绑定和结算，再跑同一命令，结果为 1/45。旧地址、有效引用与分组保留，错组和失效引用被清空且对应资源停用。删除被引用站点再以同 ID 重建，旧资源及映射均为 0，组内模型、下游绑定与 0.90 的历史结算保留。
2. 按下方命令准备官网目录 `c65a788`，用临时夹具让管理端目录请求读取其中的 `catalog/providers.json`。启动本轮构建的管理端（18791），经回环测试入口（18792）用临时管理员登录。在 Kettu 浏览器打开供应商（Providers），导入 DeepSeek，核对聊天和 Responses 预填地址。再向 `/api/admin/providers/import` 提交全部 93 个英文目录键、一个重复键和一个未知键。新增 93 条，仅未知键失败。连同页面导入共 94 条，端点、启用状态和占位密钥逐条匹配，重名项为 `DeepSeek (2)`。修改其两个协议后，差异报告列出两项。仅同步 `endpoints.openai`，实测更新一条，本地 Anthropic 地址、名称、备注、停用状态和密钥均保留。
3. 手动添加自定义站点。缺地址时保留输入，补齐模拟上游地址后可省略站点密钥，创建后默认停用。启用站点，在「账号与资源」（Accounts & resources）中为 New API 和 Sub2API 各建一个账号和同名上游组。让新增首个账号后的首次 GET 返回 503，页面保留草稿。点击「重试并核对」（Retry and verify）后重放同一请求再回读，两个账号合计两条创建回执。管理接口写入两把随机测试密钥和一个独立授权资源。浏览器分别在 1366 和 390 像素宽度检查，账号面板内容宽度与可视宽度分别为 846/846、324/324 像素。
4. 按[管理与代理联测](../packages/admin/lib/routes/admin/supplier.integration.test.ts)的方式，用夹具建立一个网关组、一把下游密钥及一个计价模型。三项资源均加入该组，只映射第一把密钥和独立账号，第一把优先。用 `node packages/proxy/dist/runtime/node.js` 启动本轮代理，按下方示例限定回环监听（18794）。HTTP 模拟上游（18793）逐次校验鉴权、路径和模型，返回 1 个输入和 2 个输出 token。每次页面操作回读后，用同一把下游密钥请求 `GET /v1/models` 和 `POST /v1/chat/completions`。

| 页面操作 | 模型列表与聊天结果 | 累计出站次数 |
|---|---|---|
| 窄屏将第一把密钥改名为「工作主线」，凭据留空 | 列出模型，200，命中第一把。两把指纹及第二把名称均保留 | 1 |
| 停用第一把 | 列出模型，200，命中独立账号 | 2 |
| 停用独立授权 | 空列表，404。未映射的备用密钥仍启用 | 2 |
| 恢复独立授权 | 列出模型，200，再次命中独立账号 | 3 |
| 删除独立授权 | 空列表，404 | 3 |
| 重新启用第一把 | 列出模型，200，命中改名后的密钥 | 4 |
| 删除含两把密钥的上游组 | 空列表，404 | 4 |

核对四次成功请求的资源 ID、实际模型、用量与结算，每次计费 1.00，合计 4.00。日志可见改名后的别名及脱敏指纹。三次 404 均无新增出站和扣费。继续从页面删除账号和站点，核对账号、资源和资源凭据均为 0，组内模型关系 1 条，下游绑定和历史结算保留。测试结束已停止集群和服务，释放五个端口并清理临时夹具。

构建 `npm run build -w @octafuse/core` 后，设置 `MOONLIGHT_TEST_DATABASE_URL` 与 `OCTAFUSE_WEBSITE_ROOT`，运行 `npm run test:unit`，通过 2,771 项，零跳过（部署脚本 15、文档 4、数据库 46、关键写入 10、core 712、工具 17、proxy 849、admin 1,118）。联测还覆盖未认证 401、越权读写和明文读取 403、并发冲突、跨组复用、旧供应商凭据、流内错误脱敏和计费。`npm run typecheck`、`npm run build -w @octafuse/proxy`、`npm run verify:proxy-bundle`、`npm run build:docker -w @octafuse/admin` 通过。`npm run lint -w @octafuse/admin` 零错误，路由 1 条、模拟器 2 条、Worker 1 条既有警告。文档更新后 `npm run test:docs` 4 项通过，`git diff --check` 通过。

本轮使用合成升级样本、固定模板及模拟授权和计费。外部供应商实际授权、实扣、部署与恢复尚未验证。旧版 `model_routes` 直接引用仍会阻止删除供应商。M2 负责只读发现，M3 验收页面映射和候选展示，M4 验收空路由编辑。

### 第三次独立复核退回复验

在 `v2/develop`（`e1c2fd95`）使用 Node.js 24.24.0、隔离 PostgreSQL 16.16（46219，空库迁移 46 项）、回环 HTTP 上游与固定目录 `c65a788`。

- [Chat 驱动](../packages/proxy/src/services/egress/openai-driver.test.ts)开启首事件预读。修复前 Key 与 `completion_tokens` 同名时，2 个输出 token 读成 0。`content` 和 `hello` 分别导致正文键和文本被替换。修复后这三种取值以及 `event`、`2` 都通过逐字比对，输入 1、输出 2。多行错误事件中，Key 为 `error` 时事件名、错误类型和正常文本保留，错误消息和用量附带的鉴权值已脱敏。
- [管理与代理联测](../packages/admin/lib/routes/admin/supplier.integration.test.ts)通过 PATCH 依次换用 `completion_tokens`、`content`、`hello`，实测 `/v1/chat/completions` 返回 `hello world`，每次日志和结算记录 2 个输出 token，测试扣费 1.00。响应、日志和结算均通过回显检查。直接 Key、换出令牌的迟到错误及 304 失败用例再次通过。
- [Gemini 图片联测](../packages/proxy/src/routes/v1/moonlight-image.integration.test.ts)用 `IMAGE` 作为调用密钥时，原脱敏逻辑会改写模态字段，实测上游成本变为 0。修复后按 100 个图片输出 token 计费，上游成本 0.30，用户扣费 0.80。

构建 `@octafuse/core` 后设置 `MOONLIGHT_TEST_DATABASE_URL` 和 `OCTAFUSE_WEBSITE_ROOT`，`npm run test:unit` 通过 2,771 项，零跳过（部署脚本 15、文档 4、数据库 46、关键写入 10、core 712、工具 17、proxy 849、admin 1,118）。补齐新增联测的响应正文类型后，`npm run typecheck` 和供应商联测复跑通过。`npm run build -w @octafuse/proxy`、`npm run verify:proxy-bundle`、`npm run build:docker -w @octafuse/admin`、`npm run test:docs` 与 `git diff --check` 通过。`npm run lint -w @octafuse/admin` 零错误，4 条既有警告。浏览器、0045 升级和模板比对沿用前轮记录，外部授权、实际付费及部署恢复待验证。

### 第二次独立复核退回复验

本轮在 `v2/develop`（`e1c2fd95`）使用 Node.js 24.24.0、隔离 PostgreSQL 16.16（46218，空库迁移 46 项）、固定官网目录 `c65a788` 与回环 HTTP 上游。

- [管理与代理联测](../packages/admin/lib/routes/admin/supplier.integration.test.ts)让上游返回 HTTP 200，先输出文本，再跨网络分块回显资源 Key 或临时服务账号换出的令牌。响应头、正文、请求日志、结算快照和控制台均无明文。两次均保留普通文本、错误类型和 2 个输出 token，记录为 `incomplete`，各计费 1.00。按现行告警规则，未完成请求没有触发错误 Webhook。
- [Chat 驱动](../packages/proxy/src/services/egress/openai-driver.test.ts)开启首事件预读，逐字节发送中文、CRLF、原文及 URL 编码令牌，验证转发和 `stream_error` 脱敏。[文本联测](../packages/proxy/src/routes/v1/moonlight-text.integration.test.ts)覆盖 Responses、Anthropic 原生错误事件、JSON 转义与两步转换，核对部分用量和扣费。[Gemini 文本驱动](../packages/proxy/src/services/egress/gemini-driver.test.ts)保留错误状态及已有用量。[图片联测](../packages/proxy/src/routes/v1/moonlight-image.integration.test.ts)验证 Gemini 已输出图片后收到错误帧仍计一张图，成本 0.30、用户扣费 0.80，状态为 `incomplete`。
- 聊天和 OpenAI、Gemini 图片直连及双向转换收到 304 时均返回 502，日志记为失败，结算保留上游 304，用户扣费为零。聊天还核对了 `upstream.server_error` 分类与回环 Webhook 脱敏。

`npm run build -w @octafuse/core` 后设置 `MOONLIGHT_TEST_DATABASE_URL` 和 `OCTAFUSE_WEBSITE_ROOT`，`npm run test:unit` 通过 2,764 项，零跳过（部署脚本 15、文档 4、数据库 46、关键写入 10、core 712、工具 17、proxy 842、admin 1,118）。`npm run typecheck`、`npm run build -w @octafuse/proxy`、`npm run verify:proxy-bundle`、`npm run build:docker -w @octafuse/admin`、`npm run test:docs` 与 `git diff --check` 通过。`npm run lint -w @octafuse/admin` 零错误，4 条既有警告。浏览器、0045 升级与模板比对沿用下方实测。外部授权、实际付费、部署恢复待验证。

### 第一次独立复核退回复验

在同一主仓和基线上，使用 Node.js 24.24.0、隔离 PostgreSQL 16.16（46217，空库迁移 46 项）、管理端 18790 和随机回环端口。固定官网目录仍为 `c65a788`。

- [代理与管理联测](../packages/admin/lib/routes/admin/supplier.integration.test.ts)让上游在 400 中回显调用密钥、在 503 中回显由临时服务账号经本地令牌接口换出的实际令牌。核对了响应正文、状态文本、响应头、请求日志、结算快照、控制台及回环告警。两次均无明文，保留错误分类与失败用量，用户扣费为零。[图片联测](../packages/proxy/src/routes/v1/moonlight-image.integration.test.ts)覆盖 OpenAI、Gemini 直连与双向转换，400 回显已脱敏，正常错误保留协议字段。
- 并发创建同一资源、并发轮换同一把密钥各只写一条回执。省略和显式填写默认值可重放，修改名称、归属、倍率或密钥后沿用原请求 ID 返回 409。回执与审计通过明文检查。
- 两次站点修改使用同一原版本，接口分别返回 200 和 409，获胜版本与回读一致。[页面请求测试](../packages/admin/app/gateway/providers/provider-api.test.ts)覆盖创建及编辑遇旧快照、丢回执、回读失败和并发更新。丢失写入版本时需重新打开核对。
- Kettu 浏览器（1366 × 900）只修改站点协议地址，注入保存前的旧列表快照。弹窗保留新地址并提示待确认，重试只发 GET，版本一致后关闭。编辑回读 503 后用另一数据库会话更新备注，重试只读并提示冲突，核对备注和版本均保留。另建自定义站点并注入首次回读 503，重试后列表与数据库各有一条该站点。

构建 `@octafuse/core` 后设置 `MOONLIGHT_TEST_DATABASE_URL` 和 `OCTAFUSE_WEBSITE_ROOT`，`npm run test:unit` 通过 2,758 项，零跳过（部署脚本 15、文档 4、数据库 46、关键写入 10、core 712、工具 17、proxy 836、admin 1,118）。`npm run typecheck`、`npm run build -w @octafuse/proxy`、`npm run verify:proxy-bundle`、`npm run build:docker -w @octafuse/admin`、`npm run test:docs` 和 `git diff --check` 通过。`npm run lint -w @octafuse/admin` 零错误，路由、模拟器与 Worker 共 4 条既有警告。0045 样本升级和 93 项模板逐条比对沿用下方首轮记录。外部令牌服务、实际付费及部署恢复待独立验证。

### 首轮实现复验

基于 `v2/develop` 的 `e1c2fd95` 在主仓验证。使用 Node.js 24.24.0、npm 11.21.3、隔离 PostgreSQL 16.16（46216）、管理端（18789）和随机回环端口的 HTTP 模拟上游。目录取 `octafuse-website` 的 `c65a788`，通过本地测试夹具返回固定的 `catalog/providers.json`。所有账号和密钥均为临时测试数据。

| 验证项 | 实测结果 |
|---|---|
| 数据升级 | `npm run db:migrate:pg` 空库执行 46 项，重复运行跳过 46 项。另建 0045 样本库升级，执行 1 项、跳过 45 项。两个旧账号各自的地址和跨站点凭据引用保留。删除被引用的供应商后以同 ID 重建，旧资源未重绑，组内模型、下游密钥绑定与 0.90 历史结算保留。 |
| A01 模板 | 管理接口按英文名核对 93 个模板。一次提交全部模板、一个重复项和一个未知项，创建 93 条，仅未知项失败。逐条比对端点、启用状态和占位密钥。再次导入 DeepSeek 自动区分重名。修改两个协议后仅同步 OpenAI，保留本地 Anthropic 端点、名称、备注、停用状态和密钥。 |
| A01 页面 | Kettu 浏览器在 390 像素宽度导入 DeepSeek，核对聊天与 Responses 预填地址。手动创建自定义站点，缺地址时保留输入，补齐端点后可省略默认密钥，列表显示已停用。分别添加 New API、Sub2API 账号及同名组，重名冲突保留草稿。通过管理接口填入两把测试密钥及独立授权账号，在页面改名其中一把，核对两者指纹与另一把名称，停用再启用独立授权。 |
| 回读失败 | 在 1366 像素宽度，夹具让新增账号后的首次读取返回 503。页面保留草稿，点击「重试并核对」后查到一个账号、一条创建回执，确认删除后回读为空。两种宽度的账号面板均无横向溢出。 |
| A04 接入 | [管理与代理联测](../packages/admin/lib/routes/admin/supplier.integration.test.ts)覆盖 401、403、越账号归组、占位密钥、并发重试、版本冲突、轮换与旧凭据引用。两把密钥仅映射一把，同一资源跨两组复用。请求 `/v1/models` 和 `/v1/chat/completions`，核对出站路径、凭据、实际模型、日志与结算。成功请求测试计费 1.00。逐级停用时列表为空、聊天 404、零出站和零扣费。删除首把密钥后独立账号可接替，移除账号后给另一把密钥补映射可恢复。删除上游后两组模型关系与下游绑定保留。 |

构建 `npm run build -w @octafuse/core` 后设置 `MOONLIGHT_TEST_DATABASE_URL` 和 `OCTAFUSE_WEBSITE_ROOT`。`npm run test:unit` 通过 2,751 项，零跳过（部署脚本 15、文档 4、数据库 46、关键写入 10、core 712、工具 17、proxy 835、admin 1,112）。`npm run typecheck`、`npm run build -w @octafuse/proxy`、`npm run verify:proxy-bundle`、`npm run build:docker -w @octafuse/admin` 通过。`npm run lint -w @octafuse/admin` 零错误，路由、模拟器和 Worker 有 4 条既有警告。`npm run test:docs` 与 `git diff --check` 通过。

验证范围限于固定目录、隔离库与模拟上游。新资源使用站点端点，旧引用沿用对应供应商端点。旧版 `model_routes` 仍会阻止直接删除被引用的供应商。发现同步留待 M2，联测由夹具写入模型映射和网关组资源关系，候选展示、路由编辑与空路由补配分别随 M3、M4 验收。外部供应商授权、实际扣款、部署恢复待独立验证。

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
