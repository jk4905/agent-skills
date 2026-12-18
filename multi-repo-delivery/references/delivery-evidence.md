# 交付证据

从最初的事项清单逐项反查。取实际交付的完整提交号、用户期望目标和实际操作目标，复用开工时确认的 baseSha。保留每仓的时间、目标 SHA、阶段与回执链接。使用与预检相同的目录，以下占位符换成实值。未使用 GitLab MR 时省略 mr。

```sh
node "$SKILL_DIR/scripts/verify-delivery.mjs" <<'JSON'
[
  {"path":"/work/api","base":"master","baseSha":"<起点完整SHA>","source":"fix/items","target":"test-42","expectedTarget":"test-42","commit":"<交付完整SHA>","requiredPaths":["config/app.yml"],"preservePaths":["schema.sql"],"mr":123},
  {"path":"/work/web","base":"main","baseSha":"<前端起点完整SHA>","target":"stage","expectedTarget":"stage","commit":"<前端完整SHA>","dependsOn":["/work/api"]}
]
JSON
```

## 逐行判断

- 先读 issues。实际分支、推送地址或目标与预期不一致，先查实际推送目的地，纠正后重新读。remoteCheckedAt 是查远端成功的时间。保留本地测试命令、结果和对应的版本。
- contains 为 true 表示远端目标与提交相同或以它为祖先。false 表示已查到不包含，null 表示没查清。远端推进且本地缺对象时，用授权的远端比较、MR 合并记录或已有完整克隆复核。Squash 和 cherry-pick 要查新 SHA、原始差异与最终内容，再查新 SHA 是否已交付。续跑先按仓库、源与目标查已有 MR，再决定是否有待执行的动作。
- 传 base 才会核对累计差异，优先传已固定的 baseSha。base-drift 时区分远端自然前进和起点选错。changedPaths 为 null 表示缺乏比较依据。requiredPaths 与 preservePaths 按仓库根目录相对路径逐个匹配，改名按旧路径删除与新路径新增核对。文件存在于差异中仍需阅读内容。例如 SQL 和说明同文件时逐段对照 DDL，配置要检查各自实际读取的键、值和默认行为。changedAgain 非空要复查目标最终内容，防止后来撤回。
- dependsOn 按输入的 path 精确匹配，仅填本次强依赖仓库。缺项、环或上游有问题会进入 blockedBy。按问题定位受影响步骤。依赖的是部署、表结构或配置时，还要核实环境实际状态。独立仓继续，回归仓只列验证结论。
- 给出项目内 MR 编号时，按远端主机和项目用 glab api GET 查 MR 及关联流水线。检查源、目标、状态、提交、流水线对应 SHA。合并结果流水线或不同项目的源分支要补查版本关联。打开的 MR 仅能证明建单。CI 运行中按任务要求跟踪到终态。权限受限或没有返回记录时说明缺哪项证据。

## 回执

按需保留各列。每项写可回查的依据，尚待核验的写下一步，汇总前复查原始第一项和后续变更。

| 仓库与事项 | 实际改动 / 保留项 | 本地测试 | 远端目标、提交与时间 | MR | CI | 部署 | 业务验收 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 示例 API | 可选字段，保留旧值 | 兼容用例结果 | 分支、目标 SHA、包含关系 | 编号和状态 | 流水线、SHA | 实例版本 | 旧客户端与新客户端各一例 |

部署对照实际实例、镜像摘要或版本记录。业务验收记录请求命中的环境和版本、输入、预期、实测与数据副作用。一次正常返回只覆盖对应样本。
