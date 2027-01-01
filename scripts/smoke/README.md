# Gateway smoke scripts

仓库内**保留**的冒烟脚本用于：（1）对**已启动**的 Node Proxy / Admin 发 HTTP，验证核心路由与可选管理写路径（含**同一用户多 key**与**级联删用户**）；（2）对 **`@octafuse/core`** 关键写路径做 **mock DB** 单测；（3）在配置 **`DATABASE_URL`** 时直连 Postgres/MySQL，验证 **`insertRequestUsageAndChargeTx` 并发累加**（与 Proxy `recordUsage` 相同存储路径）。它们**不是**运行时转发逻辑的一部分。

## 1. Node + SQL（Postgres / MySQL 等）

实现位于 **`test-node-core-routes.ts`**。`test-postgres-core-routes.ts` 为历史文件名入口，与前者共用同一套逻辑。

先按文档启动 **Proxy**（及可选 **Admin**），在仓库根：

```bash
npm run test:gateway:node-smoke
# 或（与上式等价实现，名称保留）
npm run test:gateway:postgres-smoke
```

环境变量与开关见 **`test-node-core-routes.ts` 文件头注释**（`GATEWAY_BASE_URL`、`GATEWAY_MASTER_*`、`GATEWAY_SMOKE_SKIP_ADMIN` 等）。

MoonLight 管理写入冒烟使用隔离 PostgreSQL。脚本创建或复用 `gateway-smoke` 分组，创建只授权该组的临时内部用户，分别验证显式选组和唯一组缺省签发。结束时清理临时用户和密钥，保留冒烟组供重复运行。

## 2. Core 写路径（无需 Proxy）

```bash
npx tsx --test scripts/smoke/test-critical-write-paths.ts
```

使用 `node:test` + mock D1 / Postgres 客户端，校验 `createApiKeyWithAudit` 等批处理 / 事务边界。

## 3. Postgres / MySQL：存储层并发扣费（与 Proxy 同一路径）

```bash
npm run test:gateway:sql-storage-smoke
```

直连 **`DATABASE_URL`**（`DATABASE_DRIVER` 默认 `postgres`，MySQL 须显式 `mysql`），在同一 `users` 下并发调用 `insertRequestUsageAndChargeTx`，断言 `budget_spent` 原子累加；结束 **`deleteUserHard`** 清理。**非严格模式下未配置 `DATABASE_URL` 时脚本退出 0（跳过）；配置无效或严格模式下缺少配置均失败**。

**D1**：单 Worker 内 `batch()` 串行；生产语义与 SQL 累加一致；端到端可依赖 **`npm run test:gateway:node-smoke`**（对真实 Admin + Proxy + D1 发 HTTP）。

本地可顺序执行（需已启动 Proxy/Admin 时再跑第 1 步）：

```bash
npm run test:gateway:node-smoke
npm run test:gateway:sql-storage-smoke   # 无 DATABASE_URL 则跳过
npx tsx --test scripts/smoke/test-critical-write-paths.ts
```

## CI 严格检查

`Docker Compose Smoke (node-pg)` 先启动临时 Postgres，通过迁移镜像应用全部迁移，再构建并启动 Proxy 与 Admin。
CI 设置 `GATEWAY_SMOKE_STRICT=1` 并显式提供临时库的管理凭证，执行管理读写、审计、多 Key、MCP 接入与并发扣费检查；缺少数据库配置、跳过关键检查或请求失败都会导致任务失败。
数据库与容器在任务结束时删除，不访问生产环境。

### Compose 镜像升级与恢复回退门禁

`npm run test:compose:upgrade-gate` 使用独立 project、内部隔离网络、Postgres 16 卷和宿主机端口，从 `BASE_SHA` 与 `CANDIDATE_SHA` 的 Git 对象分别构建三类镜像，并启动只接受合成凭据的本地 mock 上游。每个阶段由 `test-compose-proxy-billing.ts` 经真实 Proxy 发起聊天请求，按响应 request ID 检查成功请求日志、单次上游尝试、用户结算和唯一供应商扣账。默认基线是 `c2a4c0c838e9717297da5d54cafc1e9719753412`，候选默认当前 `HEAD`。脚本先在基线镜像上执行管理 API 与代理请求合成验证，再用候选迁移镜像升级原库，在候选镜像、恢复库和两种基线回退路径重复验证。CI 上传只含提交 SHA、Compose project、端口和断言名称的 JSON 结果，不上传数据库转储。

脚本可设置 `BASE_SHA`、`CANDIDATE_SHA`、`GATEWAY_PROXY_HOST_PORT`、`GATEWAY_ADMIN_HOST_PORT`、`PG_HOST_PORT` 和 `GATE_EVIDENCE_FILE`。Compose project 名包含 run 标识和进程号，清理仅作用于该 project。

`npm run test:unit` 包含关键写入事务契约与冒烟配置回归；`npm run typecheck` 检查所有包，包含 Core 测试源码。
CI 还执行生产依赖审计（`scripts/ci/audit-prod.mjs`，仅对上游无修复版本的通告做带过期时间的豁免）、管理后台静态检查与 Proxy 打包检查。开发依赖审计需另行运行 `npm audit`。

## 4. 协议与路由的手工回归

已移除未在 `package.json` 声明依赖的 OpenAI / Anthropic / Gemini **官方 SDK** 示例脚本。需要测上游协议时，请用 **curl**、自写小脚本，或在你自己的客户端里把 `baseURL` 指到本网关；`model_routes` 的 **`custom_params`** 与请求体合并顺序仍为：

1. `custom_params`
2. 用户请求体（用户字段优先）

可在管理后台配好路由后，用「不传某字段 / 显式覆盖」做回归。

### MoonLight 分组候选操作 P04

使用专用回环 PostgreSQL 16，测试角色需可建库。将 `MOONLIGHT_TEST_DATABASE_URL` 指向该实例的初始库，`CHROMIUM_PATH` 指向可运行的 Chromium。安装仓库锁定依赖后，在根目录执行以下命令。已有可解析的 `playwright-core` 时跳过准备浏览器依赖的三行。

```bash
p04_browser_deps=$(mktemp -d)
npm install --prefix "$p04_browser_deps" --ignore-scripts playwright-core@1.58.2
ln -s "$p04_browser_deps/node_modules/playwright-core" node_modules/playwright-core
npm run build -w @octafuse/core
npm run build -w @octafuse/proxy
npm run build:docker -w @octafuse/admin
cp -a packages/admin/.next/static packages/admin/.next/standalone/packages/admin/.next/
cp -a packages/admin/public packages/admin/.next/standalone/packages/admin/
node --import tsx scripts/smoke/test-moonlight-p04-browser.mjs
```

脚本新建随机数据库，迁移并写入合成映射，通过一次性管理员登录生产构建。桌面和 390 像素均在分组（Groups）里以 Responses 加入主备、关闭允许协议转换（Allow protocol conversion）、切换 Chat，检查汇总定位、载荷、版本、回读及重载。另测资源视角、映射失效、响应丢失重试、无效请求拦截与实际代理的 503 切换和单次结算。回环上游只接受本地合成请求，结束时关闭进程并删除随机库。若按上述命令安装了浏览器依赖，验收完成后可删除 `node_modules/playwright-core` 符号链接和 `p04_browser_deps` 所指的临时目录。

复现修复前表现时，把同一脚本放入 `3ff3a32d` 的独立副本，在该副本完成构建和静态文件复制，再运行 `P04_BASELINE=1 node --import tsx scripts/smoke/test-moonlight-p04-browser.mjs`。此模式断言旧载荷、400、未建组及手工删除重加后的 201。

### DashScope 实时 ASR（需真实上游）

`test-dashscope-realtime-asr.ts` **不进 CI**。未设置 `GATEWAY_API_KEY` 或 `GATEWAY_REALTIME_PCM` 时跳过。需要已启动的代理服务、已配置的流式 ASR 路由，以及 16 kHz / 16 bit / 单声道裸 PCM：

```bash
ffmpeg -i speech.wav -ar 16000 -ac 1 -f s16le speech.pcm
GATEWAY_API_KEY=sk-... GATEWAY_REALTIME_PCM=./speech.pcm npx tsx scripts/smoke/test-dashscope-realtime-asr.ts
```

可选 `GATEWAY_MASTER_URL` + `GATEWAY_MASTER_KEY` 核对请求日志里 `billing_kind=audio_per_second` 且状态为成功。脚本结束时不带 Close 码关闭套接字，用于回归 Node 运行时的保留码记账。

### ElevenLabs 实时 WebSocket（需真实上游）

`test-elevenlabs-realtime.ts` **不进 CI**。覆盖 `/elevenlabs/v1/text-to-speech/{voice_id}/stream-input` 与 `/elevenlabs/v1/speech-to-text/realtime`（不含 multi-stream-input）。需要已启动的代理服务和对应实时路由；TTS 只需 `GATEWAY_ELEVENLABS_VOICE_ID`，STT 需要 16 kHz / 16 bit / 单声道裸 PCM。两项都不设时跳过：

```bash
GATEWAY_API_KEY=sk-... GATEWAY_ELEVENLABS_VOICE_ID=<voice_id> GATEWAY_REALTIME_PCM=./speech.pcm npx tsx scripts/smoke/test-elevenlabs-realtime.ts
```

可选 `GATEWAY_MASTER_URL` + `GATEWAY_MASTER_KEY` 核对请求日志（TTS `audio_per_character`、STT `audio_per_second`）。实时会话的用量由网关按客户端发出的文本字符 / 音频字节估算，需与 ElevenLabs 控制台对账。

### RBAC 文档契约与迁移升级回归（手工专项）

`test-admin-rbac-document.ts` 与 `test-admin-upgrade-preserve.ts` 用于在隔离实例上执行 RBAC 接口契约与增量迁移回归（不进 CI）：

```bash
# RBAC 契约回归（postgres | mysql | d1；SQL 驱动需将 DATABASE_URL 指向回环库 rbac_retest*）
npx tsx --tsconfig packages/admin/tsconfig.json scripts/smoke/test-admin-rbac-document.ts postgres

# 迁移保留回归（postgres | mysql；DATABASE_URL 须指向专用回环库 rbac_retest*）
npx tsx scripts/smoke/test-admin-upgrade-preserve.ts postgres
```

## 说明

`test-postgres-core-routes` 名称中的 “postgres” 为历史遗留：脚本对 **任意** `DATABASE_DRIVER` 下的 Node 网关同样适用（见 `test-node-core-routes.ts` 内 `smokeLabel()`）。
