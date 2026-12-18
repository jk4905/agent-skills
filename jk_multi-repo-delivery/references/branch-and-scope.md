# 分支和范围

把本轮明确说出的目录、原始起点、开发分支、目标和授权动作分开记。把「从 master 新开修复分支，合到 T1」中的 master 用作起点，目标以当前仓库对 T1 的真实映射为准。历史任务里的版本号和远端默认分支只供定位。

在能访问 Skill 目录的终端，用脚本的绝对路径执行下例。把示例路径与分支替换为实际值。传分支短名，base 和 target 对应所选 remote 的远端分支，source 是预期本地分支。expectedTarget 从任务单独提取，target 来自拟执行动作或 MR。读同一变量填两处无法发现目标选错。

```sh
node "$SKILL_DIR/scripts/inspect-repositories.mjs" <<'JSON'
[
  {"path":"/work/api","remote":"origin","base":"master","source":"fix/items","target":"test-42","expectedTarget":"test-42"},
  {"path":"/work/web","remote":"origin","base":"main","source":"fix/items","target":"stage","expectedTarget":"stage"}
]
JSON
```

- 对上实际根目录、远端地址和目标仓。检查 worktree 占用、未提交文件、未结束的合并或变基。仅操作属于本次的差异。脏工作树允许只读调查，写入前隔离不相干的变化。
- 用完整 baseSha 锁定已经确认的开发起点。baseInHead 校验锁定的起点，没有锁定时用远端当前基线。base-not-in-head 时查分叉点和远端推进时间，确认是否选错起点。远端推进时重新计算影响，保留原起点。起点错误时先保留现场，再按授权从正确基线重建并仅迁入相关提交。
- 脚本以外另核对仓库指令和 hook 引入的运行环境。新增工作树后重新核验解释器、依赖与必要检查。临时缺证可以用 git rev-parse、git worktree list、git status、git remote get-url 和 git ls-remote 补查，输出远端时去除凭据。
- 修执行说明时对照修改前后的 DDL，确保语句完整。新增演示时保留正确的流程图。比较两条方案时列共同工作量和增量成本。每次变更范围，都把原清单中其余条目带到最终核验。
