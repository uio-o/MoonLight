# MoonLight 2.0 本机进度与复验

## 当前阶段

用户确认的最终首期 PRD 中 M1–M7 已完成，LAX 隔离部署验收已完成。仓库 [PRD 1.2](PRD-PHASE1.md) 保留 A01–A36 扩展验收细节，不能把之后的模块替换或独立建库当作首期验收条件。当前待用户人工试验，之后依次开展真实上游验证、生产可靠性、性能专项、选择性吸收 OctaFuse 更新，最后才评估独立建库。详细复验记录见 [M7 候选终验](#m7-候选终验2026-12-28)。

## 供应商候选提交复核（2027-01-01）

PR #20 合并提交 `65bc548381063b2b8df3c95f913b31a2e4c38502` 已包含下文 P04 脚本和 E01 记录。本次供应商代码截至 `648c377f06aa872aa97a3ed7b495bf4e55564ab1`，包含 `bd6bcaee` 的引用详情与错误提示，以及显式端点引用和主密钥继承的区分。

据桌面会话的验收记录，Kettu 中文浏览器已在合成环境点击验证多端点、双密钥、逐密钥三协议模型发现与映射、New API 两种授权、Sub2API 刷新授权和旧配置。返修后复核了旧路由与资源引用、删除保护、旧版按组模型不可用提示和新 PAT 恢复。下文各轮待验项记录当轮状态。真实商业上游及付费调用未覆盖。

本轮补齐供应商保存回调对通用翻译函数的依赖，并核对接口文档。Node.js 24.24.0、隔离回环 PostgreSQL 16.16 空库执行 55 项迁移。管理包定向测试 80 项通过，其中供应商、发现和四语错误组件 15 项另行复跑通过，均无跳过。Admin 类型检查、45 个改动文件的 ESLint 和 standalone 构建通过。另用独立空库执行两份 Playwright 脚本。首次模型脚本运行时 Chromium 进程异常退出，配置本机字体、`--disable-dev-shm-usage --disable-gpu` 后完整复跑通过。中文 1280、390 像素覆盖双密钥、三协议、失败重试与旧资源回读，账号脚本覆盖中英日韩及两种上游的合成授权。

复跑按下文管理包定向测试和「供应商账号授权整改」的构建步骤执行。整批更新需先应用 PostgreSQL 迁移 `0055`。回退前另存更新后的数据库，核对新增无分组调用密钥与旧应用的兼容性。旧约束要求这类密钥绑定分组，存在未分组数据时不能直接恢复旧约束。

## 供应商引用与 New API 重新授权（2027-01-01）

在候选 `kettu/moonlight-provider-config` 的 `8f78c6c58ff2` 上接续。供应商「资源与路由」（Resources & routes）按账号归属和实际端点查询，分组按 ID 去重。整组动态继承、逐模型配置和暂时停用的目标均保留引用，旧版 `model_routes` 单列。查看组名、模型与目标状态需要 `routes.read`。供应商有显式端点引用、旧路由或钱包历史时禁用删除。普通自有资源随站点删除，确认框说明对组内资源的影响。

New API 首次旧版授权、同身份新版授权后，连续两次切回不支持按组读取模型的旧版本，验证返回 200、同步返回 422。仅丢失既有分区且适配器明确标记不支持时提示恢复路径。核对成功快照、最近成功时间、沿用已保存授权同步和新版重新授权恢复。空列表、模型响应错误及倍率缺失继续沿用原错误分类。

Node.js 24.24.0、回环 PostgreSQL 16 临时空库、55 项迁移、本机合成上游。在管理包执行 `node --import tsx --test --test-concurrency=1 lib/routes/admin/{account-access,discovery,sub2api,supplier,supplier-models}.integration.test.ts lib/services/admin/providers-service.test.ts app/gateway/providers/provider-api.test.ts app/gateway/providers/components/{new-api-authorization,supplier-mutation-error}.test.ts`，80 项通过，零跳过。弹窗错误回显调整后复跑供应商接口和四语错误组件测试 29 项通过，临时 DOM 夹具验证 5 个删除与重试场景。补充端点与凭据继承计数后，复跑供应商、发现和四语错误测试 15 项通过，零跳过。四语各 5,200 个键。管理端类型检查、定向 ESLint 和临时副本 standalone 构建通过。新回环实例的供应商列表、Key 页和抽查的脚本与样式均返回 200。原验收库只读核对旧账号与旧资源指向一个分组，一条显式端点引用，其中一条继承供应商主 Key，零条旧路由。资源设置独立 Key 后仍引用原端点，只有继承计数归零。桌面浏览器交由主会话复验。回退可撤销本节对应提交并重建 Admin。

## 供应商端点与 Key 独立复核返修（2027-01-01）

在候选分支 `kettu/moonlight-provider-config` 的 `60810c5133fa` 上接续。列表与详情使用同一调用 Key 判定。账号和资源须启用，凭据须非空白且非导入占位值。供应商是否启用独立显示，旧默认凭据继续参与原有状态判定。

Key 行仅有一个支持的目录时可直接读取，自定义账号使用已保存调用端点。有多个目录时先定位该 Key 的映射面板，再选协议。New API 和 Sub2API 仍可使用 OpenAI 兼容端点读取模型与限额。四语翻译键已对齐。

模型和限额 HTTP 读取期间不占用数据库事务或咨询锁。发布在短事务内核对凭据、来源、状态和提交的版本。进程内相同请求共享在途结果，跨进程发布仍按请求 ID 校验回执。慢上游期间修改凭据或已提交版本的端点会返回 409，保留原状态。无新增迁移。回退可撤销本节对应的本地提交并重建 Admin。

Node.js 24.24.0 与专用回环 PostgreSQL 16 空库应用 55 项迁移。管理包运行 `node --import tsx --test lib/routes/admin/{account-access,discovery,sub2api,supplier,supplier-models}.integration.test.ts app/gateway/providers/components/{new-api-authorization,supplier-mutation-error}.test.ts`，41 项通过，零跳过。暂停上游响应时查询 `pg_stat_activity`，确认未残留探测事务。检查更换 Key、端点版本冲突、重复回执、空白凭据和列表详情一致性。管理端类型、standalone 构建、定向 ESLint、四语各 5,189 个键、文档 4 项和 `git diff --check` 均通过。文档使用本地官网目录 `07a52b5`。

按下文 standalone 准备顺序执行 `verify-supplier-models.mjs` 和 `verify-account-access.mjs`。Playwright Chromium 中文 1280/390 实测两把无组 Key、Key 行多协议入口、仅 Anthropic 或 Gemini 时直读并回显、三协议模型与映射、旧凭据和引用刷新回读。账号授权脚本四语复跑通过。Kettu 浏览器在 Bot 会话不可用，待桌面独立复验。模板导入界面沿用此前进度。脱敏日志在候选 `node_modules/.cache/provider-repro/round2-*.log`。

## 供应商模型发现与映射（2027-01-01）

候选分支 `kettu/moonlight-provider-config`，接续 `3c2dbecf`，基线为 PR #20 的 `65bc54838106`。通过主仓 `git worktree list --porcelain` 中的分支记录定位同一候选。回退可撤销本节对应的本地提交并重新构建 Admin。本节沿用迁移 0055，保留旧资源、授权、映射和路由引用。

在供应商编辑的「模型映射」（Model mappings）选择一把已保存且启用的调用 Key，再选择模型列表端点并点击「获取上游模型」（Fetch upstream models）。每次只读取所选协议和资源，使用对应已保存调用端点。旧资源仍走 `credential_ref` 及原凭据回退。模型候选显示协议和具体列表来源。同名候选分别显示，确认后才保存到选中资源。已有上游分组只提供候选，映射可直接填写「上游模型名称」（Upstream model name）。

- OpenAI 兼容端点用 `{base}/models` 和 Bearer。Anthropic 用 `{base}/v1/models`、`x-api-key`、`anthropic-version` 和 `after_id` 分页。Gemini Developer API 用 `…/v1beta/models` 形式的集合地址、端点配置的 query key 或 Bearer 和 `pageToken` 分页。参考 [OpenAI Models](https://developers.openai.com/api/reference/resources/models/methods/list)、[Anthropic Models](https://platform.claude.com/docs/en/api/models/list) 和 [Gemini Models](https://ai.google.dev/api/models)。
- 仅单项操作覆盖、Gemini Vertex 发布商目录与服务账号 JSON、DashScope、MiniMax、火山方舟以及 ElevenLabs 的模型或音色目录均暂不自动读取。兼容站返回分页扩展或未实现模型接口时，在映射表单手动录入已核实的名称并选择现有支持的协议。清单不证明各调用操作可用。
- 同来源分页去重，瞬时网络故障重试一次。未读完、失权或超时保留上次成功目录和时间。完整成功后显示新增、移除或无变化。更换 Key、端点配置或资源账号来源后重新读取。在途变更用版本和来源检查保护，发现写入与映射写入独立。
- Node.js 24.24.0、隔离 PostgreSQL 16 应用 55 项迁移。定向账号授权、供应商、模型发现与端点用例 170 项通过。Admin 全量首轮 4 项分组路由失败，随后原隔离库与新空库全量均为 1,178 通过、零失败、零跳过。管理端类型检查、standalone 构建、定向 ESLint、两份浏览器脚本语法和差异检查通过。使用只读官网目录 `07a52b555dab` 后文档测试 4 项通过。
- 复跑沿用下节的 Node、回环库及 standalone 准备步骤。设置 `MOONLIGHT_TEST_DATABASE_URL`、`NODE_PATH` 和 `CHROMIUM_PATH` 后执行 `node --import tsx packages/admin/scripts/verify-supplier-models.mjs`，再执行 `node --import tsx packages/admin/scripts/verify-account-access.mjs`。两个脚本顺序运行，均使用端口 18486 和回环上游。Kettu 浏览器在本 Bot 会话不可用。用 Playwright Chromium 在中文 1280/390 验证空账号首次添加 Key、同站三协议、两 Key 权限和同名来源、失败保留与重试、差异、候选和手动映射实际保存、刷新、旧默认 Key 和旧资源、映射 ID 及路由引用。账号授权脚本英日 1366、韩中 390、中文附加 320/1280 均通过。真实上游、目录模板界面的导入与桌面 Kettu 独立验收待后续复核。脱敏日志在候选 `node_modules/.cache/provider-repro/models-*.log`。

## 供应商按调用 Key 获取模型与映射（2027-01-01）

接续候选分支 `kettu/moonlight-provider-config` 的 `3c2dbecf`，基线为 PR #20 合并 `65bc54838106`。模型映射（Model mapping）选择资源和已保存模型列表端点后，点击获取上游模型（Fetch upstream models）。OpenAI 读取调用基址下的 `/models`，使用 Bearer。Anthropic 读取 `/v1/models`，使用 `x-api-key` 和版本头。Gemini Developer API 读取保存的 `/v1beta/models` 等模型列表地址，沿用端点的查询 Key 或 Bearer 配置。旧资源仍通过 `credential_ref` 找端点。参考 [OpenAI](https://developers.openai.com/api/reference/resources/models/methods/list)、[Anthropic](https://platform.claude.com/docs/en/api/models/list)、[Gemini](https://ai.google.dev/api/models)。

Anthropic 按 `after_id` 翻页，Gemini 按 `pageToken` 翻页。单次读取按协议去重，检测重复游标和不完整页，瞬时错误重试一次。失败保留该 Key 和端点来源上次成功清单及时间，成功后显示新增和移除。OpenAI 兼容接口私有分页扩展、仅逐操作覆盖、Vertex publisher 路径、Gemini 服务账号 JSON、DashScope、MiniMax、Volcengine、ElevenLabs 可在界面看到自动发现限制。兼容上游返回接口不可用时，映射表可直接手填模型名称并确认。分组资料和 Key 实测目录的来源各自可见。同名候选仍需确认。模型发现仅更新本地快照和审计，已有映射、分组与路由引用按原 ID 保存。

复跑使用 Node.js 24.24.0，空的回环 PostgreSQL 16 应用 55 项迁移。按下文「供应商账号授权整改」的 standalone 启动准备和 Chromium 环境执行 `node --import tsx packages/admin/scripts/verify-supplier-models.mjs`，再执行 `node --import tsx packages/admin/scripts/verify-account-access.mjs`。两脚本均使用 18486，依次运行。中文 1280 与 390 验证两把无分组 Key、一站三协议、同名模型三来源、权限拒绝后保留快照、重试、差异、手填与确认、刷新后旧凭据、资源 ID、映射 ID 和路由引用。账号脚本回归英日中韩、New API 验证同步和 Sub2API 登录、二次验证与轮换。Kettu 内置浏览器在 Bot 会话不可用，桌面独立验收仍待执行。上游均使用合成回环夹具。

定向测试 170 项通过。Admin 全量首轮有 4 项分组路由失败，串行复跑与另一空库复跑均为 1178 项通过，零跳过。管理端类型、standalone 构建、定向 ESLint 和差异检查通过。文档测试使用只读官网目录 `07a52b555dab`，4 项通过。脱敏日志保留在 `node_modules/.cache/provider-repro/`。本轮无新增迁移，回退可在同一候选撤销本环节提交并重建 Admin。

## 供应商多端点与唯一 Key 入口（2027-01-01）

候选分支 `kettu/moonlight-provider-config`，接续账号授权提交。基本信息不再读取或提交旧站点默认密钥，保存端点时省略未改密钥字段。端点配置改为多协议勾选并逐协议展开，支持 OpenAI Chat/Responses、Anthropic Messages、Gemini 原生以及自定义基址和单项覆盖。编辑时显示已保存调用端点与管理地址分离的来源提示。

调用密钥集中在供应商 Key 管理页，支持多把调用 Key、命名、轮换与旧站点默认 Key 的兼容回退。首次仅调用 Key 可自动创建本地账号，Key 可暂不分组。同步发现后只在明确绑定时创建或带出上游分组及倍率。新增 PostgreSQL 迁移 `0055_moonlight_optional_key_group.sql`，保留旧资源、映射和路由引用。

验证使用 Node.js 24.24.0、隔离 PostgreSQL 16。组件、端点和管理路由定向用例 167 项通过，带数据库的账号授权、发现、Sub2API、供应商与迁移用例 27 项通过，类型检查和 Admin standalone 构建通过。Playwright 脚本的旧账号选择器已按新 Key 入口调整，但独立脚本仍未完成页面通过，定位到空账号 Key 管理状态下等待条件与实际入口不一致。Kettu browser 在 Bot 会话不可用。`npm run test:docs` 的两个文档测试通过，图片模型目录测试因缺少上一级 `octafuse-website` 模板未通过。

## 供应商账号授权整改（2027-01-01）

本地候选沿用 PR #20 合并基线 `65bc54838106`。按 `git worktree list --porcelain` 中 `refs/heads/kettu/moonlight-provider-config` 定位工作树。

- 基线中文面板的验证按钮同时检查忙碌、同步中、令牌格式、用户 ID 和管理地址。旧式系统令牌被固定 PAT 正则挡住，无效 ID 在高级设置折叠后继续阻塞。改为直接显示地址、令牌和 ID，并逐项解释缺项。管理地址取账号覆盖、已固定站点地址或可唯一推导的供应商端点，改址清空待提交授权信息。仅调用 Key 可继续独立使用。
- 按 [New API 管理鉴权](https://docs.newapi.pro/zh/docs/api/management/auth/)、[v0.11.8 生成与模型查询](https://github.com/QuantumNous/new-api/blob/v0.11.8/controller/user.go) 和 [rc.53 PAT 契约](https://github.com/QuantumNous/new-api/blob/v1.0.0-rc.53/docs/authentication.md) 验证。新版 PAT 默认省略 ID，旧式系统令牌要求个人资料中的 ID。先读取 `/api/user/self` 核实本人，再确认同步。旧版 0.x 按 v0.11.8 兼容，分组倍率和 Key 绑定可以读取，按组模型标为暂不支持。该版本模型查询返回账号合集，逐 Key 模型仍从调用端点获取。
- 根据 [Sub2API 登录](https://github.com/Wei-Shaw/sub2api/blob/main/frontend/src/api/auth.ts)、[刷新](https://github.com/Wei-Shaw/sub2api/blob/main/frontend/src/api/tokenRefresh.ts) 和 [服务端处理](https://github.com/Wei-Shaw/sub2api/blob/main/backend/internal/handler/auth_handler.go) 接入邮箱登录、二次验证和独立刷新令牌。二次验证的加密挑战仅在页面内存使用，绑定操作者、账号版本和管理地址，5 分钟后失效，上游可提前失效。密码和验证码只随当次请求发送。遇到人机校验由本人到上游完成。轮换使用既有租约和加密暂存，校验资料、主体和完整清单后发布。失败时保留原授权和最近一次完整快照。
- 复跑使用 Node.js 24.24.0、专用回环 PostgreSQL 16。配置 `DATABASE_URL`、`MOONLIGHT_TEST_DATABASE_URL` 后执行 `npm run db:migrate:pg`、`npm run build -w @octafuse/core`、`npm run build:docker -w @octafuse/admin`。复制管理包的 `.next/static` 和 `public` 到 standalone 管理包相同位置。设置 `NODE_PATH`、`CHROMIUM_PATH` 后，在仓库根执行 `node --import tsx packages/admin/scripts/verify-account-access.mjs`。联测在管理包执行 `node --import tsx --test lib/routes/admin/{account-access,discovery,sub2api,supplier}.integration.test.ts app/gateway/providers/components/{new-api-authorization,supplier-mutation-error}.test.ts`。
- 回环合成服务、54 项迁移，组件和管理路由联测 37 项通过。Playwright Chromium 以独立管理员打开供应商面板，中文 320、390、1280 像素及英日韩复验。覆盖手输、剪贴板粘贴、权限拒绝补 ID 重试、确认同步、刷新回读、管理地址覆盖和账号切换清空。Sub2API 验证人机校验提示、二次验证、轮换后清单超时和免凭据重试。Kettu 浏览器在本次 Bot 会话返回不可用，桌面独立验收待补。上游按公开接口模拟，未连接商业站点。

- 管理端类型检查、standalone 构建、改动涉及的 TS、TSX 和浏览器脚本 ESLint、`git diff --check` 通过。`npm run test:docs` 的链接和待发布说明通过，图片目录用例缺少独立 `octafuse-website` 模板。

## M8.7 P04 分组候选操作返修与 E01 验收（2027-01-01）

P04 候选从 `kettu/moonlight-m8-7-p04` 转入 `kettu/moonlight-m8-7-e01` 工作树完成返修与验收。共同基线为 PR #19 的合并提交 `3ff3a32d6c53f0287e3ca5b41c98c4f0d8ce72d2`。

- 基线复现。在 Responses 预览下加入仅支持 Chat 的主备目标，关闭协议转换并切到 Chat，原草稿仍提交 Responses，服务端返回 HTTP 400。修复后，切换文本预览只自动修正范围内仅有该操作可用的新目标。多种操作可用时可在资源行选择。已保存目标按服务端详情中的模型和资源组合识别。
- P04 在 1280×844 和 390×844 各通过 5 项，最终本机日志为 `/tmp/p04-browser-final-all.log`。先在 Responses 预览下删除并重新加入已保存的 Chat 目标，关闭转换、切到 Chat 后保存。再修改说明（Description），从浏览器草稿中移除 `persistedTargetKeys` 并重载。展开分组设置与计费（Group settings and billing），确认可以保存，再次删除并加回目标。两次 PUT 均返回 200，请求均省略 `candidate_operations`，回读均保留目标。另覆盖新目标校验、备用映射失效后修正、版本冲突及丢失响应后以原载荷重试。
- E01 使用真实管理后台（Admin）与代理服务（Proxy）。桌面新装从空库执行 54 项迁移，在页面新建供应商和账号。390 像素升级从 0053 追加 0054，复用原供应商、账号和采购流水，保留旧密钥。两轮均新增上游分组和 A、B、C 三把密钥，只映射 A、B，再创建路由组、授权用户并签发单组下游密钥。每轮各发一笔正常请求和一笔主资源 503 转备用 200 的 Chat 请求。按请求 ID 核对尝试、结算、密钥用量、日志与钱包，四笔各实扣 0.80 美元，正常和切换请求的上游成本分别为 0.20 和 0.30 美元。上游为本机回环模拟服务，真实商业账号及付费调用留待人工验收。
- 候选验收在隔离 PostgreSQL 16 应用 54 项迁移后执行 `npm run test:unit`，2,860 项通过，零失败、零跳过（deploy 15、docs 4、db-scripts 48、critical-writes 11、Core 714、tool-engines 17、Proxy 875、Admin 1,176）。编辑器定向测试 8/8，管理后台类型检查、浏览器脚本语法检查及 `git diff --check` 通过。独立复跑 `npm run test:docs` 按 CI 稀疏检出 `OctaFuse/octafuse-website` 的 `catalog`，4/4 通过。该次文档复验的提交缩写为 `07a52b555dab`。
- 复跑见 [P04 浏览器脚本与基线对照](../scripts/smoke/README.md#moonlight-分组候选操作-p04) 和 [目录模板与单测](developers/local-development.md#8-目录模板与单测)。E01 本机验收材料保存在 Git 忽略的 `data/m87-acceptance/`，复验时可按上面的新装和升级步骤分别核对。回退时撤销本次修复并重新构建管理后台，或恢复更新前的管理后台构建。本次变更不涉及数据库迁移，保留原库与配置。

## M8.6 钱包、币种与成本核算（2026-12-31）

候选工作树为 `/workspace/AI网关开发-worktrees/AI-kettu-moonlight-m8-6/moonlight`，分支 `kettu/moonlight-m8-6`，基线 `4e36e99f`（PR #18 合并提交）。按 [首期 PRD](PRD-PHASE1.md#7-请求追踪定价和钱包) 的 W1、P1 与整改 P02b、P06 开发。

- 渠道账号与用户详情使用独立的登记对话框。流水按业务时区筛选，日期区间含开始、不含截止。账号同步余额来自最近一次成功发现，按同单位计算差异，可以按上游密钥或资源查看消耗。套餐有效期作为凭证，额度在确认时入账。
- 新单币种为 CNY 或 USD，默认继承计费币种。跨币需要有效的 `USD_TO_CNY_RATE`，服务端在写入事务内读取配置并复算，预览有变化时返回 `WALLET_QUOTE_CHANGED`。换算快照保留原币金额、方向、配置更新时间、折算金额、实到、赠额与单价。系统编号用于幂等，外部订单号可选，同主体内唯一。响应不明可用原编号和原内容重试。
- 渠道期初历史成本计入采购成本基础。显式零成本与缺失历史成本分别记录。购买及消耗按账号与计费单位记账，资金成本按原币分项移动加权。退款与作废沿原单币种、单位和快照，追加关联流水。渠道作废按最新有效流水逆序处理。调用成本、分组倍率及用户周期和永久额度的扣费继续用既有代理结算。
- PostgreSQL 16.16 空库执行 54 项，重复应用跳过 54 项。恢复冒烟先从 0049 升至 0053，录入旧渠道充值，再升至 0054。测试核对历史 CNY 500 充值成本基础、旧 USD 25 用户实收和空快照。备份恢复、重跑迁移和源库隔离比较 46 个关系。恢复后代理一次真实 HTTP 回环请求落下请求日志、用户结算和渠道消耗，扣费 0.80、上游成本 0.30、采购资金消耗 CNY 1.50。
- Admin 定向联测 9 项、代理图文联测 79 项、数据库脚本 48 项、文档 4 项均通过。通过管理接口提交 CNY 500、到账 100、赠额 10 时，按 7.20 折 USD 69.444444，单位采购成本 CNY 4.545455。改汇率后保留旧快照，旧请求可重放。A23 两笔充值后的四次真实回环调用，原币消耗合计 CNY 294、账面调用成本合计 USD 56，核对各次请求、尝试和用户实扣。另覆盖关联退款并发、尾差、余额不足回滚和作废。Admin 类型检查、定向 ESLint、Admin standalone 和 Proxy 构建通过。文档测试使用独立官网目录模板。
- Node.js 24.24.0 与 Chromium 143 headless shell 对隔离 Admin 实际登录。在 1280×844、390×844 验证用户登记的双币预览、手调、Esc 回焦、筛选草稿保留、提交与回读。390×844 页面宽 390、对话框宽 366。供应商页在 390×844 实测同步余额显示、套餐日期错误、切回充值清除日期、登记及原单作废。固定回环上游与站点均为合成数据。当前 Bot 无 Kettu 桌面浏览器，使用本机 Chromium。四语消息键一致，日语、韩语、中文页面及读屏、320 像素与 200% 缩放留独立验收。

复跑时在候选根目录使用专用 PostgreSQL，设置 `DATABASE_URL` 和 `MOONLIGHT_TEST_DATABASE_URL`，先执行 `npm run db:migrate:pg` 和 `npm run build -w @octafuse/core`。管理联测用 `npm exec -w @octafuse/admin -- tsx --test lib/routes/admin/moonlight-billing.integration.test.ts lib/routes/admin/supplier.integration.test.ts`。代理联测用 `node_modules/.bin/tsx --test packages/proxy/src/routes/v1/moonlight-{text,image}.integration.test.ts`。备份恢复用 `node_modules/.bin/tsx scripts/smoke/test-moonlight-recovery.ts`，需构建 Admin standalone 和 Proxy，并准备 PostgreSQL 16 的备份与恢复工具。浏览器从用户详情「收款与对账」和供应商详情「账号与分组 → 渠道钱包」进入。应用回退按 [数据库与发布回退](UPSTREAM.md#数据库与发布回退) 执行，已登记凭证及原单关系随数据库保留。独立审查和最终验收由后续工作流执行。

### M8.6 第二轮返修

- 返修前在隔离库复现篡改换算额可提交、渠道仅退赠额被拒、已关联旧退款缺快照时折算余额偏高、跨账本重号重放不确定、非法计费币种建账和对账缺来源。原币原单上限和渠道钱包锁在原样本已生效，列入相邻回归。
- 现金退款上限读取原币流水，旧空快照继续标为未记录。已关联的旧退款缺快照时，后续退款不生成无法核对的折算快照。渠道退款分开校验并扣回到账与赠额，成本基础按两项净变动分摊。历史期初有额度但未记录成本时，升级标为未知，后续充值保留该状态直至额度耗尽。原有可核验采购成本按原币保留。
- 服务端与弹窗共用报价计算，提交核对原币、金额、额度单位、最终到账、赠额、换算方向、汇率和配置时间。无效计费币种阻止新单。新增流水引用由两账本共用的数据库唯一约束保护，旧跨账本重号保留原记录，重放返回 409。钱包或用户行串行化同主体退款与作废，业务校验和余额更新在同一事务。
- 对账明示渠道和用户来源、现金方向与快照状态，按原币汇总。旧期初现金贡献单列供追溯。用户手调到账与赠额以当前网关计费单位入账，现金折算另存；关联单涉及额度变更时校验原凭证单位，纯现金冲销沿用原凭证。
- 空库迁移应用 54 项，复跑跳过 54 项。恢复冒烟以 0053 数据验证旧渠道购入、未知成本期初、无关联旧退款、旧空快照及跨账本重号，备份恢复和源库隔离核对 47 个关系。恢复后实际代理回环 HTTP 请求 200，用户扣费 0.80、上游成本 0.30、资金消耗 CNY 1.50。Admin 联测 10/10、代理图文 79/79、文档 4/4。Admin 类型检查、定向 ESLint、standalone 构建通过。四语钱包消息各 128 项，键集相同。
- 使用隔离 Admin standalone 和 Chromium 143 在 1280×844、390×844 登录，复验筛选草稿和 Esc 回焦。旧 7.20 报价在系统更新至 7.50 后提交返回 409，刷新折算为 USD 66.666667，仍为手调到账 100、赠额 10，确认后回读。390×844 验证渠道同步余额、套餐日期校验、切换充值、仅退赠额 2 和作废该退款。Kettu 内置浏览器在 Bot 会话不可用。中日韩页面、320 像素、200% 缩放和读屏未实测。回环上游和账本均使用合成数据。

### M8.6 第三轮返修

- 用 0049 原结构的合成现金流水执行 0053、0054 升级和备份恢复。返修前经管理端 HTTP 重放 USD 25 的 old-receipt 返回 409。将可重放旧单与跨账本重号样本分开，分别验证结果。
- 无回执的历史用户收退按原币、金额、类型、到账、赠额、单位、关联及备注匹配存量流水。0049 数据的到账与赠额默认为 0，单位和关联为空，现金流水没有有效期。匹配在读取当前报价前完成，历史空快照保留。同号异载荷、错主体、错账本及跨账本重号继续返回 409。带旧回执对象的重放仍使用其存档载荷。沿用 0054。
- 隔离 PostgreSQL 16.16 空库应用 54 项迁移。[恢复冒烟](../scripts/smoke/test-moonlight-recovery.ts)核对 47 个关系。恢复后的真实管理接口以旧请求和显式零额度两次提交，均返回原 ID 和 duplicate=true。11 项冲突均返回 WALLET_REFERENCE_CONFLICT。逐行核对用户和渠道流水、余额、引用及审计写入状态一致。恢复后实际代理回环请求通过。Admin 定向联测 10/10、代理图文 79/79、文档 4/4，Admin 类型检查、定向 ESLint、standalone 构建和 git diff --check 均通过。返修集中于服务端及恢复脚本，浏览器验证沿用第二轮记录。

### M8.6 第四轮返修

- 在第三轮候选复现数据库脚本 47/48 和 Admin 定向单测导入 CSS 失败。诊断时跳过 CSS 后，四语测试均因读取钱包返回 403 而找不到登记入口。
- 将钱包幂等引用表加入 PostgreSQL 专属保留清单。实际运行迁移工具时发现清理守卫的列名数组被传成多个参数，改为绑定一个 PostgreSQL 数组参数。用本地空 D1 和仅有一条钱包引用的隔离 PostgreSQL 运行 `--truncate`、`--prune`，均在写入前拒绝清理，核对引用行保留。数据库脚本现为 48/48。
- 管理端根布局统一加载现有共享样式。正常单测入口使用 Happy DOM，四语分别验证钱包读取 403、重试成功并取得报价、打开登记弹窗、填写有效金额、确认 POST、显示本地化 409。保留发现、映射、资源绑定、取消换密钥的断言。定向测试 6/6。
- 浏览器复验发现 Esc 会连带关闭供应商面板。供应商面板现只处理其 DOM 内的键盘事件。用 Admin standalone 和 Chromium 143 实际登录，在 1280×844、390×844 检查共享对话框样式及横向尺寸，实测首次登记 200、重复订单号 409，以及 Esc 仅关闭登记弹窗并将焦点还给登记按钮。此轮浏览器使用英文及合成夹具。
- PostgreSQL 16.16 空库应用 54 项，重跑跳过 54 项。恢复冒烟核对升级前的 43 个关系和恢复后的 47 个关系，历史原单重放和 11 个冲突样本保持预期行为，实际回环代理请求通过。Admin 类型检查、定向 ESLint、standalone 构建、文档 4/4 和 `git diff --check` 通过。

- 在新建隔离库用单核亲和性运行正常的 `npm run test:unit` 入口，2,857 项通过，零失败、零跳过。Admin 1,173 项、Proxy 875 项，包含数据库联测。前一次并行运行的分组路由快照冲突在该次复跑通过，登录限时断言也通过。分库定向复核钱包与供应商 10/10、代理图文 79/79。

## M8.5 统一分组路由入口（2026-12-31）

本地候选工作树为 /workspace/AI网关开发-worktrees/AI-kettu-m8-5/moonlight，分支 kettu/m8-5，基线 fb4ccde115febc59ce214e5f31ea872e96b98e0d（PR #17 合并提交）。主仓 /workspace/AI网关开发/moonlight 仅作基线核对，候选改动留在该独立工作树，未提交、未推送、未部署。

- 侧栏保留供应商（Providers）、模型（Models）、分组（Groups）。旧 `/gateway/routes` 与分组共用 `routes.read` 门禁和编辑器。模型与供应商详情从新标签页打开原路由和模型筛选，原页保留筛选、弹窗和位置。请求日志使用历史跟踪或结算记录里的组和模型 ID。只有名称、多个资源、多个分组时列出来源供选择，已删除的组 ID 显示失效。供应商按站点或端点供应商匹配，资源按资源 ID 匹配。
- 分组卡片和新建入口共用一份草稿。模型、资源两个视角共享优先级、层策略、权重、粘性和协议覆盖。按站点、账号、上游分组和别名过滤，使用 Core 的端点、协议、转换和价格判定。保留失效关联和空路由，清空已有组全部模型需要显式确认。一次提交组信息、计费和路由，版本冲突保留草稿并显示当前配置。
- 复现旧组普通改名后变为逐模型来源且原关联数从 1 变为 0，旧密钥仅有 `user_keys.write` 也会切源。修复后普通改名返回 200，`model_routing_enabled=false` 且原关联数为 1。原权限改绑返回 403，直接用完整权限对旧密钥执行访问设置 PATCH 返回 409。已启用的密钥换组需 `user_keys.write`、`routes.write` 和目标用户授权。
- 两类来源切换共用 `POST /api/admin/moonlight/route-source/preview` 和 `/confirm`。预览和确认均复核 `routes.write`、`providers.write`、`models.read`、`user_keys.write`、`users.write`。确认绑定操作者、请求 ID、目标、版本和依赖。事务内锁定组、映射、策略、授权和引用，写入版本化审计与回执。原整组关联保留，切换时固定当前逐模型投影，包含停用项和并列次序。旧密钥切换保留原路由池、名单和归属。
- 迁移后编辑分组需具备与切换来源相同的五项权限。保存后可打开“预览恢复上次编辑”（Preview undo of last edit），查看当前版本、目标版本、名称、计费、模型策略、资源与权重。每次确认恢复上一次保存前的完整配置，生成新策略版本并继续使用逐模型路由。多次编辑按保存顺序逆向逐次恢复。
- 恢复全部编辑后，打开分组的“预览回退”（Preview rollback），核对策略、计价、原关联和引用再单独确认。密钥在访问设置中预览回退。回退以新版本恢复原来源。依赖与切换后快照不符时返回 409，需核对变更；撤权后重新检查权限。旧密钥的原始路由策略按全局目录核对，其他路由的变动也可能要求重新预览。未新增数据库迁移。

### M8.5 第四轮返修

- 返修前按下方命令核对原工作树，35 文件指纹为 `d1337972 f26edda9 846d9976 0ac192eb 10b48ed8 b2a37085 2cf0b198 47c347a4`（每八位分隔）。与第三轮清理前、清理后和复审现场的磁盘结果一致。Git 工作树列表中只有一个 `kettu/m8-5`。本轮在运行完整套件前固定文件内容，在联测后和清理后复算。最终指纹随工作流交接记录分段提供。
- 隔离 PostgreSQL 定向联测先复现组级选路策略和粘性有效期不同时恢复确认返回 409。`restoreEdit` 现从目标快照同时恢复 `selection_strategy` 与 `sticky_idle_ttl_seconds`。预览显示当前与目标版本的组策略及有效期。普通编辑器只修改模型覆盖，测试通过隔离库和实际版本写入函数构造两次组级策略变更，随后通过管理接口预览、确认恢复。历史配置使用合成数据。
- `group-routes.integration.test.ts` 定向回归 5/5。原六个版本的用例加入两次组级变更与两次恢复，共核对十个连续版本。通过实际代理核对 `priority`（3600 秒）恢复至 `sticky_priority`（90 秒），再恢复至 `weighted`（3600 秒）。主资源返回 503 后备用成功，在隔离库调整成功结算记录时间，40 秒时粘性命中备用，120 秒时过期并回到主资源。另用同层两资源验证编辑恢复前后的实际加权选路均符合 Core 按亲和键计算的顺序。各次请求复核模型列表、日志、成本、结算与预算增量。
- 在候选根目录分别执行以下只读命令，包含未跟踪的新文件。核对交接值时按顺序拼接十六进制分段。

```bash
git ls-files -mo --exclude-standard | wc -l
git ls-files -mo --exclude-standard -z | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum
```

### M8.5 第三轮返修

- 复核第二轮候选的 34 文件指纹 `4afc9591…`。在隔离 PostgreSQL 复现迁移组仅凭 `routes.write` 保存权重 27 返回 200。旧回退确认和再次预览来源回退均已返回 409，数据库保留权重 27。此时缺少恢复编辑前主备和计费配置的入口。
- 修复后，普通保存与回执重试均复核迁移组权限。每次保存都将完整前后状态、摘要、请求 ID、上一版本和可恢复的变更 ID 写入同事务的审计记录。`action=restore` 逐次恢复编辑，`action=rollback` 仅在无待恢复编辑时回退来源。预览令牌绑定当前状态、版本链和目标快照。恢复按快照重建模型、层策略和精确资源顺序；回退来源只移除迁移时固定且逐字段匹配的关系，启用留存的原始动态关联。事务提交前复核恢复结果与原快照，策略版本和更新时间按本次生成。依赖漂移、旧确认或名称冲突返回 409。历史版本的审计记录保留。
- 在下方同一批命令中，`group-routes.integration.test.ts` 用真实管理接口依次迁移、保存两次、恢复两次、回退，断言 6 个相连版本、原始关联、停用项、模型覆盖和资源顺序。仅路由写权限、实时权限降级和低权限回执重放均返回 403。权重 27 和新主备保存后直接回退返回 409。竞争恢复返回 200 与 409。用重名冲突使恢复在写入子表后失败，回读配置和版本与失败前一致，审计无新增。旧确认在配置恢复到相同值后仍返回 409。相同下游密钥实测命中资源二、编辑后命中资源一、恢复及回退后均命中资源二，并核对模型列表、成本与扣费。
- 浏览器在迁移组修改权重至 27 并保存，取消恢复后回读仍为 27。确认恢复后逐模型来源继续生效，配置等于保存前快照。再次确认回退后恢复动态来源。保存、恢复、回退分别令实际组策略版本递增 1。

### M8.5 返修复验

本机使用 Node.js 24.24.0、独立回环 PostgreSQL 16.16 和合成数据。53 项迁移首次应用成功，再次执行跳过 53 项。下列串行单测和联测最终通过 154/154，零跳过。自建账号登录，模拟上游仅在回环地址监听。Kettu 浏览器确认分组入口加载，Playwright 1.66.1 在 Chromium 上完成交互。临时服务和测试库已清理。独立复审和验收待工作流执行。

- 分组联测覆盖同请求并发创建、同版本更新 200/409、提交前后中断重试、过期映射、路由池、名单及管理员权限变更。旧组快照包含停用且未映射的权重 7 资源，回退后原关联逐项相等。空路由移除可调用模型，补回后恢复。
- 同一下游密钥迁移前、确认后、回退后核对 `/v1/models` 及实际聊天请求。旧链返回模型 A，迁移后返回 A、B，回退后恢复 A。出站依次为旧上游、资源一、旧上游。样本每次计量成本为 `0.000002`，日志实扣等于用户已用预算增量，MoonLight 结算的上游成本和实扣分别与日志相等。整组迁移前后和回退后均选资源二。同模型、同密钥换组后注入主资源 503，实测两组尝试顺序为二→一和一→二。
- 桌面 1280 × 900、窄屏 390 × 844，开启减少动效。三把上游密钥仅确认两把，验证独立账号入口、筛选、双视角编辑、补映射后退、主备权重重载、同名冲突、停用和原 ID 恢复、多义书签、已删及精确历史链接、日志结算中的组和模型、弹窗焦点、取消、两类确认与回退。按请求协议优先、允许转换的开开／关开／开关／关关次序，Responses 实际出站为 B／A／B／B，B 有同协议时直达。
- 四种语言 `groupRoutes` 的 149 个键一致。管理端类型检查、Admin Docker 构建、Proxy 构建通过。完整管理端 lint 有 5 条既有警告。首次文档检查缺少官网目录模板。按 CI 的稀疏检出方式，在候选树临时依赖目录准备 `OctaFuse/octafuse-website` 的 `catalog`（`6a71568765a3`）并设置 `OCTAFUSE_WEBSITE_ROOT` 后，文档检查 4/4 通过。

在候选根目录按下方 M8.4“复跑本地候选”准备依赖、Core、专用的 `MOONLIGHT_TEST_DATABASE_URL` 以及 Playwright Chromium。已有可执行 Chromium 时可用 `CHROMIUM_PATH` 指定路径。以下命令使用 Bash，浏览器脚本自建临时库并在结束后删除。

```bash
DATABASE_URL="$MOONLIGHT_TEST_DATABASE_URL" npm run db:migrate:pg
npm run typecheck:admin
npm run lint -w @octafuse/admin
node_modules/.bin/tsx --tsconfig packages/admin/tsconfig.json --test --test-concurrency=1 \
  packages/admin/lib/routes/admin/{supplier,account-access,discovery,sub2api,group-routes,moonlight-billing}.integration.test.ts \
  packages/admin/lib/routes/admin/moonlight.test.ts \
  packages/proxy/src/routes/v1/moonlight-{text,image}.integration.test.ts \
  packages/admin/app/gateway/group-routes/editor.test.ts \
  packages/admin/app/gateway/providers/components/supplier-mutation-error.test.ts \
  packages/admin/lib/{admin-nav.test,services/admin/provider-import-preset.test}.ts \
  packages/core/src/moonlight-routing.test.ts
npm run build:docker -w @octafuse/admin
npm run build -w @octafuse/proxy
cp -R packages/admin/public packages/admin/.next/standalone/packages/admin/
cp -R packages/admin/.next/static packages/admin/.next/standalone/packages/admin/.next/
node_modules/.bin/tsx scripts/smoke/test-moonlight-m84-browser.mjs
git clone --depth 1 --sparse --filter=blob:none https://github.com/OctaFuse/octafuse-website.git node_modules/.m85/octafuse-website
git -C node_modules/.m85/octafuse-website sparse-checkout set catalog
OCTAFUSE_WEBSITE_ROOT="$PWD/node_modules/.m85/octafuse-website" npm run test:docs
git diff --check
```

## M8.4 逐资源模型映射候选（2026-12-31）

实际 Git 根为 `/workspace/AI网关开发-worktrees/AI-kettu-m8-4/moonlight`，候选分支为 `kettu/m8-4`，基线为 `ea148c016ca9e90c211d56b4c030c34422c60795`（PR #16）。源仓为 `/workspace/AI网关开发/moonlight`，核对本地 `v2/develop` 与远端跟踪引用一致。候选仅供本地审核与验收。

- 供应商详情与 Key 管理页提供模型映射。可选择资源读取模型、手填上游名、逐条或批量确认，支持声明端点操作。映射停用前回读引用组与优先级，提交时核对映射版本和影响。恢复沿用映射 ID。引用组详情遵循 `routes.read`。
- 分组的两个编辑视角和协议预览复用同一候选判定。补映射在组编辑页打开供应商面板，保留原草稿、操作、视角和筛选。返回时刷新目录并核对组版本。组保存按每个新增目标被选入时的操作重验，操作上下文随保存回执校验。
- Node.js 24.24.0 和回环 PostgreSQL 16.16 上，供应商、账号授权、发现、Sub2API、分组、代理文本及图片联测 110/110 通过，零跳过。编辑器、四语供应商错误及调度单测 19/19 通过。管理端类型检查、Admin standalone 构建、Proxy 构建通过。
- Kettu 浏览器在本 Bot 会话不可用。Playwright 1.66.1 与 Chromium 161 在 1280 × 900 和 390 × 844 下用临时管理员、独立数据库和回环夹具验证。供应商详情标签可用方向键切换，零资源有添加入口，独立调用账号行可进入映射。发现请求只使用所选 Key，同名推荐零写入。三把 Key 中 A/B 确认映射，只有 A/B 在两个分组视角可加入。组内补映射后返回刷新，浏览器后退保留草稿，主备和权重保存并重载一致。停用对话展示引用组，取消零写入，停用后按原 ID 恢复。错配资源、旧版本、旧影响数据均被拒绝。
- 真实 Node 代理经 `/v1/models` 与 `/v1/chat/completions` 核对模型可见性和夹具出站。常态出站 A，A 返回 503 时按序切换至 B，C 零次。Responses 的优先协议与允许转换四种组合依次出站 B 的 Responses、A 的 Messages、B 的 Responses、B 的 Responses。B 同时声明 Responses 和 Messages，每次只选一个端点。协议组合通过管理 API 修改能力及分组策略后，用实际代理请求验证。
- `npm run test:docs` 的链接和待发布说明两项通过。图片目录生成用例缺少独立 `octafuse-website` 模板。初次使用 PostgreSQL 18 时供应商历史约束的 SQLSTATE 与基线测试预期不同，已改用约定的 PostgreSQL 16 重跑。浏览器未专项覆盖 320px、200% 放大、批量部分失败、组返回时目录刷新失败或并发改组。真实上游、独立审核和独立验收仍按工作流执行。

### 第二轮独立复核返修

- 返修沿用上述候选工作树。修复前的联测复现两类计费组在 PUT 省略计费字段时写入缺价资源，以及无凭据资源在映射列表误报端点可用。修复后，保本组和上游成本组均返回 400，配置和版本保持原值。映射列表与分组目录对无凭据资源均报告端点不可用。
- PostgreSQL 映射能力参数统一通过 `::text::jsonb` 绑定。管理 API 联测验证能力 PATCH 拒绝过期版本和过期影响，拒绝后保留原能力，正确提交后按原映射 ID 回读新能力。
- 浏览器在修复前复现单条确认后残留 Responses 勾选。修复后，单条确认和加入待确认列表均清空当前操作选择。批量确认后回读第一条的显式 Chat 和 Responses 声明，以及第二条的默认 Chat。分组浏览器后退仍恢复草稿，候选目录刷新通过。历史监听仅在映射上下文变化时订阅和清理，Key 管理页的 JSX 属性已拆行。
- 第二轮在相同的隔离环境复跑七个联测文件，110 项通过，零跳过。定向单测 19 项通过，管理端类型检查及 Admin、Proxy 构建通过。Playwright 在 1280 × 900 和 390 × 844 下复跑映射、草稿、主备重载和代理场景。文档链接和待发布说明通过，图片目录生成仍缺少独立官网模板。测试使用的数据库、服务及夹具均已清理。

### 第三轮独立验收返修

- 复现上游 Key 管理页的 `react-hooks/set-state-in-effect` 错误。Key 页在 Suspense 边界内从 Next.js 的路由查询参数直接派生 `resource`，查询参数变化时重新初始化当前资源的视图。全量管理端 lint 退出 0，仍有 5 条既有警告。类型检查和 Admin、Proxy 生产构建通过。
- 浏览器脚本新增 Key 深链回归，检查目标行获得焦点、映射页预选、同页切换查询参数及浏览器后退均更新资源、清除参数后恢复普通入口，以及通过 Key 行直接打开该资源的映射。
- Node.js 24.24.0 和回环 PostgreSQL 16.16 上，53 项迁移、110 项联测、25 项定向单测通过，测试零跳过。Kettu 浏览器在当前会话不可用，Playwright 1.66.1 在 1280 × 900 和 390 × 844 下通过新增场景及既有映射、草稿、主备和实际代理回归。文档链接和待发布说明通过，图片目录生成缺少独立官网模板。测试使用的数据库、服务及夹具均已清理。

### 复跑本地候选

在候选根目录安装锁定依赖。准备有建库权限的专用回环 PostgreSQL 16 连接，并将其设为 `MOONLIGHT_TEST_DATABASE_URL`。首次数据库联测前，用同一测试连接执行正式迁移。浏览器脚本会另建随机数据库，启动回环 Admin、Proxy 及合成上游，自行登录，完成后关闭服务并删除临时库。Playwright Chromium 需要相应的系统库与字体。

```bash
npm ci
DATABASE_URL="$MOONLIGHT_TEST_DATABASE_URL" npm run db:migrate:pg
npm run build:node-index -w @octafuse/core
npm run lint -w @octafuse/admin
npm run typecheck:admin
node_modules/.bin/tsx --tsconfig packages/admin/tsconfig.json --test \
  packages/admin/app/gateway/group-routes/editor.test.ts \
  packages/admin/app/gateway/providers/components/supplier-mutation-error.test.ts \
  packages/admin/lib/services/admin/provider-import-preset.test.ts \
  packages/core/src/moonlight-routing.test.ts
node_modules/.bin/tsx --tsconfig packages/admin/tsconfig.json --test --test-concurrency=1 \
  packages/admin/lib/routes/admin/{supplier,account-access,discovery,sub2api,group-routes}.integration.test.ts \
  packages/proxy/src/routes/v1/moonlight-{text,image}.integration.test.ts
npm run build:docker -w @octafuse/admin
npm run build -w @octafuse/proxy
cp -R packages/admin/public packages/admin/.next/standalone/packages/admin/
cp -R packages/admin/.next/static packages/admin/.next/standalone/packages/admin/.next/
npm install --no-save --package-lock=false --ignore-scripts playwright-core@1.66.1
node_modules/.bin/playwright-core install chromium --only-shell
node_modules/.bin/tsx scripts/smoke/test-moonlight-m84-browser.mjs
```

## M8.3.1 New API 普通用户授权与合并候选（2026-12-31）

在候选工作树 `/workspace/AI网关开发-worktrees/AI-kettu-m8-3/moonlight` 从 `ec986662` 原位新建 `kettu/m8-3-1`，保留既有未暂存候选并纳入此分支。基线时有 23 个修改和 5 个新增，未清理、覆盖或重置。

### 实现

- New API 默认保留仅调用 Key 路径。折叠的全账号同步入口明确说明目标版本未发现受支持的第三方委托授权码流程，提供通往已配置站点 `/sign-in`、`/profile`、`/security` 的不带凭据外链和按顺序操作指引。目标地址不明确时要求先展开高级配置，避免跳回 MoonLight。
- 仅接受 rc.53 格式的 `nap_` 加 43 位字母数字 PAT。指导只选 `profile:read` 与 `api_key:read`，不读取令牌明文清单或调用密钥揭示接口。上游安全验证和一次性复制明确属于人工操作。输入 PAT 后先经有 `providers.write` 权限的服务端只读 `/api/user/self`，回传白名单 `id` 和可选、受字符集限制的 `username`，不保留核验令牌、不写审计；确认“上游身份 → 本地账号”后才提交全账号同步。取消清除临时 PAT 并滚动到当前调用 Key 区域。
- rc.53 不要求 `New-Api-User`。修正旧候选的默认必填用户 ID 及始终发送头行为。身份 `user_id` 参与服务端读取本人和同步前后主体确认。只有用户在上游兼容步骤显式填写 ID 时才附带独立的 `compat_user_id` 请求头。错误、身份冲突、管理地址改变和授权失效均不发布快照，成功回读保留原有别名、映射与手动配置。没有查询凭据时显示未知和最近成功时间。
- 初次核验与重新授权支持高级配置中的地址覆盖及兼容用户 ID。站点地址变化清除待提交的令牌和验证结果，取消或编辑字段时丢弃在途的核验响应。兼容用户 ID 随原有授权加密保存，既有账号可直接同步。沿用 M8.3 0053 的 PostgreSQL 授权和快照，以及 Sub2API M8.3 的普通用户令牌与刷新路径。

### 实测

- Node.js 24.24.0 与临时 PostgreSQL 空库上，M8.3 四文件回归 `account-access`、`discovery`、`sub2api`、`supplier` 共 26/26 通过，零跳过。新增 New API 用例验证 PAT 格式拒绝、无 ID 默认验证、兼容头要求 ID、主体冲突、停用账号、响应脱敏、预检不写入快照或审计，以及用户 ID 兼容路径。测试 PAT 全部为合成值。
- `npm run typecheck:admin`、New API 授权及发现相关 TS/TSX/脚本定向 ESLint、`npm run build:docker -w @octafuse/admin` 通过。迁移 `0053` 已在隔离数据库验证。`npm run test:docs` 中普通链接和发布说明两项通过，目录生成用例因本工作树范围内缺少独立 `octafuse-website` 模板而失败，未读取其他工作树的目录替代。
- Kettu 浏览器以临时管理员和合成 New API 供应商打开英文供应商页，HTTP 200。桌面及 320px 检查仅 Key 默认入口、可选同步引导、三个外链的 `/panel` 子路径及 `noopener noreferrer`、PAT 空值时验证禁用、高级配置单一地址输入，以及退回 Key 区域时收起引导并恢复焦点。320px 账号面板的内容宽度与可视宽度均为 254px。浏览器预览只开放读取，验证与持久化由隔离联测覆盖，含已保存兼容 ID 的再次同步。
- Playwright 脚本覆盖四语入口和中文 390px 核验与同步，仍待完整执行。Chromium 可以打开最小测试页，但导航到管理台时渲染进程崩溃。浏览器内的授权提交、其他三语布局、放大、完整键盘路径与真实站点人工授权仍待实测。真实上游与商业账号继续留 M8.7。

### 独立复核返修

- 用实际账号发现组件和模拟 HTTP 响应复现四语有效期提示缺失，以及核验收到 409 后账号版本刷新使授权面板收起。修复前，本轮五个新增组件用例全部失败。修复后，四语均提示在上游设置有限的令牌有效期及过期后重新授权。同一账号和站点的版本刷新保留已展开的面板及当前输入，显示冲突提示并要求再次核验。确认同步要求核验结果属于当前版本。
- 两个供应商组件测试文件共 11 项通过，包括刷新后的版本重试、旧版本未确认、冲突提示和四语文案。管理端单测 1135 项通过，30 项按环境条件跳过。独立 PostgreSQL 空库应用 53 项迁移，四个联测文件 26 项全部通过，零跳过。类型检查、定向 ESLint、管理端构建和差异检查通过。
- Kettu 使用临时管理员和合成供应商打开英文授权引导，桌面及 320px 均显示权限与有效期提示。320px 账号面板可视宽度和内容宽度均为 254px。409 后的重试由组件回归覆盖。

### 后续待办

- Sub2API 后续回归维持其正式普通用户登录令牌流程，复核仅 Key 读取、账号同步主体确认、访问令牌失效后租约内只刷新一次、异主体拒绝及暂存重试。补测权限不足、分页缺失、超时、套餐/余额分区和最近成功快照，并检查旧账号、映射与别名保留。确认未出现 New API PAT 指引或 `New-Api-User` 兼容请求头。保持真实站点授权人工验收在 M8.7。

### 管理端与数据库验收返修（第 3 轮）

- `npm run test:db-scripts` 复现保留表排序失败。发现 `moonlight_upstream_groups.discovery_group_id → moonlight_discovery_items` 与 `moonlight_discovery_items.resource_id → moonlight_resources → moonlight_upstream_groups` 形成循环外键。0053 改为发现组项的 `local_group_id` 引用上游组，保留发现项至资源的历史关联。以复合归属外键和组类检查约束阻止账号交叉关联及非组发现项绑定。同步写入锁定发现项，读列表从发现项解析本地组。新增注册表断言、重复绑定和删除本地组回归。
- 0052 升级夹具保留已授权与仅 Key 账号、旧快照、两个带别名的 Key 和资源模型映射。0053 一次升级后账户地址与历史绑定保留，仅 Key 账号保持未绑定，映射与快照不变。重复迁移为 0 执行、53 跳过。错误账号归属被外键拒绝，Key 发现项绑定组关联被约束拒绝，删除本地组清除反向关联且保留 Key 绑定。数据库注册脚本测试 48/48 通过。
- `ws` 更新至 8.23.4，`glob` 提升至 15.0.20，消除生产锁定树中两项通告。`node scripts/ci/audit-prod.mjs` 与 `npm ls glob ws --omit=dev` 通过。
- 修复三个测试 teardown 的依赖清理顺序，删除供应商前先删除合成资源与账号，保留生产 0052 外键限制。CI 聚合 `npm run test:unit` 带 PostgreSQL 执行通过，数据库脚本 48/48、管理端 1168/1168、代理 875/875、Core 714/714、工具引擎 17/17，零失败与零跳过。全包类型检查、Admin lint（0 错误，5 条既有警告）、Core 与 Proxy 构建、代理 bundle 校验、Admin standalone 构建、文档 4/4 和差异检查通过。
- 改动后运行 Playwright New API 授权脚本在打开合成站点列表时超时。先前独立复核记录的完整 Playwright 流程来自此返修之前，未作为本轮验收。当前 Bot 会话未再独立验证 Kettu browser 可用性。本轮未部署、发版或推送。

### PR #16 目录文档返修（第 4 轮）

[CI 的 `typecheck-admin` 作业](https://github.com/uio-o/MoonLight/actions/runs/52947767440/job/163929523796) 检出官网目录 `6a71568765a3` 后，`test:docs` 因图片模型参考页过期而失败。将 `OCTAFUSE_WEBSITE_ROOT` 指向同一版本的临时目录，先用 `npm run docs:image-models -- --check` 复现，再运行 `npm run docs:image-models`。生成块仅补入 `qwen-image-3.5` 概览及 1k、2k、参考图三条价格记录。

Node.js 24.24.0 与隔离 PostgreSQL 16.16 下，空库迁移 53 项，目录生成检查及文档测试 4/4 通过。`npm run test:unit` 共 2,852 项通过，零失败、零跳过。生产依赖审计、全仓类型检查、Admin lint（0 错误，5 条既有警告）、Core 和 Proxy 构建、Proxy bundle 校验、Admin standalone 构建及 `git diff --check` 均通过。本轮范围为目录文档同步及构建回归，浏览器交互验证沿用上一轮独立验收记录。返修交独立复核，远端 CI 需在追加提交后的 PR head 上重跑。

## M8.3 账号接入候选自测（2026-12-30）

基线 `ec986662`，隔离工作树 `/workspace/AI网关开发-worktrees/AI-kettu-m8-3/moonlight`。供应商 → 账号与分组（Accounts & groups）支持手动、New API 和 Sub2API。按账号添加独立调用资源或在组内添加 Key。组内可手填协议、模型和最多八位小数的倍率。该倍率用于分组资料，费用继续取资源成本倍率。映射编辑器可选候选或自由输入。手动组及已关联发现组统一进入未启用列表。

### 接口依据与边界

- 仅 Key 从已保存的 OpenAI 兼容端点读取 `/v1/models`。有自定义能力路径、地址不明确或接口不可用时可手动补齐。New API 以 `/api/usage/token/` 的 `total_available` 读取 Key 剩余原始额度，响应成功标记为 `code: true`。Sub2API 读取 `/v1/usage` 的 `quota.remaining` 和单位。账号余额由本人资料提供，缺失显示未知。[New API 令牌控制器](https://github.com/QuantumNous/new-api/blob/v1.0.0-rc.53/controller/token.go) · [Sub2API 用量接口](https://github.com/Wei-Shaw/sub2api/blob/v0.2.32/backend/internal/handler/gateway_handler.go)
- 全账号同步（Full account sync）展开时读取公开版本。管理地址默认取单一站点端点或已保存地址，修改须重新提交授权并通过主体校验。New API v1.0.0-rc.53 使用 `New-Api-User` 和个人令牌，权限为 `profile:read`、`api_key:read`，期限由上游设置。上游余额依据 `/api/status` 的单位和换算基准展示。[权限路由](https://github.com/QuantumNous/new-api/blob/v1.0.0-rc.53/middleware/access_token_routes.go) · [令牌管理](https://github.com/QuantumNous/new-api/blob/v1.0.0-rc.53/controller/access_token.go)
- Sub2API v0.2.32 采用已有普通用户访问令牌和可选刷新令牌。v0.2.33 仅参考前序查证。默认访问期约 24 小时、刷新期约 30 天，实际以站点设置为准。访问失效时在账号租约内向 `/api/v1/auth/refresh` 请求一次轮换。失效或撤权后在原账号重新授权。订阅只展示 `/api/v1/subscriptions/summary` 返回的周期与到期时间，缺少用量或限额时显示未知。Key 的 `quota=0` 表示不限额。[用户路由](https://github.com/Wei-Shaw/sub2api/blob/v0.2.32/backend/internal/server/routes/user.go) · [刷新](https://github.com/Wei-Shaw/sub2api/blob/v0.2.32/backend/internal/handler/auth_handler.go) · [订阅](https://github.com/Wei-Shaw/sub2api/blob/v0.2.32/backend/internal/handler/subscription_handler.go) · [个人 PAT 提案](https://github.com/Wei-Shaw/sub2api/issues/7655)
- 新写入的同步授权按账号及管理地址使用 AES-GCM 加密，优先使用独立的 `MOONLIGHT_DISCOVERY_SECRET`，缺省使用控制台密码派生。旧授权下次同步成功后转为密文。更换派生密钥后需要重新授权。调用凭据沿用现有资源存储。回退时使用升级前应用和同一时间点的隔离库备份，旧应用无法识别新密文。

### 定向复验

使用 Node.js 24.24.0、独立 PostgreSQL 16.16、回环 HTTP 模拟上游。空库 `npm run db:migrate:pg` 执行 53 项，复跑跳过 53 项。先运行 `npm run build -w @octafuse/core`，设置 `MOONLIGHT_TEST_DATABASE_URL` 指向已迁移的专用库，在 `packages/admin` 使用 Bash 运行 `node --import tsx --test lib/routes/admin/{account-access,discovery,sub2api,supplier}.integration.test.ts`。共 10 项通过。两平台均覆盖仅 Key、授权成功、授权失效、接口不支持和超时。另核对手动模型、零倍率、零限额、失败快照、别名与映射、重试回执、并发刷新、旧授权升级、密钥变更后重新授权及响应和审计脱敏。[专项联测](../packages/admin/lib/routes/admin/account-access.integration.test.ts)

管理端 `npm run typecheck:admin`、`npm run build:docker -w @octafuse/admin` 和定向 ESLint 通过。将 `.next/static` 和 `public` 复制到 standalone 管理包对应目录，设置独立管理员、回环监听及专用数据库，运行 `node packages/admin/node-server.mjs`。Kettu 桌面离线，改用 Playwright Chromium 158，独立管理员经 `/api/auth/login` 登录。1366 宽 New API、390 宽 Sub2API，开启减少动态效果，21 个手动组显示两页，搜索后变为一页。弹窗自动获取焦点，Tab 后 Esc 可关闭。手动新增组、零倍率、模型、Key、读取限额、同步、失效后聚焦重新授权均通过。弹窗可视与内容宽度分别为 1024/1024、366/366，账号面板为 846/846、332/332。浏览器目录服务指向回环空端口，模板导入未在本轮页面复验。文档测试使用官网目录 `c65a788`。真实站点、付费调用及商业授权人工验收留 M8.7。

清理核对时，独立集群的 `pg_ctl status` 返回 `no server running`。回环地址上的管理端口 `18483`、目录测试端口 `18484` 和 PostgreSQL 端口 `56483` 均已通过重新绑定检查。独立浏览器在用例结束时关闭，回环夹具随各用例释放。复跑文档检查须将 `OCTAFUSE_WEBSITE_ROOT` 指向含 `catalog/` 的官网目录。

### M8.3 首轮审查返修（2026-12-30）

在同一候选中增加 7 项回归。修复前有 5 项失败，分别为继承 Key 变更、端点变更、请求途中换 Key、刷新后用户与原主体不同、刷新后读取本人资料超时。同源超时保留结果和读取清单超时后可重试两项在修复前已通过。

- 资源发现用资源、账号、平台、端点提供方、端点配置与实际调用凭据的摘要标识来源。读取和失败回退都校验来源。并发探测按资源串行，发布时锁定相关行并重新读取，来源变化返回冲突。来源摘要仅留在库内。缺少来源的旧快照需要重新读取。
- Sub2API 已保存授权的轮换结果暂存在加密字段 `pending_rotation`。主体、账号版本和同步租约核对通过后，与成功快照一同启用。异主体结果丢弃，提示重新授权。本人资料或清单超时后可复用暂存凭据，重试仍需校验主体。两种超时均验证并发重试与回执重放，刷新接口累计调用一次。

本地候选迁移 `0053_moonlight_account_access.sql` 在返修中增加暂存字段。复验请用空库或从 0052 升级。Node.js 24.24.0、PostgreSQL 16.16 和回环模拟环境下，空库迁移执行 53 项，复跑跳过 53 项。沿用上方四个联测文件，17 项全通过，零跳过。管理端类型检查和 6 个相关文件的 ESLint 通过。本轮为后端与联测返修，浏览器记录见首轮。独立 PostgreSQL 已关闭，回环端口 `56485` 重新绑定成功。

### M8.3 第二轮审查返修（2026-12-30）

沿用上方同一工作树及基线。文档查证以 New API v1.0.0-rc.53 和 Sub2API v0.2.32 为准。Sub2API 的 `/v1/usage` 在 `quota_limited` 下读取明确给出的 USD `quota.remaining`。在 `unrestricted` 下，`balance` 归账号，附带订阅的 `remaining` 归套餐，单 Key 限额保持未知。全账号同步中 `/api/v1/keys` 的 `quota=0` 和 New API 的 `unlimited_quota=true` 才分别表示不限额。[Sub2API 用量响应源码](https://github.com/Wei-Shaw/sub2api/blob/v0.2.32/backend/internal/handler/gateway_handler.go#L2118)

Node 24.24.0、隔离 PostgreSQL 16.16、空库迁移 53 项。将 `MOONLIGHT_TEST_DATABASE_URL` 指向该临时库，在 `packages/admin` 执行 `node --import tsx --test lib/routes/admin/{account-access,discovery,sub2api,supplier}.integration.test.ts`。回环模拟共 22 项通过，零跳过。

- `account-access.integration.test.ts` 共 14 项。两平台验证独立调用凭据必填、指纹、映射、同请求并发与重放各只读一次模型和额度，响应和审计脱敏。继承 Key 或端点更换后旧回执返回 409，失败清单与额度只继承同源成功值和时间，换源后恢复分别读到 9 和 17。在途换源阻止发布。来源摘要已更新版本，旧来源快照需重新读取。
- Sub2API 轮换用例覆盖异主体、清单超时、资料超时、临时 401、503、断网、账号禁用及刷新被拒。失败保留原授权，临时失败保留加密暂存，明确撤销或主体不符由租约内的完成事务清理。并发重试、重新授权和回执重放后核对激活凭据、暂存清空及刷新次数。订阅汇总 503、缺清单或既有周期缺用量时保留成功快照。
- `sub2api.integration.test.ts` 和 `discovery.integration.test.ts` 各 1 项，`supplier.integration.test.ts` 6 项。手工组从无 Key 到多 Key、绑定、忽略、恢复、停用和删除均回读状态，按本地别名、账号及状态筛选后核对未启用数。绑定后合并同一上游组与本地引用，忽略标记随绑定转移。覆盖原有路由引用和迁移边界。

管理端 `npm run typecheck:admin`、`npm run build:docker -w @octafuse/admin`、13 个相关 TS/TSX 文件的 ESLint 和脚本单独 `eslint --no-ignore` 通过。Kettu 打开本地供应商页返回 200。Playwright Chromium 158 使用临时管理员经登录接口验证 Sub2API 回环夹具。英文及日文宽 1366、韩文及中文宽 390，减少动态效果。四语核对独立账号凭据提示、空值禁用、零值、不限额、失权和保留时间，中文完成创建及指纹回读、钱包和套餐分区、未知限额、首次缺用量与到期字段条件显示。账号面板无横向溢出。

复跑浏览器时先按上方方法准备 standalone 静态文件和一次性测试库。将 `NODE_PATH` 指向包含 `playwright-core` 的依赖目录，`CHROMIUM_PATH` 指向可运行的 Chromium，在仓库根执行 `node --import tsx packages/admin/scripts/verify-account-access.mjs`。脚本自启回环服务，在测试库创建临时账号与供应商，结束后随临时库清理。本轮未复跑模板导入及 New API 浏览器流程。真实授权和商业上游人工验收留 M8.7。

浏览器、回环夹具和管理端均已关闭。独立集群 `pg_ctl status` 返回 `no server running`，18486、18487、56486 回环端口重绑成功。回退可在单独的空测试库上使用基线 `ec986662` 复测，保留本地候选供复审。

### M8.3 第三轮审查返修（2026-12-30）

第四轮实现沿用上述候选与基线。修复前回环联测复现显式换证后资料超时、跨地址清单超时、临时 503 丢失轮换候选，订阅缺限额仍发布，以及钱包响应缺主体。普通并发测试首次未触发竞态，改用 PostgreSQL 行锁阻塞远端组后，旧绑定路径绕过锁的断言失败。

- `discovery-credentials.ts` 和 `discovery-service.ts` 在租约内暂存每次轮换的令牌。跨地址时将候选地址与令牌一同加密，以当前生效地址验证密文。失败保留原地址与授权，重试从暂存恢复；校验成功后按新地址重新加密并原子发布。界面在确认暂存后清空输入，提供无凭据重试。
- 对既有计划逐项检查 ID、到期时间以及每个已知周期和余量。Sub2API v0.2.32 汇总缺少明确的删除标记，旧计划缺失时会保留最后成功快照并提示数据不完整。此策略可能推迟显示真实退订后的新清单。
- `supplier-service.ts` 与账号发现服务在创建或绑定前按账号、远端组顺序加互斥锁，等待完成后重新核对关联。仅 Key 钱包返回脱敏 Key 指纹和未验证标记，四语界面展示别名、指纹、主体状态、数值、单位、来源与时间。

按上一节命令在新建 PostgreSQL 16.16 空库执行 53 项迁移和四文件回归，26/26 通过，零跳过。`account-access.integration.test.ts` 新增三项显式轮换和一项并发组绑定，校验并发重试与重放、刷新仅一次、跨地址恢复后再次同步、409 冲突、单行计数和别名引用。扩展原有用例，覆盖计划整体、周期限额和到期字段缺失。管理端类型检查、独立构建、14 个 TS/TSX 文件和浏览器脚本的 ESLint 通过。

Kettu 打开本地供应商页返回 200。`verify-account-access.mjs` 通过 Playwright Chromium 158 独立管理员登录，英日 1366、中韩 390 的 Sub2API 回环回归均通过。中文 390 额外核对钱包主体、单位、来源和成功时间，并提交显式授权、触发清单超时、点击重试，确认仅提交版本与请求 ID、刷新一次、恢复成功且暂存清空。New API 本轮覆盖接口联测，未复跑其页面或模板导入。真实平台与付费授权验收留 M8.7。

浏览器、夹具及测试管理端已关闭。独立库 `pg_ctl status` 返回 `no server running`，回环端口 18486、18487 和 56487 均重新绑定成功。

### M8.3 最终浏览器与数据库复验（2026-12-30）

在同一未提交候选（detached HEAD `ec986662`）使用 Node.js 24.24.0、全新隔离 PostgreSQL 16.16 和空库执行 53 项迁移。管理端类型检查、独立生产构建、14 个相关 TS/TSX 文件与浏览器脚本的定向 ESLint、`git diff --check` 均通过。`npm run test:docs` 使用只读官网目录 `aa757e4` 后 4/4 通过。四个管理端联测文件共 26/26 通过、零跳过，覆盖两平台仅 Key、成功授权、失效与重新授权、接口不支持、超时、缺页、并发刷新、重试回执、事务保留、凭据脱敏和 M8.2 多 Key/既有资源回归。

本轮首次 `npm run test:docs` 因未设置 `OCTAFUSE_WEBSITE_ROOT` 而无法找到官网模板，属于环境前置条件失败；设置只读目录后通过。另尝试本轮安装的 Playwright Chromium 启动复验，宿主缺少 `libglib-2.0.so.0`，浏览器进程未启动、未执行任何页面用例；当前无安装系统库权限。该环境失败不计为产品失败，改用 Kettu 内置浏览器完成以下实际交互，不声称自动化脚本已在本轮重跑。

Kettu 浏览器使用本轮一次性管理员自助登录进入管理台，实际打开供应商账号与分组页。桌面与 390px 移动宽度验证了手动、New API、Sub2API 三种账号入口，默认仅 Key 状态和未知账号余额，New API 用户 ID/个人令牌/scope/有效期提示，Sub2API 无个人 PAT 的普通用户访问令牌与刷新说明。移动宽度实际创建手动账号、手动分组、倍率未知和手动模型，未启用计数随创建更新；从计数打开原生分组弹窗，搜索命中、无匹配空态及关闭返回焦点路径可用。没有观察到面板横向溢出。真实授权提交、回退数据与并发状态沿用上面的隔离 PostgreSQL 回环联测，未在 Kettu 页面逐项重放；真实商业平台、付费调用、模板导入和生产升级仍留 M8.7。

本轮专用 PostgreSQL、管理端、目录空服务、浏览器页签与终端均已关闭。保留同一候选供交付，不推送、不部署、未接触现网。

## M6 第二阶段复验

2026-12-28，基线 `9254afa2`（PR #10），独立分支 `kettu/m6-remaining-acceptance`。Node.js 24.24.0、npm 11.21.3，PostgreSQL 16.16 隔离集群。自动化和管理页分别使用空库，均执行 51 项迁移。以下结果对应 [M6 验收行](ACCEPTANCE.md)。

### 代理与独立工具

- A15 在 [文本入口](../packages/proxy/src/routes/v1/moonlight-text.integration.test.ts)跑 Chat、Responses、Messages 三原生和六互转。每格各跑一次 JSON 和 SSE，记录真实回环 HTTP 路径、模型、工具参数和事件，核对日志输入 13（含缓存读 3）、输出 5、成本 0.30、用户扣费 0.80。Messages 原始非缓存输入为 10。
- [REST 与 MCP 联测](../packages/admin/lib/routes/admin/moonlight-tools.integration.test.ts)使用实际管理和代理 Hono 应用及 PostgreSQL，拦截对外 fetch。管理端配置搜索、同步并启用 MCP 工具，代理端验证 REST 成功、上游失败和无效 Key，MCP 初始化、列表、Key 调用与工具异常。OAuth 覆盖动态注册、PKCE、授权同意、换取、刷新、旧令牌失效、撤销和 REST 越权。五条日志中 REST 成功扣 0.012，MCP 两次成功各扣 0.03，两种上游失败扣零，用户实扣合计 0.072。首次断言遗漏日志模型的 `tool:` 前缀，核对实际数据后修正。
- A28 复现上一轮完成后紧邻续接偶发 400。Node HTTP 客户端经回环端口立即从 JSON 续接到 SSE，再从 SSE 续接到 JSON，客户端不等待记账。历史首次未命中时释放读事务，依次等待 10、25、50、100、200 毫秒，每次重新核对授权和历史。总等待最多 385 毫秒，另计查询时间。仍缺失、歧义或映射失效时返回 400，零出站。原目标故障时不改投其他目标。
- 三入口分别验证权限 403、无路由 404、能力不足 400、转换上游 400、原生上游 503 和连续 400 后的熔断响应。修复权限等错误体扁平和 Messages 熔断缺少外层类型。最初连续注入的 400 影响后续独立样本，现单独断言熔断时无新增调用，并在用例结束清理进程内熔断状态。
- 取消使用应用请求的 AbortSignal 与回环 HTTP 上游，预热本进程策略缓存。三个入口各跑 `drain`、`cancel` 两种策略和四个时机。响应头前取消并返回 503 时零扣费。注释心跳后、协议初始化后取消，继续读取模式按完整用量扣 0.80，立即取消模式零扣。业务内容后两者均扣 0.80。24 种组合均记录 cancelled、一次出站和一次结算。最初在客户端等待初始化帧导致首包超时，查明 MoonLight 在有候选时预读到业务事件，改在上游写出初始化帧后发出取消信号。另复验 A14、A25–A27、A32–A36 的主备、工具往返、图片生成与编辑、计费及无重放边界。

### 管理入口和页面

- A21、A22 在模型页手调 1.00 → 1.20，预览、勾选、应用并回读来源。分组页保存倍率 0.8 和开启保本，SQL 核对保存值。旧映射夹具在开启保本后因缺价返回 404，补充模拟上游独立基准后复测通过。管理 API 另以固定 OctaFuse、models.dev 响应测试选价和手调保护。浏览器回环 HTTP 目录地址被 URL 校验拒绝，页面验证使用手调来源。
- A23、A24 在 Kettu 桌面浏览器使用隔离测试管理员，用户详情登记 USD 10，到账 20、赠额 5、可用 25。供应商账号登记 CNY 500、到账 100。分析页核对两条流水及分币种净额。用户详情首次使用非 UUID 夹具返回 404，改用 UUID 后通过。管理联测覆盖时段查询、共享余额、模拟发现差额、资金成本、退款、作废与并发回执。外部在线目录、供应商实际账单、付款平台和付费模型未接入。部署、升级恢复及跨版本历史归 M7。

### 复验命令

在仓库根运行。将 `DATABASE_URL`、`MOONLIGHT_TEST_DATABASE_URL` 指向同一个专用 PostgreSQL 16 测试库，`OCTAFUSE_WEBSITE_ROOT` 指向只读的官网模板副本。工具联测临时更新系统配置，结束后恢复。页面验证另在独立库运行迁移，用临时本地启动夹具加载管理后台。

~~~bash
npm ci --ignore-scripts --prefer-offline --no-audit --no-fund
npm run build:node-index -w @octafuse/core
npm run db:migrate:pg
node_modules/.bin/tsx --test packages/proxy/src/routes/v1/moonlight-*.integration.test.ts
npm exec -w @octafuse/admin -- tsx --test lib/routes/admin/{moonlight-tools,moonlight-billing,group-routes}.integration.test.ts
GATEWAY_SMOKE_STRICT=1 npm run test:gateway:sql-storage-smoke
npm run typecheck
npm run lint -w @octafuse/admin
npm run test:unit
npm run test:docs
npm run build -w @octafuse/core
npm run build -w @octafuse/proxy
npm run verify:proxy-bundle
npm run build:docker -w @octafuse/admin
git diff --check
git diff --cached --check
~~~

全仓 2,819 项（含 Proxy 875、Admin 1,136）、单独重跑图文入口 79 项、管理入口 8 项、文档 4 项，均零失败、零跳过。差异与暂存区检查通过。严格 SQL 冒烟、全仓类型检查、Core、Proxy、Admin 独立构建与代理包校验通过。Admin ESLint 零错误，原有路由、模拟器、Worker 共 4 条警告。

## M6 第一阶段本地复验

基线 `4d911b91`，Node.js 24.24.0、隔离 PostgreSQL 16.16。`npm run db:migrate:pg` 从空库应用 49 项后追加 0050。`MOONLIGHT_TEST_DATABASE_URL` 指向该库。`npm exec -w @octafuse/admin -- tsx --test lib/routes/admin/moonlight-billing.integration.test.ts` 的 A21 管理入口使用模拟目录，验证来源、选价、并发版本保护与独立手调。`node_modules/.bin/tsx --test packages/proxy/src/routes/v1/moonlight-text.integration.test.ts` 通过 35 项，含 A14/A21 主备费用、历史与改绑。代理测试通过 SQL 设置本地价。

0051 在新库执行 51 项，重试跳过 51 项。`npm run test:db-scripts` 通过 47 项。上述管理端联测加入 A23/A24 后通过 2 项。两项资源经真实代理入口访问回环模拟上游，首批各耗 14，合计资金成本 ¥140、余 72。写入模拟发现快照 70，差异 −2。再付 ¥80 到账 8，两次并发消耗各折 ¥77。另验供应商退款、调账冲销、并发付款、回执冲突、赠额、退款余额不足回滚及重试、作废、分币种净额。未连接真实付款平台。

`node_modules/.bin/tsx --test packages/proxy/src/routes/v1/moonlight-*.integration.test.ts` 通过 65 项，零跳过。A27 六向工具往返对 JSON、SSE 及结果回填各注入一次 503，逐请求核对两次出站、一条结算。A28 使用原生 JSON 和 SSE 响应 ID 续接，加入高优先级资源后仍定位原目标，故障时无跨目标重放，轮换凭据后及未知 ID 零出站。依赖已落库的成功日志和结算，旧记录、显式 `store: false`、未完成记账或日志过期时无法定位。复跑 A32–A36 图像转换、拒绝边界、断流与保本。`GATEWAY_SMOKE_STRICT=1 npm run test:gateway:sql-storage-smoke` 验证并发扣费、幂等加额与跨池拆分。

全仓并跑首次在 A23/A24 暴露 PostgreSQL 死锁。结算持有用户行等候密钥，出站授权持有密钥等候用户。出站改为依次锁分组、用户、密钥与授权，保留出站前复核。新增 A24 锁屏障用例，在用户行被锁时验证结算事务可立即锁定密钥。全新库重跑图文 66 项与管理计费 2 项通过。

管理联测进一步使用同源控制台身份经 `POST /admin/keys` 签发，验证签发人与归属用户。原价和上游同名基准均为 14，管理 API 手调标准价到 1.20，倍率 0.8，真实代理入口关闭保本实扣 0.96、开启实扣 14，成本始终 14。严格 Node 冒烟在回环端口 26887、26889 使用临时身份，验证管理登录凭据鉴权、用户签发、授权清单、审计与 MCP 初始化。REST 计费、MCP 调用与 OAuth 链路另由现有测试覆盖。

终验通过全仓类型检查、2,805 项测试（零失败、零跳过，含 Proxy 862、Admin 1,135）、Core 与 Proxy 构建、代理包校验、Admin 独立构建及启动、严格 SQL 和 HTTP 冒烟、4 项文档检查与差异检查。变更的 Admin TypeScript 文件单独运行 ESLint 通过。首轮并发死锁和类型检查发现的可空字段问题均修复后重测。前端页面、外部付款及付费上游、线上发布和部署留待后续。

终验命令（仓库根，`DATABASE_URL` 和 `MOONLIGHT_TEST_DATABASE_URL` 均指定隔离库，`DATABASE_DRIVER=postgres`，`OCTAFUSE_WEBSITE_ROOT` 指向只读官网模板副本）。

```bash
npm run db:migrate:pg
npm run typecheck
npm run test:unit
npm run test:docs
npm run test:db-scripts
npm exec -w @octafuse/admin -- eslint lib/services/admin/moonlight-prices.ts lib/services/admin/moonlight-wallet.ts lib/routes/admin/moonlight.ts lib/routes/admin/moonlight-billing.integration.test.ts lib/routes/admin/supplier.integration.test.ts lib/admin-permissions.ts
npm run build -w @octafuse/core
npm run build -w @octafuse/proxy
npm run verify:proxy-bundle
NEXT_TELEMETRY_DISABLED=1 npm run build:docker -w @octafuse/admin
npm run verify:standalone -w @octafuse/admin
GATEWAY_SMOKE_STRICT=1 npm run test:gateway:sql-storage-smoke
GATEWAY_SMOKE_STRICT=1 npm run test:gateway:postgres-smoke
git diff --check 4d911b91
```

HTTP 冒烟前启动本地 Node 服务，并指定 `GATEWAY_BASE_URL`、`GATEWAY_MASTER_URL` 和隔离库的临时 `GATEWAY_MASTER_KEY`、`GATEWAY_API_KEY`。空库 51 项、重复运行跳过 51 项，另用 `migratePostgresThroughForTest` 建 0049 库，预置模型、旧现金记录和用户余额，正式 CLI 追加两项后原值均保留。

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

## M3 逐资源映射与模型目录

2026-12-27，M3 候选在 `v2/develop` 基线 `df5725c9` 上通过[第四轮终验](#m3-候选验收复测2026-12-27第四轮)及独立只读复核，进入 PR 交付。A04/A05 的 M3 范围已验收，包含逐资源映射、引用预览、模型目录关联、模拟上游出站及桌面和手机页面。隔离 PostgreSQL 16.16 验证了空库、重复迁移和合成 0047→0048 升级。真实历史 M2 数据库升级仍待实测。M4 分组路由双视角与调度单独验收。

### M3 实现与早期复验

2026-12-27 从合并后的 `v2/develop` `df5725c9` 干净工作区开始。沿用 PostgreSQL 0042 建立的映射表和 0046 资源外键。映射在供应商资源下配置，按网关模型、上游模型名和协议分别保存。停用保留行和路由引用，代理现有查询只纳入 `enabled` 映射。模型目录按站点与资源聚合关联摘要，只显示脱敏尾号。实现已通过独立只读复核；桌面/手机页面验收与完整候选兼容验收尚未完成，A04/A05 仍为部分完成。

- 新增映射读取、写入和停用管理 API。检查站点资源归属、网关模型存在性及写权限，修改写入管理员审计。读取返回引用该资源的启用网关分组。供应商页提供映射新增、重复项重启用及停用操作，模型页只显示关联摘要。
- 独立复核退回后修正三项一致性问题：模型详情现附加供应商资源摘要；映射候选和保存校验均以 `moonlight_gateway_models` 中启用记录为准，拒绝仅存在于全局目录的孤儿模型；引用预览按 `moonlight_group_models.gateway_model_id` 以及映射资源的启用组资源关联过滤，停用响应返回同一资源和模型的实际引用分组及数量。模型目录聚合也过滤已停用的 MoonLight 网关模型。
- `packages/admin/lib/routes/admin/supplier.integration.test.ts` 在隔离 PostgreSQL 16.16 上通过，覆盖目录有而 MoonLight 无的模型不可映射、映射候选、单资源多模型的不同分组引用、同模型跨资源但本资源未关联或关联停用时 GET/PATCH 均不误报、停用响应预览、模型列表与详情资源摘要、`/v1/models` 和 Chat 实际出站。Node.js 24.24.0；迁移 0042–0047 均从空库执行。尚未对 M2 库升级和桌面/移动页面执行验收。
- 全仓 `npm run typecheck` 通过；管理端单测 1,120 项通过、0 跳过、0 失败；`npm run build:docker -w @octafuse/admin` 通过。管理端 lint 0 错误、4 条既有警告。
- `OCTAFUSE_WEBSITE_ROOT=node_modules/.m1-r2/website npm run test:docs` 4 项通过；官网目录只读模板仓的 `git status` 为空。`git diff --check` 通过。
- 第二轮独立复核指出引用预览还需按映射资源本身过滤组关系。本轮 GET 与 PATCH 都通过 `moonlight_gateway_group_resources` 同时限定该资源和 `enabled`，测试补充同一网关模型映射到另一资源、另一资源未关联或停用组资源时两类响应均不报告该组。修正后隔离 PostgreSQL 16.16 供应商集成回归通过，全量管理端套件 1,120 项通过、0 跳过、0 失败；全仓类型检查、管理端 Docker 构建、lint（0 错误，4 条既有警告）和 4 项文档测试通过。
- 第三轮验收退回补齐无候选模型状态：供应商资源映射面板现在在启用网关模型列表为空时显示清晰提示，并链接到网关模型管理页，避免空选择器和无原因的禁用按钮。
- 本轮可用嵌入式 PostgreSQL 16.16，空库执行 0042–0047 后重跑管理端全量套件，1,120 项通过、0 跳过、0 失败；全仓类型检查、admin Docker 构建、lint（0 错误、4 条既有警告）、4 项文档测试和 `git diff --check` 通过。Node 管理端可启动并返回登录页（HTTP 200），但 Kettu 浏览器无法在不输入管理员凭据的情况下进入供应商页面，因此本轮未声称页面登录后的空状态已浏览器验收。隔离数据库将于本步骤结束前停止清理。

### M3 独立复核问题修复（2026-12-27）

独立复核指出 0048 回填的 `moonlight_gateway_models.name` 可能与其他既有自定义名称冲突，以及模型删除和并发映射写入可能导致外键级联静默删除映射。本轮修复并保留 M3 为 `v2/develop` 本地候选，未提交、推送或创建 PR。

- 迁移 0048 现在保留已存在网关模型行及其自定义名称；当待回填模型 ID 被其他行的名称占用时，为新目录模型分配稳定、唯一的带序号显示名称。目录模型 ID 保持不变，正常模型创建触发器使用同一命名分配逻辑。
- 新增 MoonLight 网关模型删除前引用保护触发器，映射写入事务在验证启用模型时锁定该模型行。并发映射和目录模型删除由 PostgreSQL 锁序列化；映射已提交时删除返回 409，删除先完成时映射请求返回 404。删除由映射或分组引用触发时数据库拒绝级联删除，服务层将约束错误转换为可理解的 409。
- `supplier.integration.test.ts` 新增 0048 迁移重放用例，制造旧自定义名称恰等于目录模型 ID 的冲突并验证两行名称保留/分配；新增真实并发锁回归，断言成功响应与最终数据库状态一致，未静默丢失映射。该集成测试还覆盖正常模型管理 API 创建后的候选、映射、`/v1/models` 和模拟 Chat 出站。
- 隔离 PostgreSQL 16.16 实际执行迁移 0001–0048；供应商集成文件两项通过。全量管理端套件第一次发现 `sub2api` 与 `discovery` 测试清理顺序依赖外键级联；改为先删除网关分组再移除网关模型后，管理端 1,121 项通过、0 跳过、0 失败。全仓 `npm run test:unit` 最终也通过，包含 Proxy 集成测试先清理资源、再删除模型的顺序修正。迁移冲突测试覆盖既有自定义名称和另一模型 ID 占用默认及首个带序号候选名称，目录模型 ID 仍保持可用。
- 本轮未实测历史真实 M2 数据库升级；此前合成兼容结构测试不等同于历史库升级。桌面/移动页面验收也未在本轮重做，A04/A05 仍按验收记录保持部分完成。
- 本轮最终检查通过全仓类型检查、管理端 Docker 构建、代理 bundle 构建与 `verify:proxy-bundle`、4 项文档测试和 `git diff --check`。管理端 lint 0 错误、4 条既有警告。

### M3 复核第五轮问题修复（2026-12-27）

第五轮独立复核指出命名检查和插入需要数据库级串行化，并要求将 0048 兼容验证放到正式迁移器的真实 0047 升级边界。本轮完成后仍保留本地 M3 候选，未提交、推送或创建 PR。

- `moonlight_catalog_model_name` 获取事务级 advisory lock `80480048`，把冲突查询与候选名称插入串行化；迁移回填和模型创建触发器都调用该函数。增加并发模型创建回归，外部事务先持有同一锁，两个会产生重叠候选名称的管理 API 创建请求保持等待，释放锁后均成功并产生三个互异名称，旧自定义名称不变。
- 迁移兼容回归现在创建独立临时 PostgreSQL 数据库，由正式 `migratePostgres` runner 应用到 `0047_moonlight_discovery.sql`，写入旧自定义名称与主目录 ID 冲突样本，再由同一正式 runner 应用剩余迁移。测试确认 `schema_migrations` 中有 48 项，旧自定义名称保留，两个主目录模型获得互异唯一名称，迁移后模型创建/删除触发器正常。此合成 0047→0048 升级不是历史真实 M2 库实测。
- 使用隔离 PostgreSQL 16.16 重跑全仓 `npm run test:unit`，通过；管理端 1,122 项通过、0 跳过、0 失败。全仓类型检查、4 项文档测试及 `git diff --check` 通过。管理端 lint 0 错误、4 条既有警告。

### M3 复核第六轮问题修复（2026-12-27）

复核指出正式迁移入口不应暴露迁移截止参数。本轮移除 `migratePostgres` 的连接串和截止参数，恢复为只从 `DATABASE_URL` 加载配置并执行所有待处理迁移。迁移执行内部实现移至 `postgres-runner.ts`，截止参数仅由未从 `@octafuse/core` 出口导出的 `postgres-test-runner.ts` 测试辅助器使用。隔离临时库回归先通过测试辅助器应用 0001–0047，再临时切换 `DATABASE_URL` 调用正常 `migratePostgres()`，确认正式入口执行第 48 项且 `schema_migrations` 登记 48 项；测试数据库会在结束时删除。这个样本仍是合成 0047→0048 升级，真实历史 M2 库升级仍未实测。全仓单测、类型检查、Admin Docker 构建、Proxy bundle、文档测试和 diff 检查均在本轮通过。

### M3 候选验收续验（2026-12-27，第一轮，已退回）

本次在合并后的主仓 HEAD `df5725c9` 检查 M3 本地改动。分支仍为 `v2/develop`，有 16 个已修改文件和 2 个新增文件，均为本地 M3 实现与四份记录文档；没有提交、推送或创建 PR。官网模板只读副本 Git 状态为空。

- Node.js `v24.24.0`、npm `11.21.3`。全仓类型检查、管理端 `build:docker`、代理 bundle 构建和 `verify:proxy-bundle` 均通过。管理端 ESLint 0 错误、4 条既有警告。设置 `OCTAFUSE_WEBSITE_ROOT=node_modules/.m1-r2/website` 后，全仓 `npm run test:unit` 通过；管理端套件报告 1,120 项中 1,116 通过、4 跳过、0 失败，文档测试 4 项通过。首次未设置目录的测试在官网模板查找处失败，按本机开发约定指定只读副本后重跑通过。
- 本次运行环境没有 PostgreSQL 16 的 `initdb`、`pg_ctl`、`psql`，也没有容器运行时或可用数据库监听，故没有在本次续验中重做空库迁移与 M2 升级库迁移，不能据此报告 A04/A05 的本轮隔离库验证完成。此前开发阶段报告的 PostgreSQL 集成通过记录保留为既有证据。
- 本次未能启动 Node + PostgreSQL 管理入口与代理入口，Kettu 桌面和手机端的映射编辑、模型详情、影响预览和空候选页面均未实测。静态检查发现候选模型数组为空时编辑器仍只渲染空的 `<select>`，未提供明确空状态说明，新增按钮保持禁用且没有原因提示；需补齐空候选体验并由浏览器复验。
- A04/A05 保持部分完成。M3 是经独立只读复核的本地未推送候选，目前不具备进入 PR 的验收结论。需要先解决空候选说明并在具备隔离 PostgreSQL 16 的环境完成新装、M2 升级、模拟上游、实际代理入口及桌面/移动浏览器验证。

### M3 候选验收复测（2026-12-27，第二轮）

本轮确认空候选修复已进入同一 M3 本地候选，工作树仍有 16 个已修改文件和 2 个新增文件，分支 `v2/develop`，HEAD `df5725c9`；没有提交、推送或创建 PR。Node.js `v24.24.0`、npm `11.21.3`。

- 映射编辑器在 API 没有启用 MoonLight 网关模型时显示解释提示和网关模型管理入口，不渲染空选择器或无原因的禁用按钮；en/zh/ja/ko 的文案键已同步。
- 使用嵌入式 PostgreSQL `16.16` 新装空库，迁移首次执行 47 项，二次执行跳过 47 项。另建 M2 兼容样本库，应用 M2 迁移集后写入合成站点、账号和资源，重跑迁移跳过 47 项，样本站点和资源各保留 1 行。M3 沿用 M2 已有结构，没有新增迁移。管理端全量套件在隔离 PostgreSQL 上通过 1,120 项，0 跳过、0 失败，含供应商映射管理与代理模拟上游出站集成。
- 全仓类型检查、管理端 `build:docker`、代理 bundle 构建与 `verify:proxy-bundle` 通过。全量文档测试 4 项通过，`git diff --check` 通过。lint 首次与其他大任务并行时进程被系统以 137 终止，本轮已改为串行重跑，结果见本节后的验收结论。官网目录模板使用只读副本。
- Node 管理端能在临时 PostgreSQL 上启动，宿主机 `curl` 对页面返回 HTTP 200。Kettu 浏览器的 `browser_navigate` 对 18788、18789 和 8789 均返回 `ERR_EMPTY_RESPONSE`，无法实际检查登录后的供应商映射、模型详情、影响预览和空候选页面。A04/A05 保持部分完成，桌面/移动 UI 实测是唯一尚未完成的候选验收项。独立复核通过和模拟上游的 API/代理集成测试保留为已有通过证据。
- 候选仍为本地未提交、未推送 M3，页面验收缺口关闭后才可决定进入 PR。没有部署、发版、付费上游调用或真实凭据使用。

### M3 候选验收复测（2026-12-27，第三轮）

本轮补完本地管理页面的 Kettu 浏览器实测。临时登录配置最初未向验收者提供可用凭据，页面出现登录失败；改为从隔离 PostgreSQL 签发仅本机短期会话后进入页面，没有修改认证实现，也未在聊天或浏览器工具中输入管理员密码。

- 桌面尺寸核对供应商编辑器的账号与资源标签、资源映射编辑器以及模型详情中的供应商/资源摘要。映射位于供应商资源侧，模型详情保留只读关联摘要。
- Kettu 手机视口 390 × 844 核对供应商资源和映射面板。映射卡显示网关模型、上游模型名、协议、启用状态和引用分组；页面文档宽度与 390px 视口一致，无横向溢出。
- 在隔离 PostgreSQL 16.16 合成数据中暂时停用唯一启用网关模型，手机映射面板显示“没有可映射的启用网关模型”及网关模型管理入口；恢复模型启用后重新打开面板，正常映射显示。
- 本轮未重做迁移或全套自动化。沿用上一轮已记录的空库迁移、集成套件、类型、构建、lint 和文档测试结果；历史 M2 数据库升级及真实外部上游验收仍未完成。
- 临时会话桥接、测试数据库及管理端进程在本轮结束时清理。候选仍为 `v2/develop` 上未提交 M3，本轮没有提交、推送、创建 PR、部署或发版，也未调用付费上游或使用真实凭据。

### M3 开发复核退回（模型目录集成）

独立复核发现常规模型管理只写 OctaFuse `models`，而供应商映射候选及 MoonLight 代理清单读取 `moonlight_gateway_models`，导致管理页刚创建或导入的模型不可映射。本轮在 M2 合并后的 `df5725c9` 上增量修正，候选仍在 `v2/develop` 本地工作区。

- 新增 PostgreSQL `0048_moonlight_model_catalog_sync.sql`。迁移把已有主模型以 `id` 登记为 MoonLight 网关模型，保留同 ID 已存在的 MoonLight 行和名称；主 `models` 表插入触发器为正常模型创建/目录导入登记候选，删除触发器移除未引用的网关模型。`DELETE /admin/models/:id` 另检查 MoonLight 资源映射和分组引用，存在引用时返回 409，避免静默清理。
- 扩展 `supplier.integration.test.ts` 经真实 `/admin/models` POST 创建新模型，核对自动登记、供应商资源映射候选与写入、管理模型详情关联、`moonlight_group_models` 分组引用、`/v1/models` 暴露和 Chat 请求发往模拟上游的上游模型名；停用映射后仍有分组引用时删除 API 返回 409。
- 嵌入式 PostgreSQL `16.16` 执行空库 48 个迁移；另建合成 M2 数据库，应用 0001–0047 后加入旧模型和既有 MoonLight 自定义行，再执行 0048，旧模型回填、既有名称保留、新增同步和无引用删除同步均通过。该样本不代表真实历史数据库升级验收。
- 隔离 PostgreSQL 上管理端全量单测 1,120 项通过、0 跳过、0 失败，含新增管理 API→映射→代理模拟出站联测。全仓类型检查通过。文档与完整 lint/build 检查待本轮收尾复跑。
- 更新 API 文档、Unreleased Changelog 和 A04/A05/PROGRESS 证据。A04/A05 仍部分完成，真实历史 M2 数据库升级仍待验收。本轮没有提交、推送、创建 PR、部署、发版或调用真实/付费上游。

### M3 候选验收复测（2026-12-27，第四轮）

本轮在 `v2/develop`、基线 HEAD `df5725c9` 的本地 M3 候选上收尾。工作树有 21 个修改文件和 5 个新增文件，涵盖 M3 实现、PostgreSQL 0048 及验收记录；未提交或推送，没有 PR。

- 使用嵌入式 PostgreSQL 16.16，正式迁移 CLI 从空库执行 48 项，复跑跳过 48 项。全仓 `npm run test:unit` 设置隔离 `MOONLIGHT_TEST_DATABASE_URL` 后通过；管理端 1,122 项通过、0 跳过、0 失败。包含 0047→0048 合成 M2 结构升级边界测试，由正式 runner 执行 0048，断言 48 项迁移登记、既有冲突自定义名称保留、模型候选唯一名称及后续触发器行为。没有可供本地恢复的真实历史 M2 数据库，实测使用迁移至 0047 的临时库和合成旧行。
- 全仓类型检查、管理端 `build:docker`、代理 bundle 和 `verify:proxy-bundle` 通过。文档测试 4 项通过，`git diff --check` 通过。管理端 lint 0 错误、4 条既有警告。
- 在 PostgreSQL 16.16 临时库及 Node 管理入口上使用隔离合成供应商/资源和短期本地会话。Kettu 浏览器桌面检查供应商资源映射面板、模型详情只读资源摘要；手机 `390 × 844` 检查映射表单、成功保存、映射卡及引用分组影响预览。暂时停用全部 MoonLight 网关模型后，空候选提示和“Open gateway models”链接可见；恢复候选后模型映射表单正常。手机页面文档宽度 390px，未横向溢出。浏览器只连接本地实例，没有触碰真实供应商凭据或上游。
- A04/A05 的 M3 目标已验收，验收表据此更新。M3 候选具备进入 PR 审查阶段的技术条件；本工作流只授权 M2 PR 外推，故 M3 仍本地未提交、未推送，不在本步创建 PR。其他真实上游授权、付费调用及生产部署没有纳入候选验收。临时 PostgreSQL 与 Node 进程已停止并清理，官网目录模板副本只读且 Git 状态干净。

### M4.1 分组路由编辑（2026-12-28）

本轮在 M3 合并基线的本地候选中实现分组路由整组编辑。新增 PostgreSQL 0049，保存显式的模型资源关系、模型级协议和粘性覆盖、层内策略及幂等回执，并以兼容视图读取旧组的组资源关系。管理 API 提供目录、整组 GET、一次建组配置 POST 和版本保护的整组 PUT。写入按 routes.read / routes.write 检查权限，使用请求 ID、操作人和规范化请求体防重放，整组替换在单事务中完成。编辑器支持模型与资源双视角、跨组候选、逐模型优先级、权重、空路由和回读失败保留草稿。

隔离 PostgreSQL 16.16 的新增管理集成测试覆盖无权限、无效候选不落库、并发请求重放、版本冲突、反向主备、空路由、旧数据兼容、停用恢复、级联删除和审计记录。新增测试与既有 MoonLight 管理入口测试共 5 项通过，管理端生产构建通过。尝试使用本地 Chromium 对 1366px 和 390px 页面执行双视角、焦点、草稿、断响应重试、空路由和补回操作时，浏览器二进制因运行镜像缺少 FontConfig 支持在页面加载前退出，因此本轮没有把该次浏览器尝试记为通过。代理的四种层内策略实际调度接入、协议联调、流式防重放、计费日志和完整端到端回归留给后续步骤。

独立复核退回后的修复续验覆盖 A17/A31 与代理配置快照。目录逐项回传协议端点能力来源，区分映射端点表、映射指定操作和协议默认推断，并标记映射不支持、端点未配置或可用。预览列出同协议/转换资源数、层策略和权重，按资源去重。动态策略展示候选及规则，不以录入顺序冒充出站预测；旧组加权策略使用共享 Core 计划器。编辑器保留列表搜索/滚动、模型筛选、操作和双视角状态，关闭再开保存草稿焦点。未知 POST 回执保留原 request_id，放弃后重载需单独确认。

Node 24 生产管理端在合成数据上用 Playwright Chromium 161 Headless Shell 实测通过，1366px 桌面与 390 × 844 窄屏均无横向溢出。覆盖新建、模型/资源双视角、优先级、窄屏键盘打开关闭及焦点、列表与模型搜索/操作恢复、草稿重开、提交成功但浏览器响应中断后同一 request_id 重试与回读、空路由保存和资源补回。先前同镜像 Sparticuz Chromium 缺 FontConfig 的尝试保留为历史，不能代表本轮 Playwright headless shell 结果。

隔离 PostgreSQL 16.16 的管理/API/代理集成在同一数据库中验证管理保存的双模型反向主备直接驱动代理，各自准确命中首选上游。并发屏障在聊天与 /v1/models 事务完成 Key/组读后提交新转换开关与空拓扑。两条在途读取均完成各自旧快照且聊天只访问旧候选；事务结束后的请求遵循新快照，空路由拒绝且零出站。并测试同站资源多模型多端点能力来源并确保预览候选按资源去重。新增管理 API 集成、编辑预览与已有管理入口共 5 项通过，Proxy 全套 852 项通过。Admin/Core/Proxy 类型检查、生产构建、lint（零错误、4 条既有警告）和 git diff --check 通过。

### M4.2–M4.4 调度与协议联调（2026-12-28）

在 M4.1 同一候选工作区继续实现。Core 的分组计划器消费每模型 `tier_strategies`，支持加权轮询逐请求游标、加权随机、稳定加权哈希和权重优先，并先按直接协议/可转换协议分带，再依次执行主备层与层内策略。轮询状态限定在代理进程、组、模型、协议/操作和策略版本内，内存保留最多 4,096 个活跃游标。请求入口及协议转换仍复用注册能力的端点解析、既有转换驱动、错误分类、流式及结算流水线。路线 trace 增加生效策略、继承来源、候选层级、权重和粘性匹配，结算 snapshot 仍按实际出站写入每次尝试与成本。

管理预览已改用同一 Core 协议分带和层策略排序函数，按实际操作过滤有效、已计价端点和组/模型设置，显示预览范围说明。轮询按资源返回确定性候选轮转序列但不推进线上游标，随机策略保留配置顺序。预览不会模拟瞬时健康、限流、上游错误或历史亲和胜出。

隔离 PostgreSQL 16.16 与回环 HTTP 模拟上游实测：

- A07/A08 使用代理真实 `/v1/chat/completions` 入口跑两轮加权轮询，三资源包括同站不同凭据的两把 Key，三把凭据每轮均各命中一次。稳定哈希资源输入反序后首选一致，另测权重优先、高权重优先、跨层粘性和组间隔离。Core 加权随机以固定种子采 4,000 次，3:1:1 首选分布在 57%–63% 容差。
- A25 Chat、Responses、Messages 三入口各自运行四种开关组合，单资源多个端点请求与 SSE 保持入口原协议并只发一个端点。Responses 四种组合另以三资源测协议优先、仅转换及关闭转换。六向文本转换均在既有真实代理夹具继续通过。
- A26/A29/A30 在两组共享映射资源下测试 Responses 优先、模型覆盖及恢复继承。原生资源失败后在允许范围内转换切换，成功端点恢复后返回原生协议优先。恢复粘性仍限所在组和模型。模型继承来源和 policy version 随 `route_trace.moonlight` 回读。
- A09/A26 文本与图片真实代理夹具合计 56 项通过，验证首事件前故障切换、首事件后不重放、客户端取消、耗尽不跨组、尝试次数及唯一结算。空路由无出站，保本开启先跳过未知成本资源，0.95 成本与 0.80 应扣按规则结算，失败切换累计实际上游成本而不重复用户扣款。
- 管理 API 整组事务与重放 PostgreSQL 隔离库集成 1 项通过，策略及预览单测通过 2 项。管理端 1,125 项中 1,118 项通过、7 项跳过；Core 714 项通过，Proxy 798 项通过、2 项跳过。Admin/Core/Proxy 类型检查与管理端生产构建通过，lint 零错误、4 条既有警告。

`npm run test:docs` 有 2 项通过，图片模型文档用例因当前主仓缺少 `octafuse-website/catalog/models/image-models` 模板失败。桌面/移动实际 Kettu 浏览器页面验收未在本步执行，交由独立复核步骤。隔离 PostgreSQL 和代理 HTTP mock 在本步结束清理，真实/付费供应商未访问。

#### Gemini 图片入口轮询复验

独立复核发现 Gemini 图片入口在识别请求和解析请求体后各推进一次轮询游标。隔离 PostgreSQL 16.16 中复现了两把同站等权凭据连续八次都出站到第二把。入口识别改用共享计划器的预览模式，解析请求体后的正式选路负责推进游标。

在回环 HTTP 模拟上游复跑真实代理入口。`generateContent` 和 `streamGenerateContent` 各发送四次请求，关闭粘性，两种入口各完成两轮 A → B。逐请求核对出站路径、凭据、返回内容、日志尝试数和结算记录，均只有一次实际上游调用。隔离库首次应用 49 项迁移，复跑全部跳过。Proxy 全套 853 项通过，零失败、零跳过。全仓类型检查、代理构建和 bundle 检查通过。

`git diff --check` 通过。文档测试 2 项通过，图片目录生成用例仍因缺少官网目录模板失败。

#### A17 返修后的同库复验

Node.js 24.24.0 与隔离 PostgreSQL 16.16 从空库应用 49 项迁移，重复运行全部跳过。使用同一隔离库复跑整组保存与回读、A17 中断与冲突恢复、管理保存后双模型主备出站，以及代理协议、粘性、保本、故障切换、流式防重放和结算。Gemini 普通与流式图片入口各按 A → B → A → B 出站，每个请求只有一次实际调用和一条结算记录。上游使用回环 HTTP 模拟服务。

管理端首次全量运行发现供应商映射并发用例在建映射成功时留下了可调用模型，影响后续模型清单的精确断言。并发结果断言后清除该用例的数据，保留原并发和模型清单断言。复跑 Admin 1,130 项、Proxy 853 项、Core 714 项均通过，零失败、零跳过。全仓类型检查、代理构建及 bundle 校验通过。文档检查从临时只读官网目录副本 `aa757e4` 读取模板，4 项通过。

### M3 交付复测（2026-12-27）

在独立工作树以 Node.js 24.24.0、npm 11.21.3、隔离 PostgreSQL 16.16、官网目录 `c65a788` 和回环 HTTP 模拟上游复跑。正式迁移从空库执行 48 项，复跑跳过 48 项。全仓 `npm run test:unit` 通过 2,775 项，零失败、零跳过，包含 1,122 项管理端和 849 项代理测试、合成 0047→0048 升级以及并发映射写入和模型删除回归。全仓类型检查、Core 和 Proxy 构建、Proxy bundle 校验、管理端 `build:docker`、4 项文档测试及差异检查通过。管理端 lint 串行运行，零错误，4 条既有警告。桌面及手机页面沿用第四轮终验证据。真实历史 M2 数据库升级仍待实测。

M4.1 第三轮 A17 保存冲突返修：新增结构化确认拒绝响应，带原 request_id 和错误代码。版本 CAS 冲突保留草稿、允许继续编辑，并可读取当前组配置摘要后确认以新版本为基准继续保存。未知回执仍锁定待核对状态，重试沿用原 request_id；另提供清楚标明风险的本地草稿放弃操作。新建同名冲突也有恢复出口。隔离 PostgreSQL 16.16 实测管理集成与预览 8 项通过，其中覆盖已提交 POST 响应丢失后同回执重放一次写入、未到服务端的 PUT 遇版本推进后返回确认 409 并比较/继续、新 POST 遇名称占用返回确认拒绝。Admin 类型检查通过。独立复核二轮提到的其他 A17/A31/快照与 Gemini 问题属于前序已完成记录，本轮保持并复用了这些实现。Kettu 内置浏览器在本隔离工作会话不可用，本轮未再做浏览器 UI 实测。

### M4.5 候选验收（2026-12-28）

验证工作区为 M3 合并基线 e70f91da 上的本地 M4 候选，Node.js 24.24.0。隔离 embedded PostgreSQL 16.16 新库执行迁移 49 项，重复运行跳过 49 项。隔离升级库先应用至 0048，再植入合成旧组、两项模型映射、同站三把资源 Key、用户授权、下游 Key 绑定和预算累计，随后正式执行 0049。升级后旧组策略及版本、两个模型继承出的有效资源关系和权重、映射、授权、下游组绑定及既有预算均一致保留。0049 重跑跳过 49 项。没有使用生产或真实历史数据库。

在隔离升级库运行 Node 管理端和 Proxy，HTTP 上游仅为回环模拟服务。1366 × 900 桌面页与 390 × 844 iPhone 13 视口由 Playwright Chromium 161 Headless Shell 逐项实测。桌面覆盖建组即配两模型、模型/资源双视角、跨组共享资源、模型内资源优先级与权重、拖放和 Alt+方向键排序、层间排序、四种层策略、粘性、协议预览、模型设置覆盖、POST 已提交后丢弃浏览器响应并以相同 request_id 重试以及数据库回读。手机覆盖搜索与关闭后焦点恢复、草稿重开、另一会话推进 policy_version 后真实 409 比较和确认继续、协议开关禁用/重启后保值、空路由保存重开与零代理出站、补回资源后真实调用。浏览器页面错误为 0，三张验收截图保存在本步骤临时隔离目录。

同一 PostgreSQL 库驱动实际 Proxy 请求核对旧兼容组出站和管理新建路由后的 Chat 首选资源与双模型反向路由。逐请求核对日志和结算各一行，测试模拟价结果为上游成本 0.004、用户扣费 0.008。两个模型清空最后资源后，代理 /v1/models 隐去模型，请求 404 且模拟上游计数不变；补回资源后恢复调用。文本请求协议四组合、六向转换、故障切换和流式/取消防重放由包级回归覆盖。Core 714、tool-engines 17、Proxy 853、Admin 1,130 项分别通过，零失败、零跳过。

全仓类型检查、Core 和 Proxy 构建、Proxy bundle 外部依赖校验、Admin Docker standalone 生产构建及隔离目录启动探针通过。Admin ESLint 零错误、4 条既有警告。设置 OCTAFUSE_WEBSITE_ROOT 指向本地只读官网目录副本后，文档测试 4 项通过。首次未设置该环境变量的单次运行失败只反映模板路径缺失。

发现全仓测试阻断：数据库脚本表注册守卫失败。PostgreSQL 0049 新建 moonlight_group_model_resources 和 moonlight_group_route_receipts，但 scripts/db/lib/migration-tables.ts 的 PostgreSQL-only 保留表清单漏掉两表，也未按外键依赖顺序加入。守卫明确拒绝测试，备份/差异/清理测试和标准全仓串行测试不能通过。需要在实现步骤补齐两表注册及依赖顺序，再运行回归。当前本地候选未通过完整验收。

Kettu built-in browser 在隔离 Bot 工作会话不可用，因此桌面/移动页面由 Playwright 本地 Chromium 实测。候选保留在原工作区，未推送、创建 PR、合并、部署、发版或调用付费上游。隔离 PostgreSQL、Node 管理端、Proxy 和 HTTP mock 已停止；官网模板只读副本及浏览器依赖仍在 /tmp/moonlight-m45.fpz4ht，未加入候选。

#### 0049 保留表登记复验

补齐 [D1 → PostgreSQL 迁移表注册表](../scripts/db/lib/migration-tables.ts)。逐模型资源表排在分组模型表和资源表之后，整组保存幂等回执表排在网关分组表之后。两表纳入目标库保留及清理守卫。[新增回归](../scripts/db/lib/migration-tables.test.ts)读取迁移定义，核对两表的外键和父表优先顺序。

Node.js 24.24.0、隔离 PostgreSQL 16.16 新库应用 49 项迁移。使用上轮的只读官网目录副本运行标准 `npm run test:unit`，2,790 项全部通过，零失败、零跳过。部署脚本 15 项、文档 4 项、数据库脚本 47 项、关键写入 10 项、Core 714 项、tool-engines 17 项、Proxy 853 项、Admin 1,130 项。单独运行 `npm run test:db-scripts` 同样通过 47 项。原验收记录中的全仓测试阻断已解除。

第四轮调度联调使用独立的回环 PostgreSQL 16.16 集群复验同一候选。空库应用 49 项迁移，重复迁移跳过 49 项。标准 `npm run test:unit` 再次通过 2,790 项，零失败、零跳过。其中 Gemini 普通和流式图片轮询、整组原子保存及 A17 回执中断用例均通过。全仓类型检查、代理构建与 bundle 校验通过。管理端 lint 零错误、4 条既有警告。

### M4.5 第二轮终验

本地候选基于 M3 合并提交 `e70f91da`。Node.js 24.24.0 和新建隔离 PostgreSQL 16.16 复跑空库迁移，首次应用 49 项，重复运行跳过 49 项。同一集群的独立升级库从 0048 样本执行 0049，应用 1 项，跳过 48 项。旧组策略版本、有效模型资源关系及权重、映射、授权、Key 绑定和既有预算均保持一致。升级库重跑跳过 49 项。

标准 `npm run test:unit` 通过 2,790 项，零失败、零跳过。数据库脚本 47 项包含 0049 两张 PostgreSQL-only 表的登记和父表顺序检查，第一轮阻断已解除。全仓类型检查、Core 和 Proxy 构建、Proxy bundle 校验、管理端 `build:docker` 和隔离目录 `verify:standalone` 通过。严格 `test:gateway:postgres-smoke` 通过健康检查、管理读取、Key 创建和审计、模型清单与用户清理。管理端 lint 零错误、4 条既有警告。使用只读官网目录模板 `aa757e4`，文档测试 4 项通过。`git diff --check` 通过。

使用本轮生产构建复跑 Node 管理端、代理进程与回环模拟上游。在隔离升级库由网页保存反向主备，代理验证两个模型分别首选不同资源。旧组经兼容视图正常出站。每次成功请求记录一次出站、一次结算，模拟上游成本 0.004、用户扣费 0.008。清空其中一个模型的资源后重新打开，仍可编辑且 Key 绑定保持，`/v1/models` 隐去模型，调用返回 404 且零出站。补回后代理恢复。隔离库回归还覆盖三种文本入口协议开关矩阵、六向转换、层内分配、组间粘性隔离、缺价预检和保本、故障切换、首业务事件后及客户端取消后不重放。

Kettu 内置浏览器在隔离工作会话返回不可用。以 Playwright Chromium 161 正式渲染 1366 × 900 桌面及 390 × 844 iPhone 视口，两种视口均无横向溢出或页面脚本错误。桌面复验双视角、跨组引用、拖放与键盘调序、四策略、权重、粘性、协议覆盖和同请求 ID 的断响应重试。窄屏复验草稿、焦点和筛选恢复、并发版本 409 比较与继续保存、关闭转换置灰保值、空路由补回。在同站不同资源的预览中另核对映射端点清单、显式操作、协议默认推断及未知状态。同资源两个端点仍只计一个候选。

M4 本地候选验收通过。真实历史数据库、真实供应商及部署验收仍按后续里程碑执行。本次交付保留在 M3 基线以上的本地工作树。

### M5 用户与 Key 授权返修记录

基线为 2040436b。两条下游 Key 管理签发路径都经同一服务，所有非 PostgreSQL 签发失败关闭。每把新 Key 必须绑定当前用户已授权且存在的网关组。系统默认组优先、唯一授权组次之的选择现在由服务端处理，缺省组且有多个授权组时拒绝签发；表单仍提供相同预选。管理员首次创建内部用户可一次性保存初始多组授权，详情页可以增删授权。撤权和删组仅解绑已有 Key，Key、签发人、密钥值和审计/计费历史保留；重新授权和同名组重建不恢复旧绑定。

外部用户建档在 MOONLIGHT_EXTERNAL_USERS_ENABLED 未明确设为 true 时关闭。通用 Key 签发外部身份模式只解析已存在的 external_system + external_user_id 用户，不创建用户，且 user_id 与外部字段不能混用。

Node.js 24.24.0、隔离 PostgreSQL 16.16、空库应用正式迁移 CLI 的 49 项迁移。管理 MoonLight HTTP 集成测试覆盖创建用户时的多组授权、两条实际 Key 签发路径、无组/无授权拒绝、Key 模型访问策略、撤权/重授权/删除与同名重建。屏障并发用例持有撤权事务后启动 Key 签发，确认签发等待撤权提交后返回拒绝且不留下 Key 或 key_created 审计。该集成文件测试 2 项通过。

代理 PostgreSQL + 本地 HTTP mock 实测中，A11 三种 Key 策略的模型列表与模型 D 加入前后调用候选一致；A12 覆盖主 ID、别名、冒号 ID、Chat、Responses、Messages 和非空但全失效的 allowlist。拒绝请求返回 request ID 并落零费用 error request log，无 settlement，mock 出站计数和用户扣费均为零。A13 在先建立 sticky 后收紧 Key 白名单及撤权，旧 sticky 请求被拒并可按 gateway.scope_denied 查询。另用 mock 上游屏障验证撤权前在途请求可结束，撤权后新请求被拒并无结算。A20 实测同一资源由两个授权组共用，映射改名更新真实上游模型名，删除映射后从第二组目录移除并拒绝调用，重建映射后模型列表和真实调用恢复。代理文本集成文件全 33 项通过，代理 workspace 全量单测及 PostgreSQL 联测 857 项通过。

管理员完整单测 1,133 项通过，MoonLight 管理 HTTP 集成含真实用户创建、授权编辑、两条签发路径、撤权和签发屏障并发。代理 workspace 单测及 PostgreSQL 联测 857 项通过。全仓类型检查、Core、工具引擎、部署脚本、数据库脚本、关键写入测试、Admin lint（0 错误、4 条既有警告）、Admin docker 构建、proxy 构建与 bundle 检查通过。`git diff --check` 通过。`npm run test:docs` 有 2 项通过，图像模型文档测试因项目上级目录缺少 octafuse-website 模板失败。

此前代理屏障测试允许已准入请求在撤权提交后仍继续出站，该语义不满足 M5 要求，本轮已替换测试并新增实际出站前的 grant 锁门禁。新屏障用例在撤权事务删除 grant 后保持未提交，再发起代理请求，等待代理最终 `FOR KEY SHARE` 查询确实阻塞，撤权提交后要求其以 `gateway.scope_denied` 结束且零出站、零结算。本轮环境没有 PostgreSQL 16 服务，新用例尚未运行，当前不能将该并发边界标为通过。

仍未实测 Kettu 浏览器内管理员桌面及窄屏交互。`npm run test:docs` 中图像模型文档测试因项目上级目录缺少 octafuse-website 模板未通过，模板相关结果保持未验证。以上上轮集成通过结果不代表本轮新变更已通过。

#### 第三轮返修续验状态

本轮针对第二轮复核修复了签发缺省分组的服务端默认/唯一组选择、建档初始授权的 PostgreSQL 单事务写入、签发和撤权共用的用户 advisory lock，以及代理实际出站前对 Key、用户、组和 grant 的最新权限锁检查。A12 集成用例扩为三种文本协议、多种主 ID/别名/冒号后缀，并保留其它可用模型、验证全失效非空 allowlist 的零出站和零费用。管理 HTTP 用例补了授权编辑增删回读和建档/删组屏障；A20 同名重建保持解绑已有管理用例，但真实同步入口改名和未匹配模型提示仍未覆盖。

当前 Node.js 24.24.0 全仓类型检查通过。Admin 单测 1,130 项中 1,122 通过、8 跳过、0 失败；Proxy 单测 798 项中 796 通过、2 跳过、0 失败；Core 714、工具引擎 17、部署脚本 15、数据库脚本 47、关键写入 11 项全部通过。Admin lint 0 错误、4 条既有警告；Admin `build:docker`、Proxy build 和 bundle 校验通过，`git diff --check` 通过。`npm run test:docs` 中 2 项通过，图像模型文档测试因缺少上级 `octafuse-website` 模板失败。此工作会话没有可用的 PostgreSQL 16 服务、`docker`、`initdb`、`pg_ctl` 或 `postgres` 可执行程序，本轮新增的 PostgreSQL 管理和代理屏障用例因缺少 `MOONLIGHT_TEST_DATABASE_URL` 而跳过；不能声称 A10/A11/A12/A13/A17/A18 已通过本轮复测，A20 保持部分完成。管理浏览器桌面/窄屏交互也未实测。尚未提交、推送、部署或发布。

#### M5 第四轮返修与 PostgreSQL 联测

本轮在 2040436b 主仓未提交候选上完成复核返修。共享 failover dispatch 门禁被抽为共用函数，文本、图片生成和图片编辑均在实际上游出站前串行化检查 Key、用户、授权和组状态。撤权事务使用相同用户 advisory lock；最终门禁对 Key、用户和 grant 取 share lock，对组取 key-share lock，允许 M4 路由策略的非键更新继续进行。图片生成与编辑分别增加撤权屏障实测。A12 独立 fixture 保持 allowlist 非空、移除唯一允许目标的组有效路由，同时保留另一个可路由模型，实测三种文本协议主 ID、内部 ID、别名、冒号后缀和受限列表参数。

隔离环境使用 Node.js 24.24.0 和嵌入式 PostgreSQL 16.16，回环端口 55432，空库正式迁移 CLI 首次应用 49 项。Admin 全量测试 1,133/1,133 通过，Proxy 全量单测与 PostgreSQL/mock 联测 858/858 通过，Core 714/714、工具引擎 17/17、部署脚本 15/15、数据库脚本 47/47、关键写入 11/11 通过。管理用户 + 初始授权事务和用户授权 API 用例实测通过。文本、图片生成、图片编辑在撤权屏障提交后均拒绝，逐条确认 mock 上游出站 0、charged_cost 0、账户余额不变、settlement 0、请求日志原因可查。

A17 的授权 HTTP API 保存、撤销、重复提交、非法组失败后回读已联测通过；桌面和窄屏浏览器 UI 仍未实测，因此 A17 M5 界面不记为通过。A20 继续标记部分完成，尚缺真实同步入口的模型/映射改名更新、未匹配模型失效提示以及同步、重授权与代理同库闭环。外部身份功能仍默认关闭，启用后的外部身份跨来源流程未覆盖。

此前第四轮记录中“当前没有 PostgreSQL”及“并发用例未运行”的状态已由本节实际 PostgreSQL 复测取代。未提交、推送、部署或发布，未使用真实付费上游。

#### M5 Gemini 原生图片门禁补充复验

补充发现 Gemini 原生图片转发绕过了通用文本 pipeline，也未接 OpenAI 图片路由上的 dispatch 门禁。现已在 `proxyGeminiImagePassthrough` 共用 failover dispatch 前接入同一授权门禁，撤权失败时写入带 request ID、零 charged_cost 的 scope-denied 日志并返回 403。隔离 PostgreSQL 16 + mock 屏障实测 Gemini 图片请求等待撤权提交，随后拒绝，出站 0、settlement 0、扣费 0。图片集成文件 29/29 通过，全仓 `npm run test:unit` 2,799 项通过，文档测试 4/4 通过。全仓类型检查通过，Admin lint 0 错误、4 条既有警告，Proxy build、bundle 校验、Admin `build:docker` 和 `git diff --check` 通过。

A17 仍仅标记授权 HTTP API 联测通过，桌面和窄屏浏览器界面状态未实测。A20 仍为部分完成，缺真实同步入口改名/更新、未匹配模型失效提示及同步、重授权和代理的同库闭环。外部身份启用后的跨来源流程未覆盖。

#### M5 第五轮返修与空库复测

本轮修复了代理首次模型出站边界与已有 Key 管理页面缺口。MoonLight dispatch 授权事务保持到驱动完成凭据解析并收到上游响应头，对 Key、用户、授权和启用组加 share 锁。PG 屏障用例验证在首次模型 HTTP 出站前撤权或停组提交时请求拒绝，零上游出站、零 charged_cost、零 settlement，并写入可查的 scope-denied 请求日志。已开始模型 HTTP 请求后由调用完成。

管理端全局 Key 页和用户详情页均可读取并编辑已有 Key 的组绑定、all / allowlist / denylist 与模型 ID。撤权后的未绑定 Key 可从已授权组中显式选组恢复，GET access 查询使用 user_keys.read。Admin HTTP 联测保留授权保存、撤权、重复提交、非法组失败回读和用户建档事务用例。

A11 对三把策略不同的 Key 在 D 加入前后逐项调用 A/B/C/D，并核对清单、拒绝费用与 mock 上游目标；只改 allowlist 后另两把 Key 的实际调用和清单再次保持不变。A12 对非空但全失效 allowlist 且组中仍有另一可路由模型的 fixture 逐协议覆盖主 ID、内部 ID、别名、冒号后缀及受限列表参数。403 策略拒绝都带 request ID、零费用错误日志和无 settlement。目录未匹配的 404 若未生成请求日志，则以逐项出站计数和账户余额不变作为拒绝证据。

验证使用 Node.js 24.24.0、隔离 PostgreSQL 16.16 新建空库和本地 HTTP mock。正式迁移 CLI 首次执行 49 项。全仓 npm run test:unit 通过 2,801 项，其中 Proxy 860、Admin 1,133、Core 714、工具引擎 17、部署 15、数据库脚本 47、关键写入 11、文档 4，零失败零跳过。全仓类型检查、Admin build:docker、Proxy build 与 bundle 校验、Admin lint 零错误且有 4 条既有警告、git diff --check 通过。

Kettu browser 工具报告当前工作会话不来自桌面客户端，浏览器不可用。A17 桌面与窄屏 checkbox 保存交互未实测，因此 A17 M5 页面仍未验收。A20 仍为部分完成。尚未通过真实 discovery 同步入口验证模型和映射改名更新、未匹配模型失效提示，以及同步、重授权与代理的同库调用闭环。外部身份启用后的跨来源流程仍未覆盖。未提交、推送、部署、发布或使用真实付费上游。

#### M5 第六轮 A20 同库返修与复测

通过 discovery.integration.test.ts 调用实际管理同步入口。上游从 auto-model 改为 renamed-model 后，旧项标记移除，新项进入 unmatched_model_ids。仅有 providers.read 的账号看不到该字段。禁用旧映射后，Key 编辑预览和 /v1/models 均为空，Chat 返回 404，mock 零新增出站。通过管理 API 在同一资源新增映射后，未匹配提示解除，网关模型 ID 与资源别名保持稳定，真实代理 Chat 以 renamed-model 出站。有效关系包含两个网关组和一个去重资源。同一把 Key 撤权再授权后目录为空，调用 403 且零新增出站。显式重绑后目录与调用恢复。

本轮在 Node.js 24.24.0、隔离 PostgreSQL 16.16 新建空库首次执行正式迁移 49 项。全仓 `npm run test:unit` 通过 2,801 项，零失败、零跳过，其中 Proxy 860、Admin 1,133、Core 714、工具引擎 17、部署 15、数据库脚本 47、关键写入 11、文档 4。全仓类型检查、Admin `build:docker`、Proxy build 和 bundle 校验通过。Admin lint 串行运行通过，0 错误、4 条既有警告。`git diff --check` 通过。并行 lint 曾被系统以 137 终止，串行复跑后通过。

Kettu 内置浏览器使用本轮 Admin 构建和隔离 PostgreSQL，通过临时回环夹具提供测试控制台身份。用户、Key、分组和授权读写经 createAdminApp 实际路由，登录表单认证未纳入这次页面测试。桌面 1280 像素宽勾选 Alpha，刷新后在旧 Key 中选择该组并保存白名单。窄屏 390 像素宽增加 Beta，并将同一把 Key 从 Alpha 切换到 Beta。两种宽度都验证了撤权后绑定为空，重授后仍显示 Unbound group，显式重绑并选择全部允许，再切换到排除模式后原模型 ID 仍在。刷新重开编辑器和数据库均回读到排除模式及原清单。两种宽度都显示 No available models 和逐项 Currently unavailable，页面文档宽度等于视口宽度。供应商发现列表的未匹配数据由管理 API 断言，浏览器实测覆盖用户详情的 Key 编辑器。外部身份启用后的跨来源流程未覆盖。本轮结果由实现方执行，独立复核另行记录。

## M5 用户与密钥授权终验

2026-12-28 本地和远端 `v2/develop` 均为 M4 合并提交 `2040436b`。候选保留在主仓本地。使用 Node.js 24.24.0、隔离 PostgreSQL 16.16、独立 Node 管理端和代理、回环 HTTP 模拟上游。

- **安装与升级**。正式迁移 CLI 空库应用 49 项。M4 与 M5 的 PostgreSQL 迁移相同。另在 0049 库预置一个用户、一条授权和两把密钥（已绑定黑名单、未绑定），复跑跳过 49 项。逐列差集为零，授权仍在。已绑定旧密钥列出四个模型，Chat 200，写入结算。升级仅覆盖合成样本。
- **A10、A17**。通过 `/api/auth/login` 创建隔离会话。管理 API 验证两个来源共用邮箱与外部 ID 时，建档幂等且用户独立，授权组、归属和 `key_created` 签发人正确。默认关闭、未建档、混用身份、未授权组均返回 400。当前会话无 Kettu 桌面连接，使用 Playwright 驱动 Chromium 161。1280 和 390 像素宽均实测建档预选、多组授权、刷新、两处发放、撤权重授、未绑定保存禁用、换组及三种策略切换，清单和失效提示保留。初次启动缺少品牌图标，按独立包布局复制静态资源并重启后完整复跑通过。
- **A11、A12、A18**。独立 HTTP 矩阵共 43 次模型请求。D 映射启用前后分别比较三种密钥的列表和实际出站。白名单唯一目标失效后保留 B/C/D，Chat、Responses、Messages 分别请求含冒号的调用名、内部 ID 和跨组后缀。撤权重授及 SQL 删组后经管理 API 同名重建、重授，均验证空目录和拒绝。16 次成功都命中预期模拟模型，27 次拒绝逐请求确认零出站、零扣费、零新增结算。403 按请求 ID 核对日志，目录未命中可返回 404。
- **A13、A20**。全仓测试重跑签发及文本、图片代理并发屏障。撤权先提交时拒绝，已出站时撤权等到响应头。已建立的粘性无法绕过撤权或收紧清单。发现同步、映射与代理同库联测验证两组一资源、改名、别名、未匹配项和显式重绑。另在临时测试副本为映射停用 404、重授未绑 403 增加逐请求断言，模拟出站、两类余额、费用与结算计数均无增量。
- **工程检查**。首次全仓测试因官网模板缺失中止，设置 `OCTAFUSE_WEBSITE_ROOT` 指向已有只读副本后 `npm run test:unit` 通过 2,801 项，零失败零跳过，含 Proxy 860 和 Admin 1,133。全仓类型、Core 与 Proxy 构建、代理打包校验、Admin `build:docker` 和 `verify:standalone` 通过，Admin lint 零错误、4 条既有警告。严格管理写入冒烟首次因沿用外部自动建档收到 400，改用内部用户与专用授权组后首次建组及复用组均通过。严格 SQL 并发计费、钱包幂等与跨池扣费通过。冒烟脚本单独执行 TypeScript 检查通过，文档测试 4 项及 `git diff --check` 通过。

未覆盖真实外部系统、生产库迁移和异库恢复、登录表单、删组页面及供应商未匹配提示的浏览器交互。外部身份跨来源已通过本地管理 HTTP 验证。

## M7 候选终验（2026-12-28）

`kettu/moonlight-m7-2` 与原候选 `kettu/m7-install-upgrade-recovery` 共用基线 `c2a4c0c8`。审查修订后以新的 Admin standalone 和隔离页面库复跑 A01、A17。[浏览器断言摘录](M7-BROWSER.md)保留两种屏宽的输出及管理端写入记录。本轮在独立工作树重新构建 Core、Proxy 与 Admin，使用 Node.js 24.24.0、PostgreSQL 16.16、Playwright Chromium 161.0.8219.4。测试库和页面库分别从空库执行 51 项迁移。

### A01 供应商页面

[A01 和 A17 的独立复跑步骤](M7-BROWSER.md)使用仓库内的 Playwright 脚本和单个合成模板。复跑时 1280 × 900 与 390 × 844 的建站、导入、差异同步及授权失败重试均通过。桌面端核对两次 POST 共用请求 ID 和一条回执，窄屏核对版本冲突、草稿、焦点、筛选和刷新恢复，长列表滚动位置保持 2443 像素。下列完整目录记录使用原始快照。

将目录快照通过回环 HTTPS 提供给 Admin。运行 `npm run build:docker -w @octafuse/admin`，将 `.next/static` 与 `public` 复制到 standalone 的管理包对应目录。设置回环 `HOSTNAME`、独立 `PORT` 和隔离数据库，运行 `node packages/admin/node-server.mjs`。通过 `/api/auth/login` 登录临时测试管理员。代理和模拟上游各自监听回环端口。浏览器补齐 NSS 所需的 `libsqlite3.so.0`。

1. 逐一核对 M1 快照的 93 个模板名，当前目录包含全部 93 项，另有 GreenPT、Logits、Ant Ling。导入目录接口的 96 组端点与当前快照逐项一致。
2. 在 1280 × 900 和 390 × 844 分别打开供应商页，手动创建自定义站点，只填回环 OpenAI 地址，列表回读为停用。搜索并导入 DeepSeek，在数据库核对 Chat、Responses 和 Anthropic 的预填地址。
3. 用 SQL 为导入项准备两个协议的本地差异、名称、备注和停用状态。在同步弹窗选择 OpenAI「采用官方」、Anthropic「保留当前」，确认同步。两种宽度均收到应用成功响应，刷新后接口和数据库端点一致，名称、备注和停用状态保留。仅使用模板数据。

### A17 保存和恢复

- **桌面路由**　在添加模型下拉框选择两个测试模型，编排三项资源并保存。服务端 POST 已返回 201 时由 Playwright 丢弃响应。界面锁定编辑，点击「重试并核对」后两次 POST 共用一个 `request_id`。回读只有一个同名组、一条回执，资源、优先级和权重匹配。
- **窄屏路由**　在 390 × 844 编辑说明、模型筛选和预览操作，保留草稿关闭后焦点返回列表原行，重开后焦点返回说明。另用 32 组长列表核对筛选和滚动位置，关闭前后均为 2443 像素。刷新后自动打开草稿。另一会话先保存后，本页 PUT 收到 409，草稿仍可编辑。读取当前版本、比较并明确确认后保存，说明与版本回读正确。清空资源并重开后请求 404、零出站，补回资源后同一密钥请求成功，回环上游一次、结算一次。
- **用户分组授权**　在 1280 和 390 像素分别用独立用户进入 API Keys 页。第一组授权返回 201，第二组由浏览器注入 503。第一项保持勾选，第二项未勾选，库内一条授权。仅重试第二项后返回 201，库内两条授权，刷新后两项均勾选。

### 恢复、回归与部署边界

在仓库根目录准备 Node.js 24、可建库的专用回环 PostgreSQL、同版本 pg_dump 与 pg_restore。将 MOONLIGHT_TEST_DATABASE_URL 设为该实例带显式用户的连接串，先构建正式服务。脚本自动分配回环端口、生成临时身份，结束时关闭进程并清理两个测试库。

```bash
npm run build -w @octafuse/core
npm run build -w @octafuse/proxy
npm run build:docker -w @octafuse/admin
cp -R packages/admin/public packages/admin/.next/standalone/packages/admin/
cp -R packages/admin/.next/static packages/admin/.next/standalone/packages/admin/.next/
npx tsx scripts/smoke/test-moonlight-recovery.ts
```

[恢复脚本](../scripts/smoke/test-moonlight-recovery.ts)从 0049 升至 0051 核对 43 个关系，迁移重试、异库恢复、恢复后重试和源库隔离分别核对 46 个关系。恢复库启动 Admin standalone 和[正式 Proxy 的回环 HTTP 入口](../scripts/smoke/moonlight-recovery-proxy.mjs)。Admin 登录与组路由回读均返回 200，模型和资源匹配。恢复密钥请求 /v1/chat/completions 返回 200，模拟上游核对资源凭据和映射模型，收到一次请求。按同一请求 ID 联查成功日志、结算和供应商用量，用户扣费 0.80、上游成本 0.30。累计 3 笔、扣费 2.40，供应商余额 99.40。

设置 `OCTAFUSE_WEBSITE_ROOT` 和独立测试库后，`npm run test:unit` 通过 2,821 项，零跳过。供应商与分组路由 13 项通过。充值与用量共用同一计费单位，删除返回 409 后余额为 99，按流水 ID 核对充值 100 和用量 −1。其余外键与唯一约束错误原样抛出。`npm run typecheck`、`npm run verify:proxy-bundle`、`npm run test:docs` 和 `git diff --check` 通过。原始日志与截图仅保留在本地。

### I1 默认部署与容器验收

以下为修订前候选的 CI 记录。GitHub Actions 在 [PR #12 的 Docker Compose Smoke 运行](https://github.com/uio-o/MoonLight/actions/runs/52370965027)中完成容器验收。两个作业均检出合并预览 `f328d3a0`，其文件树与候选 `f94fd485` 一致。

`typecheck-admin` 通过依赖审计、类型检查、单元测试与关键写入契约、管理端静态检查、Core 和 Proxy 构建及代理产物校验。该作业跳过的 14 项数据库集成测试已在本地隔离 PostgreSQL 全量回归中通过。

`smoke-node-pg` 用 Compose 构建迁移、Proxy 和 Admin 镜像。PostgreSQL 就绪后执行 51 项迁移，零跳过。Proxy 的 `/health` 与 Admin 的 `/` 均通过健康检查。严格模式开启（`GATEWAY_SMOKE_STRICT=1`），管理端与写入检查均启用。鉴权、管理写入、审计日志、并发扣费、跨池扣费和钱包发放幂等均通过，随后清理容器、网络及测试卷。

真实商业上游、实际成图与扣费、生产升级、跨主机备份和发布未实测。

## M8.2 本地复验

2026-12-30，基线 `fc735e0c`，Node.js 24.24.0、隔离 PostgreSQL 16.16。[恢复脚本](../scripts/smoke/test-moonlight-recovery.ts)从 0049 升至 0052，用 `pg_dump` 备份并用 `pg_restore` 恢复到新库。两库重跑各跳过 52 项迁移，恢复和源库隔离检查均匹配 46 个关系。恢复密钥请求 `/v1/chat/completions` 返回 200，回环模拟上游仅收到一次请求。按请求 ID 核对日志、结算与钱包用量，用户扣费 0.80，上游成本 0.30。

Playwright 使用 Chromium 161、管理端 standalone 和同次构建的静态资源。在 1280 和 390 像素宽度从供应商卡片进入上游 Key 管理（Upstream key management），分别新增两把 Key，验证改名、取消换密钥、实际替换、重复凭据 409、映射刷新回读和旧资源归属，均通过且无横向溢出。中、英、日、韩四种语言均验证账号发现和钱包的错误提示与重试。浏览器模拟读取失败和发现同步异常，钱包流水号冲突由隔离库实际触发，修正后保存成功。全程使用合成数据，未接入真实供应商。

## M8.3.1 管理端与数据库验收返修（2026-12-31）

在候选分支 `kettu/m8-3-1`、基线 `ec986662` 上处理管理端与数据库验收提出的三项阻塞。保留 M8.3 既有候选和 M8.3.1 授权交互，工作树仍未暂存、提交或推送。

- PostgreSQL 0053 去除上游组指向发现项的外键，改为发现项可选地指向同账号的本地组。删除本地组时仅清理反向关联，不删除已同步的 Key 资源。保留账号/组复合归属和发现项类型检查。迁移注册顺序测试检查新方向，账号访问联测覆盖重复绑定、归属限制和删除行为。
- Admin 计费以及 Proxy 图片、文本集成测试 teardown 在删除供应商前先删除测试创建的资源和账号，生产迁移 0052 的引用保护未改变。
- 更新生产锁定依赖 `ws` 至 8.23.4，并将生产依赖树中的 `glob` 覆盖至 15.0.20，更新 package-lock。生产依赖审计及 `npm ls glob ws --omit=dev` 检查通过。

验证环境为 Node.js 24.24.0 和隔离 PostgreSQL 16.16。空库正式迁移应用 53 项，重复执行 0 应用、53 跳过；由含 0052 数据的样本库升级仅应用 0053，回读确认既有授权账号地址、身份、快照、别名和模型映射保留，仅 Key 账号未被误绑定，错误账号关联和非组发现项关联被数据库拒绝，删除本地组后发现项关联清空而 Key 资源绑定仍在。`npm run test:db-scripts` 为 48/48。配置隔离 PostgreSQL 和文档模板后的 `npm run test:unit` 全仓通过，Admin 1168/1168、Proxy 875/875、Core 714/714、tool-engines 17/17，零失败零跳过。全仓 `npm run typecheck`、Admin lint、Core 与 Proxy 构建、Proxy bundle 校验、Admin `build:docker`、生产依赖审计、`npm run test:docs` 4/4 和 `git diff --check` 均通过。

本轮最终的临时浏览器脚本未能通过登录阶段。`/api/auth/login` 返回 503，PostgreSQL 日志显示脚本连接不存在的 `m831_browser` 数据库，因此本轮返修后的完整浏览器流程不能记为通过。先前轮次对旧候选的浏览器验证不替代本轮返修后的端到端复验。真实上游登录、PAT 签发和商业调用仍未覆盖，留待 M8.7。临时 PostgreSQL 已正常关闭，端口 56494 已复核释放。未部署、发版、提交或推送。
