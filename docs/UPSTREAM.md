# MoonLight 2.0 上游、分支与回滚

[项目入口](PRODUCT.md) · [决策](DECISIONS.md) · [复验](PROGRESS.md)

## 本机仓库边界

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

## 跟进上游的建议流程

1. 记录当前稳定版本、数据库迁移清单和工作区状态。只从 `upstream` 获取新变更，查看官方发布说明和标签实际指向。按发布标签选定目标。
2. 从干净的 `v2/develop` 建临时集成分支。下列命令假设已将目标标签放入 `TARGET_TAG`，按实际目标修改分支名。先审查历史和迁移，再决定合并。

```bash
git fetch upstream --prune --no-tags
git fetch upstream --no-tags "refs/tags/${TARGET_TAG}:refs/tags/${TARGET_TAG}"
git rev-parse "${TARGET_TAG}^{commit}"
git log --oneline "v2.23.0..${TARGET_TAG}"
git diff --stat v2.23.0 "$TARGET_TAG" -- packages/core packages/proxy packages/admin docker
git switch -c sync/octafuse-next v2/develop
git merge --no-ff --no-commit "$TARGET_TAG"
```

3. 保留本地项目指引和上游变更记录，检查迁移编号碰撞、路由兼容、密钥处理、协议与计费。合并进行中需要放弃时，在该临时分支执行 `git merge --abort`。验证通过后记录合并提交和上游 SHA，评审后进入 `v2/develop`。下一轮比较从已接入的上游标签开始。
4. 发布前从验证过的集成提交推进 `v2/main`。日常变化写根目录 `Unreleased`，发版准备遵循[版本规范](maintainers/release-versioning.md)。远端发布、默认分支修改与镜像发布单独决策。

## 数据库与发布回退

- 按 [D7](DECISIONS.md)，MoonLight 仅维护 PostgreSQL，默认版本为 16。新增迁移采用追加文件方式，核对 [PostgreSQL 迁移目录](../packages/core/migrations-postgres/) 的编号和依赖。记录最后编号与 `schema_migrations`。先测空库和重复执行，再用脱敏旧库副本检验升级及回读。核对模型、绑定、日志、余额、账单及回滚兼容性。
- 发布候选保留应用提交、镜像摘要、配置版本与独立数据库备份，先完成恢复演练。控制写入后执行迁移和应用切换，回测健康、管理鉴权、路由与计费，失败时暂停流量。
- 若迁移向后兼容，切回上一应用和配置并复验。若存在破坏性变更，先冻结写入并保存增量，在独立库恢复发布前备份，核对增量和账目后切回匹配的应用与库。保留失败现场待复盘。

## 许可

2.0 基线为 [GNU AGPL v3](../LICENSE)。保留版权与许可说明，分发时按许可提供相应源码。修改版通过网络供用户交互时按第 13 条提供显著的对应源码获取方式。旧版按其[独立许可证](https://github.com/uio-o/MoonLight/blob/86dd4fe/LICENSE)执行，资产准入见[决策](DECISIONS.md)。
