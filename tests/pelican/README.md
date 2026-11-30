# 鹈鹕检验本机复验

工作树为 `feat/channel-probe`，起点为 `48a1f653068326fa1efc0d1d4a54701b35d5f56c`。基线包含开工前的 8 个已修改文件及 3 个未跟踪文件。两次构建均在 Windows x64 的同一工作树、同一短路径 `D:/ml` 下使用默认 features、dev profile 和本机 Rust 工具链。基线可执行文件为 143,346,176 字节，SHA-256 为 `A038FFD92CDC75A2AE220EB363C84CE3C45DB5842AF0081972CF3EDF3FF90F72`。

## 费用、频率与作品

首版网关程序为 143,583,744 字节，比基线增加 237,568 字节（232 KiB，0.1657%）。SHA-256 为 `08F6D7B88E5AC83EF4210E3D541CFFF11472BEA57EEEFDA8208EBD7532AE24C2`。该构建早于本次作品留存调整。

复测以首版网关为留存变更前基线，保存在 `target/aether-gateway-before-retention.exe`。两版均从 `D:/ml` 运行 `cargo build --locked --offline -p aether-gateway --bin aether-gateway`，使用 Rust 1.95.0、`x86_64-pc-windows-msvc`、默认 dev profile 和默认 features。环境沿用 Visual Studio Build Tools 的 CMake、本机 NASM 2.16.03 和 libclang。保留原 `target`，Cargo 直接复用已有 BoringSSL 构建脚本输出和静态库。这次未设置 `BORING_BSSL_PATH` 一类的替代路径。完整日志见 `target/pelican-retention-build.log`。

打开管理后台的「渠道检验」，展开渠道和模型，然后选择「鹈鹕检验设置」。查看报价只读取目标与目录价格。确认保存后，独立排程默认每周一 18:00，时区取网关 `APP_TIMEZONE`，缺省为 Asia/Shanghai。预计月次数按 365.25 天除以 12 折算。单次估算采用提示词 UTF-8 字节数作为输入 token 预算、4096 个输出 token 上限，以及该目标目录可用的按次费用及首档输入输出价格。估算和实际账单可能不同。

模型详情中的「鹈鹕作品历史」按运行取摘要。点击「查看作品」读取该记录独立保存的完整原作。已完整收到的作品按原样保存并进入本地 XML 逐事件评分。评分和存储没有原先的 128 KiB、4096 个元素或固定嵌套层数门槛。通用上游 HTTP 响应读取限制仍适用，超出时视为传输失败。4096 token 是发送给上游的生成预算。静态评分只为能够确定的几何和运动证据赋分，无法判定的项目留空。通过静态检查的 SVG 以隔离图片显示，其余作品以转义文本显示。评分失败后，可在原作仍可用时用「重新评分」对同一运行执行本地评分，无需调用上游。

作品按运行时间保留 7 天。读取在到期时停止，后台每小时检查并清理到期的数据库正文。预览从原作按需生成，页面到期释放图片和正文。摘要继续保留评分、各项依据、原因、检查时间和状态，并显示「原作已到期清理」。PostgreSQL 迁移 `20261130010000_pelican_artwork_retention.sql` 移除首版作品列的字节限制，保留原作列与评分摘要的分离存储。

## 本机测试

### 交接复跑

交接前再次执行以下同配置构建与 HTTP 测试。最新运行 `pelican-6aebd665-c047-491e-a9a9-b086261d31e8` 复现了相同的作品哈希、尾部得分和重评前后计数，网关与测试程序哈希也一致。入口为管理端 `POST /api/admin/channel-probe/targets/{id}/pelican/run`，随后通过 `GET /api/admin/channel-probe/runs/{id}/artwork` 读回并调用 `POST /api/admin/channel-probe/runs/{id}/rescore`。最新证据为 `target/pelican-independent-http.log`、`target/pelican-independent-build.log` 和 `target/pelican-independent-binary.json`。

- 网关使用前述相同配置执行 `cargo build --locked --offline -p aether-gateway --bin aether-gateway`，复用增量缓存。产物 `target/debug/aether-gateway.exe` 为 143,677,440 字节，相对 143,346,176 字节基线增加 331,264 字节（323.5 KiB，0.2311%）。SHA-256 为 `16FB250B5814FD755D646CEEEDE98973DA8B33131ECAB9F994B9C70E7B628C74`。日志为 `target/pelican-handoff-build.log`。
- 真实 HTTP 入口复跑使用 `cargo test --locked --offline -p aether-gateway --lib gateway_admin_channel_probe_enroll_persists_selected_targets -- --nocapture`。日志 `target/pelican-handoff-http.log` 记录运行 `pelican-0762abb4-7440-4623-8db5-e160b334c57a`，上游与读回各 5,146,624 字节，逐字节相同，SHA-256 均为 `ca498bfe8f44b7f147f3c26a030eafcf61b321b902c9b26988d72e2a7adf1d64`。尾部结构和动画各 1 分，动画依据包括轮圈圆心、辐条和第二轮圈。同一运行重评前后上游计数均为 1。
- 此次 HTTP 测试产物为 `target/debug/deps/aether_gateway-fb3448dcdffee364.exe`，共 246,136,832 字节。SHA-256 为 `FDDD170F40DB2C8F6852CE0BDCE458560ED3D34D55B16A450059AE262920CEBB`。

### 历次构建与测试

最终网关 `target/debug/aether-gateway.exe` 为 143,677,440 字节。SHA-256 为 `16FB250B5814FD755D646CEEEDE98973DA8B33131ECAB9F994B9C70E7B628C74`。同配置比 `target/aether-gateway-before-rubric.exe` 增加 11,776 字节，比留存变更前的首版增加 93,696 字节。构建日志为 `target/pelican-final-build-verified.log`。

评分定稿前的作品留存版网关为 143,665,664 字节，比留存变更前基线增加 81,920 字节（80 KiB，约 0.0571%）。SHA-256 为 `C34DAA32E96DE56F28FD247E42F92EB5FF989DDFC1AFA4CD94790C0A74FB3C81`。构建耗时 10 分 47 秒，日志无编译错误，程序的 `--help` 正常运行。体积比较仅记 Windows dev 可执行文件。

真实网关 HTTP 测试使用本机假上游和内存仓库。上游返回 5,146,624 字节的有效 SVG，包含轮组证据前的 500,001 个附加 XML 元素。生成后通过作品接口逐字节核对完整正文，通过历史接口读回结构与动画各 1 分和辐条依据。测试将同一运行标记为本地评分失败后调用重评接口，确认恢复相同评分和依据、保留运行 ID 与检查时间，且上游生成次数仍为一次。用模拟清理时间验证满 7 天前仍能读原作、到期清理一次、重复清理为零。到期后读取原作和重评返回 404，历史仍可读取评分、依据、原因、状态与日期。

网关探针 53 项测试及独立解析 6 项测试通过。含脚本的作品禁用 SVG 预览并保留未评分原因。PostgreSQL 17 验证超过 4 MiB 的作品存取、重评更新、7 天边界和幂等清理，数据库重启后保留许可和运行记录。Chrome 烟测使用本地 API 样例和快进时钟，确认页面到期撤销预览 Blob、移除图片并继续显示评分信息。

动画对照中，静止和整图平移均得 0 分，分别保留「未发现运动」和「整图等量平移」的依据。有 ID 与无 ID 的轮组样例均得 1 分，两者都有轮圈圆心、穿过圆心的辐条和同高近等径第二轮圈作为独立依据。移除这一辐条证据后，即使保留轮组 ID，动画项仍留空并保留旋转观察。当前静态规则可确认轮组的部分运动，踏板与车轮持续运动、骑行动作协调仍需看作品确认。六项均有评分才显示总分。

收尾复验日志为 `target/pelican-final-entry.log`、`target/pelican-final-probe-tests.log`、`target/pelican-final-fixtures.log`、`target/pelican-final-postgres.log`、`target/pelican-final-browser.log` 及 `target/pelican-final-measure.log`。浏览器截图为 `target/pelican-model-detail.png`。

- 前端组件直接使用项目测试命令。在 `frontend` 下运行 `npm run test:run -- src/views/admin/__tests__/ChannelProbeView.spec.ts src/api/__tests__/channel-probe-latest.spec.ts src/views/admin/__tests__/ChannelProbeEnrollDialog.spec.ts` 和 `npm run type-check`。
- 实际浏览器入口使用 `frontend` 下的 `node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 43127 --strictPort`，在根目录运行 `python tests/pelican/page.py`。需要 Python Playwright 和本机 Chrome，脚本仅允许浏览器访问回环地址。网关 API 使用本地样例，截图写入 `target/pelican-model-detail.png`。
- 网关 HTTP 测试使用 `cargo test --offline -p aether-gateway --lib gateway_admin_channel_probe_enroll_persists_selected_targets`，测试上游仅绑定本机回环地址。普通探针的 32 token 限制另有 `probe_request_body_caps_output_tokens` 单测。
- 内存仓库使用 `cargo test --offline -p aether-data --lib pelican_artwork_expires_but_its_score_is_retained`。PostgreSQL 测试先在根目录运行 `npm install --prefix target/pelican-pg --no-save --no-package-lock embedded-postgres@17.12.0-beta.19 pg`，然后运行 `node --preserve-symlinks --preserve-symlinks-main D:/ml/tests/pelican/postgres.mjs`。测试创建独立的 PostgreSQL 17 临时集群，应用探针和作品留存迁移，并在重启数据库后复查记录数。Windows 中文路径可通过本机已有的短路径目录联接运行。
- 网关构建使用 `cargo build --offline --locked -p aether-gateway --bin aether-gateway`。比较 `target/debug/aether-gateway.exe` 的字节数。此测量范围仅为 Windows dev 可执行文件，前端资产和 PDB 单独生成。

## 静态解析测量

测量入口为 `benchmark.rs`，直接包含网关使用的解析模块。在 Rust 的 dev 依赖产物就绪后执行以下 PowerShell 命令。

```powershell
$xml = (Get-Item target/debug/deps/libquick_xml-dafd479d5c662800.rlib).FullName
$json = (Get-ChildItem target/debug/deps/libserde_json-*.rlib | Select-Object -First 1).FullName
rustc --edition=2021 --test tests/pelican/benchmark.rs -L dependency=target/debug/deps --extern "quick_xml=$xml" --extern "serde_json=$json" -o target/debug/pelican-benchmark.exe
target/debug/pelican-benchmark.exe
$env:PELICAN_SAMPLE='large'
target/debug/pelican-benchmark.exe measure_local_samples --nocapture
python tests/pelican/measure.py
```

这些数据来自链接 debug 依赖的独立解析原型。两个输入分别在独立进程中运行 51 次和 11 次，记录中位数与 P95。Python psutil 每毫秒读取 Windows 的 `peak_wset`，单位为字节。记录覆盖整个进程的工作集峰值，包括运行时、样例构造和测试框架。数据仅描述本机原型，无法据此推算网关单次解析增量内存。

| 输入 | 字节 | 中位数 | P95 | 进程峰值工作集 |
| --- | ---: | ---: | ---: | ---: |
| 轮组旋转 | 885 | 0.417 ms | 1.191 ms | 5,681,152 B |
| 500,001 个附加元素 | 5,146,624 | 783.566 ms | 910.373 ms | 17,997,824 B |
