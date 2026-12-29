# MoonLight 2.0 上游、分支与回滚

[项目入口](PRODUCT.md) · [决策](DECISIONS.md) · [复验](PROGRESS.md)

## 本机仓库边界

当前 MoonLight 代码以 OctaFuse v2.23.0 为技术基线构建，属于兼容基线，`v2/develop` 是 MoonLight 当前集成分支，不是长期跟随 OctaFuse 的开发分支。后续仅在性能、稳定性或维护性有明确收益时，逐模块替换为 MoonLight 自身实现。每次替换保留行为等价验证、性能对照、回归测试及来源记录。现阶段仍保留 OctaFuse 代码，AGPL-3.0、版权、来源和修改说明义务继续适用。

工作区根目录为 `/workspace/AI网关开发`。两个子目录各自拥有 Git 历史。

| 本地位置 | 用途与固定点 |
|---|---|
| `moonlight/` | 2.0 主仓，`upstream` 指向 [OctaFuse](https://github.com/OctaFuse/octafuse-gateway)，完整克隆。`v2/main` 固定开发起点 [v2.23.0](https://github.com/OctaFuse/octafuse-gateway/releases/tag/v2.23.0)（`a07fb87219b5`），`v2/develop` 用于集成。克隆生成的 `main` 跟踪 `upstream/main`，其指针可继续前移 |
| `references/moonlight-v1/` | [旧版仓库](https://github.com/uio-o/MoonLight) 的 `feat/channel-probe` 单分支，分离 HEAD 固定于 `86dd4fe`。已发布 `v1.0.0-rc15` 指向 `fcca929`。候选提交尚未发布，登录角色隔离等事项待完善 |

2.0 的 `origin` 指向 `https://github.com/uio-o/MoonLight.git`，日常集成目标为 `v2/develop`。抓取规则为 `+refs/heads/v2/*:refs/remotes/origin/v2/*`，`tagOpt` 为 `--no-tags`。旧版历史仅在参考目录查阅。避免对 origin 执行带全部标签的抓取、镜像推送或重写历史。发布用的默认分支与镜像仍待决定。

在主仓执行以下只读核对。

```bash
git rev-parse --is-shallow-repository
git rev-parse 'v2.23.0^{commit}' v2/main v2/develop
git branch -vv
git config --get remote.origin.fetch
git config --get remote.origin.tagOpt
git -C ../references/moonlight-v1 rev-parse HEAD 'v1.0.0-rc15^{commit}'
```

## 后续阶段和选择性评估

首期 M1–M7 功能与 LAX 隔离部署验收已完成。后续顺序为用户人工试验、真实上游验证、生产可靠性、性能专项、选择性吸收 OctaFuse 更新，最后评估独立建库。OctaFuse 更新评估不是长期开发方向，也不授权整包同步。

只有在用户试验和前置验证后，才按[路线图待办](ROADMAP.md)逐项评估 OctaFuse 更新。对候选项记录与现有实现的重复、互补或冲突，选定后单独移植并回归；未选项记录放弃原因。选用迁移按 MoonLight 序列追加编号，在隔离库核验升级和回读。

## 过渡期上游核对流程

1. 记录当前 MoonLight 基线、OctaFuse 参考版本、数据库迁移清单和工作区状态。只从 `upstream` 获取核对材料，查看官方发布说明和标签实际指向。按候选功能选定比较范围，不以发布标签作为整包合并目标。
2. 从干净的 `v2/develop` 建临时评估分支。下列命令假设已将参考标签放入 `TARGET_TAG`，按实际目标修改分支名。先审查历史、迁移和本地实现，再逐项决定是否移植。

```bash
git fetch upstream --prune --no-tags
git fetch upstream --no-tags "refs/tags/${TARGET_TAG}:refs/tags/${TARGET_TAG}"
git rev-parse "${TARGET_TAG}^{commit}"
git log --oneline "v2.23.0..${TARGET_TAG}"
git switch -c evaluate/octafuse-next v2/develop
git diff --stat v2.23.0 "${TARGET_TAG}" -- packages/core packages/proxy packages/admin docker
```

3. 保留本地项目指引和上游变更记录，检查迁移编号碰撞、路由兼容、密钥处理、协议与计费。只对已选择的改动做独立移植，记录来源 SHA 与验证结果。发布流程沿用[版本规范](maintainers/release-versioning.md)，远端发布、默认分支修改与镜像发布单独决策。

## 数据库与发布回退

- 按 [D7](DECISIONS.md)，MoonLight 仅维护 PostgreSQL，默认版本为 16。新增迁移采用追加文件方式，核对 [PostgreSQL 迁移目录](../packages/core/migrations-postgres/) 的编号和依赖。记录最后编号与 `schema_migrations`。先测空库和重复执行，再用脱敏旧库副本检验升级及回读。核对模型、绑定、日志、余额、账单及回滚兼容性。
- 发布候选保留应用提交、镜像摘要、配置版本与独立数据库备份，先完成恢复演练。控制写入后执行迁移和应用切换，回测健康、管理鉴权、路由与计费，失败时暂停流量。
- 若迁移向后兼容，切回上一应用和配置并复验。若存在破坏性变更，先冻结写入并保存增量，在独立库恢复发布前备份，核对增量和账目后切回匹配的应用与库。保留失败现场待复盘。

## 许可

当前实际保留的 OctaFuse 代码受 [GNU AGPL v3](../LICENSE) 约束，相关版权、来源和修改说明义务随这些代码继续存在。分发时按许可提供相应源码，修改版通过网络供用户交互时按第 13 条提供显著的对应源码获取方式。创建独立 MoonLight 仓库本身不会消除许可义务。独立建库前必须完成代码来源与许可审计，确认被替换、保留及新增部分的来源、版权、许可和修改说明，再按审计结论更新许可文件。旧版按其[独立许可证](https://github.com/uio-o/MoonLight/blob/86dd4fe/LICENSE)执行，资产准入见[决策](DECISIONS.md)。
