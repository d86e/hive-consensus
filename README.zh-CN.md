# hive-consensus

[English](README.md) · **简体中文**

[![CI](https://github.com/d86e/hive-consensus/actions/workflows/ci.yml/badge.svg)](https://github.com/d86e/hive-consensus/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![git](https://img.shields.io/badge/git-%3E%3D2.40-orange.svg)](https://git-scm.com/)

**多个 agent 共用一个 git 仓库时，没有任何机制阻止两个人干同一件事，也没有机制阻止它们悄悄互相覆盖。hive-consensus 给它们一层无服务端的协调状态——租约、看板、收敛模式和共享教训——全部存在 git ref 里。**

没有服务端、没有锁服务、没有数据库。所有状态都是你已有仓库里的 ref 或文件：

```
refs/hive/v1/lease/<path>      谁能写这个路径，到什么时候
refs/hive/v1/board/<agent>     每个 agent 现在在干什么
refs/hive/v1/mode              free，或测试红了之后的 freeze
.hive/lessons/*.md             一个 agent 学到的东西，留给下一个
```

因为是 git，一次 git push 就把租约和代码一起带走，谁 fetch 谁看到同一块看板。

> 约 1.7k 行源码 · 零依赖 · git >= 2.40

**给谁用**：多个 agent（或 agent 加人）共用一个 checkout；不允许多干一遍的蜂群；不想为了协调而搭服务的人。

**不给谁用**：需要强互斥的场景（租约是礼貌，不是锁）；跨机器集群协调（ref 需要 push/fetch 循环）；只有一个 agent 的项目。

---

## 问题

两个 agent 都读了 src/auth.ts，都开始重构，都提交。其中一个静默输了——更糟的是，两人各花十分钟，产出一个没人要的冲突。

git 完全不知道别人在干活：没有"谁在做什么"，没有"我能不能碰这个"，没有"停，测试红了"。

## 它做什么

| 命令 | 效果 |
| --- | --- |
| hive claim src/auth.ts --task "重构 auth" | 租下这个路径 5 分钟；被别人持有则退出码 2 |
| hive board | 谁在做什么、租约还剩多久 |
| hive renew / hive release | 续期 / 释放 |
| hive mode freeze --reason "测试红了" | 停止接受新认领，直到流水线恢复 |
| hive lesson add --scope "src/**" --evidence <sha> "…" | 记一条经验 |
| hive recall src/auth.ts | 别人对这个路径学到过什么 |
| hive verdict <sha> --result pass\|fail --note "…" | 给某个提交挂测试判定（git notes） |
| hive claim conflict/<id> | 认领 merge-on-commit 记下的冲突 |

## 安装

```bash
npx hive-consensus init        # 装三个钩子、建 .hive/、往 AGENTS.md 追加说明
npx hive-consensus doctor      # 检查 git、钩子及其链、当前模式和安装记录
```

### 安装记录

`hive init` 会写 `.hive/config.json`——一份可移植的记录，不是协调状态：

```json
{ "schemaVersion": 2, "hive": "hive-consensus", "version": "1.4.1", "installedAt": "2026-12-04T00:00:00.000Z" }
```

里面不写 node 路径、也不写 checkout 路径，所以可以放心提交：换一次 clone 或用全局
安装都还能用。1.2.0 及更早写下的文件（含 `cli`/`node` 绝对路径）会在下一次读取时
原地迁移，并向 events 记一条 `migrate`；`hive init` 会直接重写这份记录。确实想记下
本机路径时，`hive init --pin <path>` 是唯一的显式入口——之后 `hive doctor` 会提醒：
换一台机器需要重新 init。

装好的钩子同样是可移植的：钩子运行时才解析 hive-consensus（仓库内
`node_modules/.bin` → PATH → `npx --yes hive-consensus@latest`），而不是写入安装
机器的绝对路径。全都解析不到时**拒绝（fail-closed）**并给出修复命令——钩子跑不起来
的仓库不会被静默放行。`hive init` 会安装三个钩子：`pre-commit`、
`pre-merge-commit`、`reference-transaction`。升级 hive-consensus 后请再跑一次
`hive init`，让已有 checkout 装上新的钩子（缺钩子时 `hive doctor` 会报 FAIL）。

安装是链感知的：被替换的钩子只从 `<hook>.hive-consensus-previous` 链接（不会链接旧
版本留下的无版本后缀文件），整条链最多两层。如果别的工具后来包住了 hive，`hive init`
会原地刷新 hive 而不是再叠一层；如果现有链会成环或超过两层，init 会拍平成单个 hive
钩子并提示重跑另一个工具的 init。`hive doctor` 会报告每个钩子的链深度，成环则 FAIL。

## 60 秒体验

```bash
# agent A
HIVE_AGENT=agent-A hive claim src/auth.ts --task "重构 auth"
# granted agent-A src/auth.ts for 5m00s

# agent B
HIVE_AGENT=agent-B hive claim src/auth.ts
# hive: src/auth.ts — agent-A holds it, 4m58s left (重构 auth)
# 退出码 2

HIVE_AGENT=agent-B hive board
# AGENT    STATE    TASK       FILES        AGE
# agent-A  working  重构 auth  src/auth.ts  2s ago
```

真正让它"跑得起来"的是：**钩子会拒绝提交或分支更新里你没持有的路径。**

```bash
HIVE_AGENT=agent-B git commit -am "我也来重构 auth"
# [hive] src/auth.ts is leased to agent-A (298s left): 重构 auth
# [hive] commit refused. Wait for expiry, use another path, or set HIVE_DISABLE=1 to override.
```

强制需要身份：export HIVE_AGENT（或 git config hive.agent）。没有身份时钩子**条件拒绝**——
只有当这次提交的路径被某个 live 租约覆盖时才拒绝；没有租约的普通仓库照常提交。多个
worker 共用同一个 agent 名（例如共享的 runner 身份）时，必须各自设置不同的
**HIVE_INSTANCE**：租约属于 (agent, instance) 对，同名不同实例的 worker 不再互相覆盖、
也不再互相"作证"。

### 钩子覆盖哪些操作

| 操作 | 钩子 | 路径被别人持有时是否拒绝 |
| --- | --- | --- |
| `git commit`、`--amend`、部分提交 | pre-commit | 是 |
| 生成 merge commit 的 merge | pre-merge-commit | 是 |
| fast-forward merge | reference-transaction | 是 |
| cherry-pick、revert、rebase | reference-transaction | 是 |
| 其它分支 ref 更新（reset、branch -f） | reference-transaction | 是 |

目录租约覆盖其下所有路径：`src` 的租约与 `src/auth.ts` 上的租约/提交互斥，反过来也一样。

## 判定与 CI

测试跑不跑、由谁跑，都不是 hive 的一部分：CI（或一个 judge agent）把判定记到提交上，再翻转模式。它不改代码、不改历史——判定是 git note，模式是一个 ref。

~~~bash
if npm test; then
  hive verdict HEAD --result pass
else
  hive verdict HEAD --result fail --note "见 CI job 4712"
  hive mode freeze --reason "构建红了"
fi
~~~

测试转绿后解除：

~~~bash
hive mode free
~~~

## claim 怎么实现

租约就是 refs/hive/v1/lease/<path> 里一个 JSON blob，认领是一次 CAS：

1. **只读一次**当前租约（sha 和 blob 一起拿）；
2. 还活着且属于别的身份 → 拒绝（退出码 2）；父目录（或正在认领目录时的子路径）上有
   别人的 live 租约也拒绝——`src` 的租约覆盖 `src/*`；
3. 否则用 git update-ref <ref> <new> <old> 拿下，old 就是同一次读取得到的 sha
   （不存在则为全零）；这样窗口内被别人回收的租约会让事务失败，而不是被覆盖；
4. 多个路径在同一个 update-ref --stdin 事务里提交，要么全拿，要么全不拿。

renew 和 release 也是 CAS：renew 用读到的 sha 重写 expiresAt，release 用
`git update-ref -d <ref> <old-sha>` 删除。因此过期的旧持有者既不能续期、覆盖，也不能
删掉别人刚接手的租约。

key 会带一个固定的叶子段写进 ref 路径：src/auth.ts 的租约落在
refs/hive/v1/lease/src/auth.ts/__key__。这个叶子段是为了避免"目录的租约"和"目录里文件的租约"
在 ref 文件系统里撞车——否则 git 会因为"该位置已是文件、无法创建目录"而拒绝创建 ref。

过期的租约可以直接抢：**租约是效率工具，不是锁。** 真发生了双写，代码也不会丢——merge-on-commit 会合。

## 协调状态不是代码

租约、看板、模式、事件日志都不碰工作区。它们是 ref 和 .hive/ 下的文件，所以不会产生冲突，也不会让 git status 里冒出"被改的源码"。

## 和 merge-on-commit 共存

两个工具都装 .git/hooks/pre-commit，设计上的顺序是：

1. **hive** —— 身份与租约门禁；提交别人持有的路径会在这里被拦下；
2. **merge-on-commit** —— 对陈旧内容做三方合并，再让提交继续。

hive init 把自己装成钩子并链接被替换的钩子（两层：hive -> previous）；merge-on-commit
同理（moc -> previous）。无论先装哪个，最终的链最多两层：

- 先装 moc 再装 hive：hive 链接 moc（hive -> moc）；
- 先装 hive 再装 moc：moc 链接 hive（moc -> hive）。此时再跑 `hive init` 会发现 hive
  已经在 moc 包装内部，于是原地刷新 hive，链保持两层——不会叠第三层，也不会改坏
  moc 自己的 previous 文件；
- 会成环或超过两层的链会被拍平成单个 hive 钩子并给出告警，因此交替 init 不可能在
  提交时无限 fork；想要恢复两层链就重跑另一个工具的 init；
- 最后一道保险：同一个 shim 在一条链里第二次被调用时直接拒绝执行（提示
  `fix: hive init`），即使有人手改出环也会快速失败而不是挂死。

hive 另外安装 pre-merge-commit 与 reference-transaction 钩子；同名旧钩子会被接到 hive
之后，reference-transaction 的 stdin 会缓存后重新喂给它。

## 限制

- **不是互斥原语**：租约会过期，慢 agent 可能活过自己的租约。
- **默认单机**：ref 会随 git push 走，但没人自动 fetch。
- **身份必须按 worker 唯一**：每个 worker 用自己的 HIVE_AGENT；若 runner 必须复用同一个
  agent 名，就给每个 worker 不同的 HIVE_INSTANCE。租约属于 (agent, instance) 对。
- **钩子可绕过**（--no-verify、IDE 的 libgit2 提交、直接 push ref）：hive doctor 和 hive board 是审计口。
- **教训只是文本**：没有向量、没有排序，只有 scope 匹配和时效。

## 设计说明

- [SPEC.md](SPEC.md)：ref 布局、blob 结构、CAS 与 TTL 语义、退出码、事件格式。
- 所有写都走 git update-ref，git 之外没有任何状态。
- hive 从不读写你的源码文件。

## 许可

MIT
