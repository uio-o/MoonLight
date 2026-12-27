# MoonLight 2.0 本机进度与复验

## M2 双上游发现与分组弹窗

2026-12-25 在 Solid-Ryzen-Lax 主仓 `v2/develop` 的 `0929cb6c` 工作区，使用 Node.js 24.24.0、隔离回环 PostgreSQL 16.16（46222）和两个本地 HTTP 模拟上游。`npm run db:migrate:pg` 首次执行 47 项，重复执行跳过 47 项。0046 样本升级见下方 New API 记录。

### 第五步独立续验

在 Solid-Ryzen-Lax 主仓 `v2/develop` 的 `0929cb6c` 工作区核对了原有的 19 个修改和 13 个未跟踪文件。使用 Node.js 24.24.0、回环 PostgreSQL 16.16（38757）、固定官网目录 `c65a788`。空库执行 47 项迁移，复跑全部跳过；从合成的 `0046` 样本升级执行 1 项、跳过 46 项。比对确认旧账号地址、账号及资源状态、资源别名、成本倍率和调用凭据指纹一致，三张新增发现表均为空。

- **A02 接口通过。** 本轮全量测试重新运行了下方两项发现联测与 M1 供应商联测，均未跳过。两种上游各以两个账号、每账号 101 把 Key 复跑重复同步、并发、同名组隔离、余额单位、倍率来源、绑定和去重。Sub2API 再次验证两条生效路由只计一个上游组，并验证图片编辑缺输入价不出站、补价且开启转换后出站和计费。
- **A03 接口通过。** 复跑两种上游的缺页、超时、失权、快照保留、恢复、确认移除和取消忽略。Sub2API 复验渠道关闭、明确空模型分区、仍可见组缺分区和末组消失，核对成功时间、移除标记、引用和人工配置。管理路由联测复跑权限、凭据脱敏、并发重放和超时租约。
- **实际管理入口通过。** 另用隔离库通过 Node 管理端（36707）的 `/api/auth/login` 和 `/api/admin/*` 重跑两个站点、每站两个账号。无会话查询返回 401；通过会话写入时同源检查生效。每账号首次同步和重复同步后仍为 101 把 Key；缺页、失权、超时均返回 422，快照 ID、摘要及成功时间不变，重试恢复。响应未回显管理令牌或上游夹具密钥。
- **Kettu 浏览器通过。** 经回环入口（44481），两站显示未启用（Unused）4 和 24。桌面 1280 像素宽时 Sub2API 两页分别显示 20 和 4 项；弹窗可视宽度与内容宽度均为 1024 像素，390 像素宽时均为 366 像素。手机端搜 `Team 09`、筛选 Beta、忽略后切换全部（All）和已忽略（Ignored），再取消忽略，计数 24 → 23 → 24。桌面 New API Alpha 和手机 Sub2API Beta 同步区无横向溢出（836/836、322/322）；分别模拟失权，页面保留原成功时间及 2 USD、25 USD 的余额并显示异常范围，恢复后更新时间，Sub2API Beta 回读 26 USD。
- **页面移除和恢复通过。** 桌面同步 New API Alpha 的完整缩减结果后，未启用数 4 → 3，按上游已移除（Removed upstream）筛出 `Auto`；恢复后回到 4。手机端为 Sub2API Alpha 的一个上游组预置同一密钥、模型映射及两条启用的网关路由，显示使用中（In use），未启用数 24 → 23。同步完整空清单后，计数为 12，已移除项自动显示两条路由及模型；恢复后该组重新使用中，计数回到 23。
- `npm run test:unit` 通过 2,773 项，零失败、零跳过（部署脚本 15、文档 4、数据库 46、关键写入 10、core 712、工具 17、proxy 849、admin 1,120）。全仓类型检查、core 和 proxy 构建、代理打包校验和管理端 `build:docker` 通过。管理端 lint 首次并行执行以 137 退出，单独复跑零错误、4 条既有警告。

以下为前轮记录及适配约定；真实站点授权、其他版本、付费服务、生产升级和恢复不在本轮模拟验证范围内。

### 适配范围

- [New API v1.0.0-rc.53](https://github.com/QuantumNous/new-api/tree/v1.0.0-rc.53) 使用个人管理访问令牌，所需权限和额度换算见[首轮复验](#m2-new-api-只读发现)。
- [Sub2API v0.2.32](https://github.com/Wei-Shaw/sub2api/tree/v0.2.32/backend/internal) 使用现有账号 JWT。按用户路由和响应结构，只发出 `/api/v1` 下的 GET 请求。`/user/profile` 的可用余额和冻结额按该版前端约定显示 USD。`/groups/available` 按数字 ID 区分可用组，`/groups/rates` 有个人倍率时采用该值，包括零。高峰、图片和视频倍率单列。`/settings/public` 提供版本及渠道开关，`/channels/available` 按同一平台列出的组与账号可用组取交集，按组、平台和模型名去重。`/keys` 每页 100 项，保留显式空绑定，丢弃上游返回的密钥正文和个人资料。
- 两版通过两次读取核对清单，受上游接口缺少跨请求快照游标的限制。首次关闭渠道时模型显示暂不支持，开启但缺覆盖时显示未知。Sub2API 按账号可见组生成渠道目录。仍可见的组须取得原有的组和平台分区，明确返回 `supported_models: []` 才能确认该分区清空。渠道从开启变为关闭时保留成功快照。渠道开启且两轮完整结果均确认组已消失时，可同时移除该组的模型，即使独占平台随之消失或末组移除后目录为空。详见[官方渠道处理逻辑](https://github.com/Wei-Shaw/sub2api/blob/v0.2.32/backend/internal/handler/available_channel_handler.go)。New API 的逐组模型空数组沿用保守处理。管理令牌首次成功才写入独立授权列，数据库和备份按凭据保护。管理员手动确认本地调用资源的关联，发现过程只更新本地发现记录、同步状态与审计。

### A02 和 A03 复验

构建 `@octafuse/core` 后设置 `MOONLIGHT_TEST_DATABASE_URL`，在 `packages/admin` 运行 `node --import tsx --test lib/routes/admin/{discovery,sub2api,supplier}.integration.test.ts`，3 项通过。

- [New API 联测](../packages/admin/lib/routes/admin/discovery.integration.test.ts)和 [Sub2API 联测](../packages/admin/lib/routes/admin/sub2api.integration.test.ts)各用两账号、同名组，每账号 101 把密钥。Sub2API 每账号 12 组、26 条分组模型，可用余额 12.5 和 25 USD，冻结额 2 USD，个人倍率 0 和 1，默认 1.5，高峰 2，图片 3。重复同步、并发重放、跨账号隔离、分页、授权和脱敏断言通过。
- 逐步关联本地密钥、写入测试映射、将第二把密钥加入两个启用的网关组。组状态依次为缺可用 Key、待映射、未加入路由、使用中，未启用数从 24 到 23。余额归零时仍为使用中。引用明细要求 `routes.read`。主动停用、忽略、未知和上游移除的组排除在计数外。
- 本轮使用独立 PostgreSQL 16.16（46224），迁移执行 47 项，复跑跳过 47 项。对照代理模型清单、分组弹窗接口和实际代理请求。Gemini `models.generate` 仅有文本价时无可用图片入口。按上游成本和图片令牌计费的 OpenAI `images.edits` 缺图片输入价时，原生和转换入口均不可用，组状态为未加入路由，未启用数 24。Gemini 请求缺参考图和带参考图均返回 400，后者记录 `unknown_upstream_price`，本地推理端收到 0 次请求。
- 补齐输入价后，两条路由开启转换的数量依次为 0、1、2。绑定第一条路由的 Gemini 请求依次返回 400、200、200。独立回环推理端收到两次 `POST /v1/images/edits`，均为 `multipart/form-data`。核对转换后的图片响应，测试日志每次记录 1 张输入图、1 张输出图和 0.015 扣费。两条路由始终有原生编辑入口，同一上游组只计一次，未启用数保持 23。
- 从成功快照注入缺页、超时、失权、重复、绑定漂移、字段缺失和写库失败。Sub2API 另测渠道关闭同时清空组、两轮组权限漂移、可见组缺目录及复合组缺单个平台。失败响应标明范围，原快照、时间和摘要一致。11 个普通组明确返回空模型数组时移除 22 条模型，复合组保留 4 条。下一轮普通组分区缺失时保留已知空结果。重试恢复后移除数归零。
- 移除复合组及其独占的 Anthropic 分区，并从其余组移除旧模型，共移除 1 组、15 条分组模型、2 把密钥。另从仅余该组的快照验证末组移除。渠道关闭返回 422 并保留快照，渠道开启且两轮组、目录与密钥均为空时成功，累计标记移除 12 组、26 条模型、101 把密钥，保留 3 条引用。恢复时原组 ID、忽略、别名、停用、成本倍率、凭据版本、绑定和路由配置一致。取消忽略后恢复使用中。New API 的移除和租约超时见下方。
- Kettu 浏览器通过回环入口 18798 登录本地管理端 18797。两个模拟站点分别显示未启用（Unused）4 和 24。弹窗默认未启用，分页为 20 和 4 条。搜索 `Team 09` 后筛选 Beta，忽略后从全部（All）筛选已忽略（Ignored），取消忽略（Stop ignoring）后计数从 23 恢复到 24。新发现（New）按浏览器本地存储中的发现项 ID 首次展示一次。跳转到 Beta 同步账号，成功时间更新，余额 25 USD。1366 和 390 宽度下弹窗可视宽度与内容宽度分别为 1024/1024 和 366/366，手机账号同步区为 322/322。另用一组已生效的模拟数据验证完整移除，手机筛选上游已移除时自动展开两个网关组和模型引用。
- 复核时从回环入口 18800 访问管理端 18799。在「未加入路由」（Not routed）中点击「网关分组与模型」（Gateway groups and models），确认读取 `/api/admin/moonlight/groups`，展开 Alpha 的资源映射 `text-1 → Review Model` 及已启用的 Review Pool，显示未加入分组。1366 和 390 宽度下弹窗可视宽度与内容宽度分别为 1024/1024 和 366/366。手机端「待映射」（Needs mapping）提示编辑尚未开放，点击「账号与资源」（Accounts & resources）选中 Beta，焦点落在 Resource Beta，资源可视宽度与内容宽度为 322/322。

设置 `OCTAFUSE_WEBSITE_ROOT` 指向 `c65a788`，`npm run test:unit` 通过 2,773 项，零跳过。全仓 `npm run typecheck`、core 和 proxy 构建、`npm run verify:proxy-bundle`、管理端 `build:docker` 通过。管理端 lint 零错误，4 条既有警告。M1 手工资源、独立授权转发和结算通过联测。93 个模板的逐项导入复验沿用 [M1 记录](#m1-最终验收)。限流和熔断提示取最近 15 分钟的结算事件，浏览器尚未单独注入这两类事件。真实站点授权、其他版本、付费服务、生产升级和恢复尚未验证。

## M2 New API 只读发现

2026-12-25 在 Solid-Ryzen-Lax 主仓 `v2/develop` 的 `0929cb6c` 上使用 Node.js 24.24.0 和回环 PostgreSQL 16.16（46221）。[0047](../packages/core/migrations-postgres/0047_moonlight_discovery.sql) 追加管理地址、账号授权和发现项三张表。空库及重复迁移分别执行 47、0 项。合成 0046 样本升级执行 1 项，跳过 46 项，旧地址、别名、停用状态、成本倍率和调用凭据回读一致。

- 对照 [New API v1.0.0-rc.53](https://github.com/QuantumNous/new-api/tree/v1.0.0-rc.53) 的路由、用户、分组、令牌控制器和分页结构。使用含 `profile:read` 和 `api_key:read` 的管理访问令牌。仅读取 `/api/user/self`、`/api/status`、`/api/user/self/groups`、按组的 `/api/user/models` 和 `/api/token/`。上游只提供最终组倍率，按组键识别，改键按移除与新增复核。没有跨接口快照游标，切换前复读清单，已有模型的组突然返回空数组时保留旧快照。每次请求 4 秒，瞬时失败重试一次，整轮网络时限 45 秒，最多 256 组、100 页密钥。管理地址要求 HTTPS，允许回环 HTTP 测试。首次成功固定站点管理地址和账号主体，凭据轮换须通过同一主体校验。
- 设置 `MOONLIGHT_TEST_DATABASE_URL` 指向已迁移的隔离库，构建 core 后在 `packages/admin` 运行 `node --import tsx --test lib/routes/admin/discovery.integration.test.ts lib/routes/admin/supplier.integration.test.ts`。[管理端联测](../packages/admin/lib/routes/admin/discovery.integration.test.ts)与 [HTTP 夹具](../packages/admin/lib/routes/admin/new-api-fixture.ts)覆盖两账号同名组，每账号 101 把密钥、3 条分组模型记录，余额分别为 2 USD 和 28 CNY，换算后还核对 6 pt 与 1000000 TOKENS。检查零倍率、自动倍率、默认绑定、权限、重放、并发和跨账号隔离。M1 的手动资源与独立授权转发、结算联测通过。
- 从完整结果注入缺页、重复、总数漂移、超时、失权、缺字段、身份变化和写库失败。回读最近成功时间、摘要和分组一致。超时租约恢复后迟到的提交返回 409。完整结果移除 1 组、2 条分组模型和 1 把密钥，核对受影响的资源、模型与网关分组。重新发现后复用原记录，别名、调用凭据、成本和主动停用设置保留。
- 本地构建的管理端（18795）通过临时回环入口（18796）登录。Kettu 浏览器在供应商（Providers）的账号与资源（Accounts & resources）中点击同步账号（Sync account），成功时间更新，余额为 2 USD。桌面宽 1366 和手机宽 390 时，同步区可视宽度和内容宽度分别为 836/836、322/322。桌面忽略，手机取消忽略，密钥从第 1 页翻到第 2 页，共 6 页。

设置隔离库与官网目录 `c65a788` 后，`npm run test:unit` 通过 2,772 项，零跳过（部署脚本 15、文档 4、数据库 46、关键写入 10、core 712、工具 17、proxy 849、admin 1,119）。全仓 `npm run typecheck`、core 和 proxy 构建、`npm run verify:proxy-bundle`、管理端 `build:docker` 通过。管理端 lint 零错误，路由、模拟器和 Worker 共 4 条既有警告。测试后已停止本轮管理端、临时入口、模拟上游与数据库。

首轮使用模拟授权与合成数据。Sub2API、未启用计数与弹窗见[双上游复验](#m2-双上游发现与分组弹窗)。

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
