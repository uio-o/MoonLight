# MoonLight 2.0 架构与验收

[项目入口](PRODUCT.md) · [上游拓扑](developers/architecture/route-topology.md) · [上游路由策略](developers/reference/route-strategies.md)

## v2.23.0 已有结构

Node.js 24 的 npm 工作区中，管理后台（Admin）使用 Next.js，代理服务（Proxy）使用 Hono。两者共享 `@octafuse/core` 和同一开发库，工具引擎由 `@octafuse/tool-engines` 提供。本机先验证 PostgreSQL 16。上游另有 MySQL 与 D1 路径。

模型、`route_group`、协议和操作定位 `model_surfaces`，入口指向 `route_pools`。`model_routes` 记录上游模型、优先级、权重、适配器与 `provider_id`。代理从 `providers.api_key` 读取单个上游密钥。下游用户密钥存于 `api_keys`。[表结构](../packages/core/src/storage/drizzle/schema.pg.ts) · [模型路由](../packages/proxy/src/services/model-router.ts)

优先级降序形成主备层，同层可覆盖加权随机、加权轮转、权重优先或哈希亲和。熔断状态按供应商或供应商与上游模型保存在进程中。多进程共享状态和重启恢复待评估。[尝试计划](../packages/proxy/src/services/route-attempt-planner.ts) · [熔断](../packages/proxy/src/services/provider-circuit-breaker.ts) · [切换](../packages/proxy/src/services/failover-dispatch.ts)

## 提议的增量设计

- 站点关联账号，按账号保存分组、倍率、模型、余额单位和最近完整同步版本。将上游密钥绑定到现有供应商（Provider），新增逻辑渠道聚合候选。同步以站点、账号及上游稳定 ID 去重，完整分页后原子切换快照。部分失败保留上次完整数据。密钥正文与用于展示的发现元数据分离。
- 路由池每个模型在同一层先按站点权重排序，再从获选站点内选可用密钥。一级亲和绑定站点，二级亲和绑定密钥，密钥失效时允许在站内重新选择。历史单供应商路由可按单成员渠道兼容，启用迁移前对照候选顺序、优先级和账单。
- 每次请求共享总截止时间、最大出站次数和站内换钥上限。每次真实出站消耗一次预算，跳过冷却候选只记原因。密钥鉴权失败冷却单钥，账号欠费影响关联密钥，站点不可达按站点降级，模型不可用限定于相应模型。结合错误码与上游明细识别作用域。预算耗尽、客户端取消或流已提交时停止切换。具体阈值待定。
- 记录请求 ID、出站序号、站点、账号、密钥指纹、模型映射、亲和命中、切换原因与费用。最终请求按请求 ID 结算一次，实际尝试成本单列。主动探针标记独立来源及预算。

## 待验收矩阵

| 场景 | 可复验断言 |
|---|---|
| 站点 A 有 10 钥，B 有 2 钥 | 无故障、等权、关闭亲和，单进程一级轮转 1000 次各 500。随机策略单独按预定样本和容差验收。开启亲和后报告会话分布与请求分布 |
| 两模型相反主备 | 模型甲优先 A，模型乙优先 B。单钥失效只隔离该钥，账号故障和整站超时分别按预算切换，恢复后再入池 |
| SSE | 模拟响应头后仅心跳、首事件超时、工具参数片段、文本后断流和取消。逐次记录上游请求数与客户端事件。已向客户端提交事件后禁止重放，核对日志和结算次数 |
| Chat / Responses / Messages | 各自先验原生，再逐方向测跨协议。分别检查非流式和 SSE 的请求参数、停止原因、用量及错误；未注册映射记录为缺口 |
| 模型工具往返 | 工具声明、模型发起调用、参数分片、调用 ID、工具结果回填和第二轮答案逐项核对，含多工具并发 |
| MCP | 独立检查远程 Streamable HTTP 初始化、工具列举与调用、提示词、资源、OAuth 和异常计费。另测 REST 工具入口 |

上游首事件预读会忽略心跳。实际重试边界需结合客户端可见事件验证。文本入口的透传注册和图像、音频转换各有适用范围。[首事件处理](../packages/proxy/src/services/stream-first-event-timeout.ts) · [适配器注册表](../packages/core/src/adapters/registry.ts) · [MCP 实现](../packages/proxy/src/services/mcp/aggregate.ts)
