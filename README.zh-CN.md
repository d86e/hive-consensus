# hive-consensus

[English](README.md) · **简体中文**

[![CI](https://github.com/d86e/hive-consensus/actions/workflows/ci.yml/badge.svg)](https://github.com/d86e/hive-consensus/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![git](https://img.shields.io/badge/git-%3E%3D2.40-orange.svg)](https://git-scm.com/)

**共识 = 共享状态 + 集体记忆。** 当多个智能体在同一个 git 仓库里工作时，
hive-consensus 让所有智能体看到同一个事实来源：一块公告板（谁在做什么、在写哪些
文件），以及一份集体记忆（经验、角色契约、裁决结论）。这些状态全部存放在 git refs
和 `.hive/` 下的文件里——没有服务、没有协调中心、没有数据库。

```
refs/hive/v1/lease/<path>      谁公告了要写这个路径，公告到什么时候
refs/hive/v1/board/<agent>     每个智能体当前在做什么
refs/hive/v1/mode              free，或测试红了时的 freeze（只是调度建议）
.hive/lessons/*.md             一个智能体学到的，留给下一个智能体
```

`lease/` 是历史遗留的 ref 名：里面存的是公告，从来不是排他声明。

因为状态就是 git，push 会和代码一起带走公告，任何 fetch 到的智能体看到的是同一块
公告板和同一份记忆。

> 源码约 1.9k 行，零依赖，要求 git >= 2.40

**适合**：多个智能体（或智能体与人）共用一个 checkout；需要互相看见、又不想互相
排队的 swarm；不想为了协调先搭一套基础设施的团队。

**不适合**：把智能体挡在某个文件之外（这里不挡任何人——并发修改在提交时合并）；
跨机器的集群协调（refs 需要 push/fetch 循环）；只有一个智能体的项目。

---

## 要解决的问题

两个智能体都读到 src/auth.ts，都开始改，最后都提交。一个人悄悄输掉；或者两人各花
十分钟，制造一个没人想要的冲突。更糟的是：其中一个搞明白了这段代码，但这份知识随
会话结束一起消失。

git 不知道谁在工作、谁在动哪些文件、上次谁学到了什么。

## 公告板：并发优先

共识层不会挡在智能体和它的工作之间，它只是一块公告板：

- 智能体 **公告**它接下来要写哪些路径（`hive claim` / `hive guard`）；
- 公告对所有人可见（`hive board`、事件日志、面板）；
- **多个智能体可以同时写同一个文件。** 公告永远不会拒绝另一个人动笔；
- 路径有重叠时，公告者会看到其他人的公告作为 `overlaps`——这是有用的信息，不是
  停车标志；
- 两人各自提交时，**merge-on-commit** 在提交时做三方合并。真正的冲突会以冲突标记
  的形式留在文件里，改动不会被悄悄丢掉；智能体按正常方式解决后再提交。

于是常见情况——两个人改同一个文件的不同部分——直接就能并行；少见情况——同一段代码
被改了两次——变成显式的冲突，而不是丢失更新。两种情况都不用等别人。

## 它做什么

| 命令 | 作用 |
| --- | --- |
| hive claim src/auth.ts --task "refactor auth" | 公告你要写这个路径；永远成功，并返回 overlaps |
| hive guard src/auth.ts | 公告一次工具调用涉及的路径（永远成功，绝不阻塞工具） |
| hive board | 谁此刻在做什么 |
| hive renew / hive release | 保持公告新鲜，或清除自己的公告 |
| hive mode freeze --reason "tests red" | 让 runner 暂停派发（建议性；绝不阻止写入） |
| hive lesson add --scope "src/**" --evidence <sha> "..." | 写下一个经验 |
| hive lesson record --lessons <ids> --outcome pass\|fail [--task T] | 任务结束后给被召回的经验打分（原子计数 + 事件） |
| hive lesson stale [--days 90] [--json] | 列出经验已衰减的教训（只读，不删除） |
| hive recall src/auth.ts | 读取前人关于这个路径的经验 |
| hive verdict <sha> --result pass\|fail --note "..." | 把测试裁决挂到提交上（git notes） |
| hive claim conflict/<id> | 公告你正在处理 merge-on-commit 记录下来的冲突 |
| hive events prune --before <ISO8601> [--keep N] [--dry-run] | 清理旧事件日志行；先备份再原子替换 |

## 安装

```bash
npx hive-consensus init        # 安装只做公告的 pre-commit 钩子，创建 .hive/，追加 AGENTS.md
npx hive-consensus doctor      # 检查 git、钩子、当前公告和安装记录
```

`hive init` 是幂等的，升级后可以放心重跑。它只安装一个钩子 `pre-commit` 和仓库状态。
钩子的唯一职责是公告这次提交：把 staged 路径发到公告板、追加一条 `commit_announce`
事件，若这些路径此刻也有人正在写，就打印一行 overlap 提示。它**永远 exit 0**，从不
修改 index 或源码。提交时它按和 merge-on-commit 钩子相同的顺序解析 hive-consensus：
仓库 `node_modules/.bin` → PATH → `npx --yes hive-consensus@latest`；三者都失败才打印
具体原因，提交继续。

钩子会把自己替换掉的那个钩子（通常是 merge-on-commit）链在后面，链最多两层；如果
之后别的工具又把 hive 包了一层，`hive init` 会原地刷新 hive。1.4.x 的旧安装会被
清理：移除旧的 `pre-merge-commit` 和 `reference-transaction` 钩子（如果它们替换过
别人的钩子，就把那个钩子还回去），并删除无版本号的 `*.hive-previous` 备份。从 1.5.0
起，hive-consensus 不再拦截提交、合并或 ref 更新。

### 安装记录

`hive init` 写 `.hive/config.json` —— 一个可移植的记录，不是共识状态：

```json
{ "schemaVersion": 2, "hive": "hive-consensus", "version": "1.5.0", "installedAt": "2026-12-04T00:00:00.000Z" }
```

它不保存 node 或 checkout 路径，因此可以安全提交。1.2.0 及更早写下的文件（带绝对
`cli`/`node` 路径）会在下次读取时原地迁移，并记录一条 `migrate` 事件。如果确实想记录
本机路径，`hive init --pin <path>` 是显式的 opt-in。

## 60 秒演示

两个智能体，一个文件，谁也不等谁：

```bash
# agent A 先公告
HIVE_AGENT=agent-A hive claim src/auth.ts --task "refactor auth"
# announced agent-A src/auth.ts for 5m00s

# agent B 公告同一个路径：照样成功
HIVE_AGENT=agent-B hive claim src/auth.ts --task "add tests"
# announced agent-B src/auth.ts for 5m00s
# [hive] also announced by agent-A: src/auth.ts (refactor auth) — continuing; merge-on-commit reconciles the change

HIVE_AGENT=agent-B hive board
# AGENT    STATE    TASK           FILES        AGE
# agent-A  working  refactor auth  src/auth.ts  2s ago
# agent-B  working  add tests      src/auth.ts  0s ago
```

两人分别提交。merge-on-commit 在提交时做三方合并；如果改动真的撞上，冲突会以标记的
形式留在文件里，由智能体解决——不会有改动被悄悄丢掉。

```bash
HIVE_AGENT=agent-B git commit -am "add tests"
# [hive] commit announced 1 path(s); also announced by agent-A — continuing, merge-on-commit reconciles the change
```

## 共享知识与经验（集体记忆）

公告板告诉智能体 **现在**发生什么；记忆告诉它**以前**发生过什么。两者都是共识的一部分，
工作流把它们当成一对：**收工写、开工读。**

```bash
# 收工时，把学到的写下来
hive lesson add --scope "src/auth/**" --evidence 4a1f2c \
  "Token 只在中间件里读一次，handler 拿不到原始 token。"
hive lesson add --scope "**/*.test.ts" "先跑聚焦测试：npm test -- --grep <name>。"

# 开工时，先读前人已经写下的经验
hive recall src/auth.ts         # 范围命中这个路径的经验
hive recall "token middleware"  # 正文提到这段文字的经验
```

经验是 `.hive/lessons/` 下的小 markdown 文件，带 scope、evidence 和状态
（hypothesis、confirmed、stale、promoted）。它们随仓库一起走。角色及其契约
（`.hive/roles/*.md`）、提交上的 verdict 注记、mode ref 一起构成集体记忆：后来加入的
智能体继承同一份事实，而不是重新踩一遍坑。

每条经验的 frontmatter 还带一份"经验值"：`recalls`、`wins`、`losses` 和 `lastUsedAt`。
`hive recall` 会累计召回次数，并优先返回胜负记录更好的经验；任务结果通过命令显式记录：

```bash
# 任务结束后，给被召回过的经验记一笔
hive lesson record --lessons <id[,id...]> --outcome pass --task <task-id>
hive lesson record --lessons <id> --outcome fail
# 同一个 --task 与 outcome 重跑是幂等的，流水线重试不会重复计数

# 哪些经验已经衰减？（只读：不修改、不删除）
hive lesson stale --days 90
hive lesson stale --json
```

`hive lesson stale` 列出"至少两次失败且零胜"或"超过 N 天未使用"的经验（从未使用过的
经验回退到文件 mtime）。`recall` 先按 `wins - losses` 排序，同分按最近使用时间，并记一条
`lesson_recalled` 事件。`lesson record` 先校验整批 id 再写入：跨进程锁 + 逐文件原子替换，
批内后续写入失败会回滚，成功后追加一条 `lesson_outcome` 事件。

整体日常运维地图（归档已终结任务、跨仓只读订阅）见
[hive docs/OPERATIONS.md](https://github.com/d86e/hive/blob/main/docs/OPERATIONS.md)。

## 公告是怎么写的

公告是 refs/hive/v1/lease/<path> 里的一个 JSON blob：公告者（含 instance）、任务和过期
时间。写公告是一次比较并交换（CAS）：

1. **一次性**读出当前公告（sha 和 blob 一起）；
2. 计算 `overlaps`：key 与本次路径相同或是其祖先/后代目录的未过期公告，但要排除
   自己的同一次工作（同一智能体且同一 task：重试不会把自己报成重叠；同一智能体的不同
   task 仍然会报）。overlaps 返回给调用方（并打印提示），但不会因此拒绝公告；
3. 用 `git update-ref` 写入新公告，并发的公告会被干净地替换，而不是写坏 ref；
4. 多个路径在同一个 `update-ref --stdin` 事务里写入；有界重试之后以最后写入者为准，
   因此公告不会失败。

renew 和 release 同样是 compare-and-swap：renew 按读到的 sha 重写 `expiresAt`，release
用 `git update-ref -d <ref> <old-sha>` 删除。因此一个过期进程无法清除或延长另一个
智能体刚刚替换过的公告。公告过期后不再被报告，并在该 key 下次公告时被替换；release
会真正删除 ref。没有任何人需要等待它。

key 会编码进 ref 路径，并固定带一个叶子组件：src/auth.ts 的公告位于
refs/hive/v1/lease/src/auth.ts/__key__。这个叶子避免了目录公告（src）和其中文件公告
在 ref 存储里无法共存（同一段路径不能既是 ref 文件又是目录）。

## Scope 硬边界（按需开启，fail-open）

runner 可以给持有任务卡的 worker 一个硬边界：pre-commit 钩子会拒绝落在任务范围之外的
暂存路径；人类、女王或没有导出环境变量的场景仍保持 announce-only 行为：

```bash
# 由 runner 为任务卡 worker 导出（人类不用设）
export HIVE_TASK_ID=card-42
export HIVE_TASK_SCOPE='["src/auth/**","tests/auth/**"]'
export HIVE_SCOPE_ALLOW='["docs/generated/**"]'   # 可选，JSON 数组或逗号分隔
export HIVE_SCOPE_ENFORCE=0                          # 显式关闭
```

- 每个暂存路径都会与 `HIVE_TASK_SCOPE` 匹配：普通条目按目录前缀处理（`src` 覆盖
  `src/auth.ts` 与 `src/db/schema.ts`）；`*` 只匹配单个路径段，`**` 跨段，`?` 匹配
  单个字符。纯 JavaScript 实现、零依赖，在合并与机械回收之前毫秒级完成。
- `.hive/` 与 `HIVE_SCOPE_ALLOW` 条目永远放行。
- 越界会以 exit 1 拒绝提交，并打印任务 id、越界文件、声明的 scope 以及建议（把文件
  撤出暂存，或让女王扩大该任务的 scope）。
- 没有 `HIVE_TASK_ID`、scope 为空或解析失败、`HIVE_SCOPE_ENFORCE=0`、以及任何内部
  异常都会跳过检查（fail open）：公告机制绝不应因为环境变量坏了而弄坏一次提交。

## 裁决与 CI

测试运行器不属于 hive：CI（或充当裁判的智能体）把裁决记到提交上，再翻转 mode。整个过程
不写代码、不改历史——裁决是 git note，mode 是一个 ref。

~~~bash
if npm test; then
  hive verdict HEAD --result pass
else
  hive verdict HEAD --result fail --note "see CI job 4712"
  hive mode freeze --reason "red build"
fi
~~~

freeze 是建议性的调度策略：supervisor 暂停派发新任务，但绝不阻止任何人写文件。测试
恢复后清除：

~~~bash
hive mode free
~~~

## 与 merge-on-commit 的分工

两个工具各管一段：hive-consensus **公告**，merge-on-commit **合并**。

1. `pre-commit`（hive）：把 staged 路径公告到公告板；默认永不拦截，除非开启的 Scope 硬边界
   拒绝了某个暂存路径（见上节）。
2. `pre-commit`（merge-on-commit，链在后面）：把陈旧内容三方合并进这次提交；真正的冲突
   会带着标记一起提交，由智能体在后续提交里解决。

`hive init` 会安装自己的钩子，并把它替换掉的钩子链在后面（hive -> previous）；
merge-on-commit 也安装自己的钩子并链上它替换掉的钩子。最终链最多两层：

- 先装 `moc` 再装 `hive`：hive 链 moc（hive -> moc）；
- 先装 hive 再装 moc：moc 链 hive（moc -> hive）。再跑 `hive init` 会识别出 hive 已经
  在 moc 包装里，原地刷新，不会叠第三层，也不会改坏 moc 的 previous 文件；
- 会成环或超深的链会被扁平化并给出警告；运行期守卫在成环时跳过公告（exit 0），既不
  fork 也不阻塞。

提交路径现在归 merge-on-commit 管；hive-consensus 不再安装 pre-merge-commit 或
reference-transaction。

## 边界

- **不是把别的智能体挡在文件外的机制。** 它是公告板；同一个文件有多条公告是常态。
- **默认单机。** refs 会随 git push 走，但不会自动 fetch。
- **每个工作进程应有唯一身份。** 每个工作进程一个 HIVE_AGENT；如果 runner 必须复用
  一个智能体名，就给每个工作进程不同的 HIVE_INSTANCE，让公告可区分。
- **钩子是可绕过的**（--no-verify、libgit2 提交、直接 push refs）。`hive board` 和
  事件日志是审计线索。
- **经验是纯文本。** 没有 embedding，排序只看 scope 匹配与新旧。

## 设计说明

- [SPEC.md](SPEC.md) —— ref 布局、blob schema、公告/overlap 语义、退出码、事件 schema。
- 所有写入都走 git update-ref，git 之外没有状态。
- hive 从不读写你的源码。

## License

MIT
