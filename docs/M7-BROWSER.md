# M7 浏览器断言摘录（2026-12-28）

在供应商删除修正后重新构建 Admin standalone。Playwright 使用隔离管理员、空库迁移后的合成数据、回环目录和模拟上游。以下为成功轮次的标准输出及管理端 HTTP 日志摘录，替换了回环地址和组标识。

## A01 供应商

依次使用 1280 × 900 和 390 × 844。verified 两列为已匹配的基线模板数、逐项比较端点的当前模板数。手动建站后同名项恰好一条，地址回读一致。导入 DeepSeek 后对比库内端点与目录快照。sync OK 在核对 OpenAI 采用目录值、Anthropic 保留本地值、名称、备注和停用状态保留，并刷新页面回读后输出。

```text
161.0.8219.4
verified 93 96
manual disabled {"openai":{"base":"<loopback>/v1"}}
1280 200 providers/import
1280 200 providers/sync/diff
1280 200 providers/sync/apply
1280 200 providers/sync/diff
1280 sync OK
verified 93 96
manual disabled {"openai":{"base":"<loopback>/v1"}}
390 200 providers/import
390 200 providers/sync/diff
390 200 providers/sync/apply
390 200 providers/sync/diff
390 sync OK
```

数据库复核两种宽度均得到 status=disabled，备注与名称后缀匹配，OpenAI Chat 路径为 /chat/completions，Anthropic 保持 local.example.test/anthropic。

## A17 分组路由与授权

桌面新建组时，Playwright 在首个 POST 已返回 201 后丢弃响应。检查表单锁定，点击「重试并核对」，比较两次请求 ID、同名组数和组回执表行数。窄屏关闭时检查焦点回到原行，重开检查说明框焦点、模型筛选和预览操作。另一会话先保存，旧版本 PUT 返回 409，比较后按新版本保存，版本共推进两次。以下按发生顺序摘录管理端路由写入。

```text
--> POST /admin/moonlight/group-routes 201 12ms
--> POST /admin/moonlight/group-routes 201 2ms
--> PUT /admin/moonlight/groups/:group/routes 200 8ms
--> PUT /admin/moonlight/groups/:group/routes 409 2ms
--> PUT /admin/moonlight/groups/:group/routes 200 9ms
--> PUT /admin/moonlight/groups/:group/routes 200 7ms
--> PUT /admin/moonlight/groups/:group/routes 200 11ms
--> PUT /admin/moonlight/groups/:group/routes 200 6ms
```

以下为页面断言和回环请求记录。空路由检查前后模拟上游计数相同，恢复资源后同一密钥调用成功，按请求 ID 核对一次尝试和一笔结算。授权测试的 503 由 Playwright 注入，三次 PUT 的后两次目标相同且与第一次不同。长列表插入 32 个组，比较关闭前后滚动位置并刷新检查草稿。

```text
HTTP chat m45-copy → m45-copy-b attempts 1 cost 0.004000 charge 0.008000
post attempts 2 same request_id true matching groups 1 models 2 receipts 1
HTTP chat m45-copy → m45-copy-a attempts 1 cost 0.004000 charge 0.008000
HTTP chat m45-analysis → m45-analysis-b attempts 1 cost 0.004000 charge 0.008000
reopen focus true filter m45 draft 窄屏草稿 preview messages
conflict 409 editable true
version delta 2 saved 窄屏草稿
empty route 404 dispatch delta 0
HTTP chat m45-copy → m45-copy-a attempts 1 cost 0.004000 charge 0.008000
1280 PUT 201/503/201; 1 then 2 grants; only failed retried; refresh OK
390 PUT 201/503/201; 1 then 2 grants; only failed retried; refresh OK
list scroll 2443
restored 2443
refresh restored
```
