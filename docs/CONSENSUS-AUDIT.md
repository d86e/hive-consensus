# hive-consensus 共识机制有效性审计（1.2.0）

- **审计对象**：hive-consensus 1.2.0，git 快照 `a9c87a6`（= 1.2.0 发布代码；父提交 6c52909 为 release commit）。审计期间 master 已前进到 `9a557ca`（1.3.0，config/hook 可移植性）与 `72d5b2e`（engines）。对 `src/lease.js src/refs.js src/hooks.js src/guard.js src/git.js src/board.js src/events.js src/mode.js` 执行 `git diff a9c87a6 HEAD` 为空，因此本文关于租约/CAS/hook 的结论同样适用于当前 main；1.3.0 的 hook 解析器变化单独在 §9 标注。
- **审计方式**：只读仓库；把 1.2.0 快照用 `git archive` 解到 /tmp，在其上建临时 git 仓库、起并发子进程、用 `git for-each-ref` / blob 内容判定状态。故障注入全部通过 **PATH 前置的 git 包装器**（只做延迟或门闩，不改被测代码），并给 hook 加打点来证明 hook 是否被调用。
- **环境**：macOS（arm64）、git 2.56.0、node v24.14.0、真实文件系统（含一次 3 MiB 写满磁盘镜像实验）。
- **规模**：25 组实验、82 个用例（清单见附录 B）。

---

## 0. 结论摘要

**一句话**：CAS 写入本身是原子的，但三个前提不成立——(a) "判定输入"到"写 ref"之间的状态会变；(b) "谁算 holder"只靠一个可共享、可缺失的字符串；(c) "提交时强制"只覆盖 git commit 这一条路径。再叠加 renew 永远失败、release 无 CAS、目录租约没有包含语义，结果是：**租约 5 分钟后必然失效；任何未带 HIVE_AGENT 的进程可提交；共享 dsh 身份时互斥完全消失；merge/rebase/cherry-pick/revert 全部绕过闸门。作为"防静默覆盖"的机制，当前版本不可依赖。**

分级：**7 BLOCKER / 10 MAJOR / 8 MINOR**。

已验证有效的安全底线（这些**不是**问题，避免误伤）：

| 验证点 | 实验 | 结果 |
| --- | --- | --- |
| 同一路径 8 进程并发 claim（fresh key），40 轮 | E2 | 每轮恰好 1 个 winner，0 次双授予 |
| 多 key 事务在 2 agent 争用下 30 轮 | E15b | 原子，失败方不留任何 ref |
| 重试 5 次耗尽 | E15 | 失败关闭（exit 2），不留 ref，事件 claim_failed |
| guard 收到非法/空 stdin、无法识别路径 | E16 | 一律 exit 2 拒绝（fail-closed） |
| guard 对绝对路径/../穿越 | E16 | 一律 exit 2 拒绝 |
| 只读 .git/objects、只读 .git/refs、磁盘满 | E14/E26 | 均非零退出且不产生 ref（fail-closed） |
| events.jsonl 并发追加（60 短行；24×200 KB 行） | E11 | 0 行损坏 |
| unborn HEAD 的首次 commit | E25b | 正常 |
| pack-refs 后 claim/release；gc 与顺序 claim | E13b | 20 轮无异常 |
| hash-object 与 update-ref 之间 gc --prune=now | E13 | git update-ref 拒绝不存在的 object，不会产生悬空租约 ref（该竞态不成立） |
| 1.2.0 hook 解析不到 CLI（安装目录被移动） | E24 | commit 被拒（fail-closed；属可用性问题，见 M8） |

---

## 1. 分级汇总

| ID | 级别 | 结论 | 证据 |
| --- | --- | --- | --- |
| B1 | BLOCKER | renew 永远失败：写事务把 old=undefined 当全零 SHA（语义是"ref 必须不存在"），`hive renew` 恒 exit 2 且 stderr 为空；所有租约按 TTL 硬过期 | E1, E20 |
| B2 | BLOCKER | release 删除 ref 不带 old SHA（非 CAS）：过期回收竞态中可删掉另一个 agent 刚拿到的租约，随后提交无保护 | E4 |
| B3 | BLOCKER | HIVE_AGENT 缺失时 pre-commit 直接放行；且指定了 git config hive.agent 也照样放行（实现只检查 env，违反 SPEC §6.2） | E7, E7b |
| B4 | BLOCKER | 共享身份（DSH 里常见的 dsh）下互斥消失：同 identity 的 live lease 被 claim 静默覆盖，guard 自持放行，hook 按字符串相等放行 → 两个进程都能提交同一文件 | E5, E5b |
| B5 | BLOCKER | claim 不检查祖先/后代租约，findLeaseFor 只取"最近一条"：目录租约可被子路径租约遮挡，子租约持有者可提交父租约覆盖的文件；目录租约形同虚设 | E6, E6b |
| B6 | BLOCKER | pre-commit 只被 git commit（含 amend）调用：merge（含 ff）、cherry-pick、revert、rebase 全部绕过，实测 hook 调用次数 0，文件在 live lease 下被改 | E9c |
| B7 | BLOCKER | **仅当前 main / 1.3.0 引入**：hook 解析不到 CLI 时打印一行后 exit 0（fail-open）。1.2.0 的绝对路径 shim 相反是 fail-closed | E23, E24 |
| M1 | MAJOR | claim 的 CAS old 来自第二次读取（readRef 判定、refSha 重读），过期租约回收窗口内可双授予；自然并发 60 轮命中 1 次 | E3, E3b |
| M2 | MAJOR | freeze 是"读后行动"：claim 已读 free 后停在窗口内，freeze 写入后 claim 仍 granted；--force 绕过不留任何事件；且 hook 完全不检查 mode，freeze 期间提交照常 | E10 |
| M3 | MAJOR | guard 符号链接逃逸：仓库内 symlink 指向外部目录时，guard 对 link/pwn.ts 签发租约并 exit 0，实际写入发生在仓库外 | E16b |
| M4 | MAJOR | --max-leases 折叠到公共目录 = 过度授权：40 个已声明文件被折叠成 src/gen 一条租约，覆盖整目录未声明文件；同时因 B5 该租约又挡不住精确子路径 claim | E6b |
| M5 | MAJOR | board 的 offline 只看 board updatedAt（15 分钟），与 lease 是否有效无关：live 1h 租约的持有者会从 hive board 消失，但别人仍被它阻塞 | E17b |
| M6 | MAJOR | 未设 identity 时 agentId 回退到 host:pid：下一个进程的 claim/renew/release 身份都变，自己的租约无法续/释放，board 每个进程一行 | E17 |
| M7 | MAJOR | 不可读租约 blob 被当作"无租约"：readRef 在 cat-file 失败时返回 null，listLeases 过滤掉 → hook fail-open；claim 则退化成 CAS 零值失败 5 次后 "* — unavailable" | E13c |
| M8 | MAJOR | 1.2.0 的 hook 把 node 与 checkout 绝对路径写死：安装位置一变，所有 commit 都被 node "Cannot find module" 拒绝（fail-closed 的可用性事故；1.3.0 修了这一点但引入 B7） | E24 |
| M9 | MAJOR | expiresAt 损坏（不可解析）时 isExpired 的 NaN 比较恒为 false → 租约永不过期（"NaNs left"），只能手工删 ref；availability DoS | E22 |
| M10 | MAJOR | 过期判定使用本机 wall clock，无单调时钟/无 skew 容忍；租约 ref 会随 push 跨机传播，+1h 偏差导致多阻塞 1h，-1h 偏差导致持有者仍在工作时被抢 | E22 |
| m1 | MINOR | 重试耗尽只报 "* — unavailable"，不区分"竞争激烈/坏 ref/IO 错误"，无 holder 信息 | E15 |
| m2 | MINOR | HIVE_DISABLE=1 与 --no-verify 绕过不留事件；README 称 board/doctor 是审计线索，但这两处无痕 | E7c |
| m3 | MINOR | events.jsonl 是 best-effort：.hive 只读/磁盘满时操作成功但审计静默丢失 | E11b, E26 |
| m4 | MINOR | .git/**、.hive/** 不需要租约：guard 对 .git/hooks/pre-commit 直接 exit 0 且不签租约，agent 可无痕改写 hook 关闭全部强制 | E16c |
| m5 | MINOR | guard 路径提取启发式：存在 tool_input 时忽略顶层 file_path；若真实目标是顶层字段，guard 会签错路径/漏签 | E16d |
| m6 | MINOR | CLI 边界：claim /etc/passwd 被静默当成仓库相对 key etc/passwd；同一路径在一次 claim 里重复出现会整体 exit 2；claim "." / "../x" 报错 | E25 |
| m7 | MINOR | kill -9 后租约最长阻塞满 TTL（默认 5 分钟），没有 reap/gc 命令；renew 又坏（B1），等于没有 keepalive | E12 |
| m8 | MINOR | board 一个 identity 一行：同 identity 两进程互相覆盖 pid/files；release 触发的 unpublish 以"该 identity 已无租约"为条件，跨进程语义含糊 | E17c |

---

## 2. 审计目标 1：claim 的 CAS

### 2.1 并发 claim 同一路径：fresh key 下只有一个赢家（PASS）

方法：临时仓库，8 个进程同时 `HIVE_AGENT=agent-X hive claim src/race.ts --ttl 2m`，每轮先删 lease ref，共 40 轮；用 stdout "granted" 与 `git for-each-ref` 检查是否每轮恰好一个 ref。

~~~
E2: 8 agents race the same key, 40 rounds, no injected delays
  rounds=40 multi-grant rounds=0
  granted-count histogram: all rounds exactly one grant
  final refs: ["src/race.ts"]
~~~

结论：update-ref --stdin 事务 + CAS 在此场景成立，符合 SPEC §4。

### 2.2 多 key 事务原子性（PASS）

A 同时 claim [k1,k2]、B 同时 claim [k2,k3]，30 轮并发（每轮先清 ref），检查失败方不得留下任何 ref、胜者必须持有整组 key：

~~~
E15b: multi-key transaction atomicity under two-agent contention
  rounds=30 winner histogram={"A":0,"B":30} anomalies=0
~~~

（30 轮均为 B 先赢 k2，A 整体回滚；没有出现 A 只拿 k1、B 只拿 k3 的部分状态。）

### 2.3 重试耗尽：安全但不可诊断（MINOR m1）

后台同 identity 进程每几毫秒改写同一 lease ref（模拟持续竞争），让每次 CAS 都失败，claim 跑满 5 次：

~~~
$ HIVE_AGENT=agent-A hive claim src/retry.ts
exit=2 stderr="hive: * — unavailable"
refs: ["src/retry.ts"]   （claim 方没有留下 ref，是后台 writer 的）
events: ["claim_failed"]
~~~

结论：失败关闭、无部分写入；但 stderr 无法区分竞争/坏 ref/IO 错误，只报 "* — unavailable"。

### 2.4 readRef 与 refSha 之间的 TOCTOU：可双授予（MAJOR M1）

代码：`src/lease.js:70` 的 `old: current ? refSha(repo, ref) : null` 在 readRef 之后**又读一次**。SPEC §4 要求 CAS 对照第 1 步读到的值；实现对照的是第二次读到的值。因此当租约已过期时（current 存在 → 走 refSha 分支），窗口内别人完成了 reclaim，本进程会拿新 holder 的 sha 做 old，覆盖成功。

**注入实验**（git 包装器只延迟 B 进程的第二次 `rev-parse --verify <ref>`，模拟一次 400 ms 调度停顿；A/C 无延迟）：

~~~
E3: claim() TOCTOU on expired-lease takeover
$ A claims --ttl 1s                    -> granted agent-A
（1.3s 后，租约过期）
B（延迟 refSha）与 C 同时 reclaim：
  C at +323ms: exit=0 granted agent-C src/auth.ts for 2m00s
  B at +755ms: exit=0 granted agent-B src/auth.ts for 2m00s
  leases now: src/auth.ts => agent-B
  C re-claims later: exit=2 hive: src/auth.ts — agent-B holds it, 1m59s left
~~~

**自然并发**（无注入，每次先写一个已过期的租约，再让 6 个 agent 同时 claim，60 轮）：

~~~
E3b: natural reclaim race on an EXPIRED lease (no fault injection)
  rounds=60 agents-per-round=6 expired-lease reclaim
  rounds with >1 granted agent: 1
  examples: [{"round":7,"granted":["agent-c","agent-f"]}]
~~~

结论：C 拿到 granted 后其租约被 B 静默覆盖（C 的 "granted" 是假的）；C 后续 commit 会被 B 的 live lease 拦住，因此单靠这一条不会造成静默丢改动，但已破坏 claim 的协议语义，并会把失败推迟到 commit 阶段（浪费写代码的时间）。**修复**：readRef 一次返回 {sha, value}，CAS 用同一个 sha；见 §11 的修复方案。

### 2.5 packed-refs 与 GC（基本 PASS；损坏 blob 例外见 M7）

- pack-refs 后 claim/release/再次 claim：正常。
- `git gc --prune=now` 与顺序 claim 交错 20 轮：0 异常。
- hash-object 写 blob 后、update-ref 之前跑 `git gc --prune=now`：我们用它尝试制造"ref 指向被剪枝 blob"。实测 **git update-ref 会拒绝不存在的 object**：

~~~
$ git update-ref refs/hive/v1/lease/x/__key__ 1111...1111
fatal: update_ref failed ... trying to write ref ... with nonexistent object
exit=128
~~~

因此该 gc 竞态**不会**产生悬空 ref；claim 会在重试后成功/失败关闭。真正的问题是**已存在但读不出来的 blob**（磁盘损坏、partial clone 等），见 §5.4 与 M7。

---

## 3. 审计目标 2：租约语义

### 3.1 renew 永远失败（BLOCKER B1）

~~~
$ HIVE_AGENT=agent-A hive claim src/auth.ts --ttl 5m --task t1
granted agent-A src/auth.ts for 5m00s
$ HIVE_AGENT=agent-A hive renew src/auth.ts --ttl 10m ; echo exit=$?
exit=2        （stderr 为空）
refs: src/auth.ts expiresAt=2026-12-03T21:46:25.360Z   （与 renew 前完全相同）
events: ["claim@agent-A"]                              （没有任何 renew 事件）
~~~

根因：`src/refs.js:92` 对 `update.old === undefined` 使用 `zero(blob)`，而 `git update-ref --stdin` 的语义是"该 ref 必须不存在"；`src/lease.js:95-110` 的 renew 构造 update 时根本没有传 old。可独立复现同一语义：

~~~
$ git update-ref --stdin <<EOF
start
update refs/hive/v1/lease/src/auth.ts/__key__ <new> 0000000000000000000000000000000000000000
prepare
commit
EOF
fatal: prepare: cannot lock ref '.../__key__': reference already exists
~~~

**后果**（E20，两个 agent 都使用 1s TTL 模拟默认 5 分钟）：

~~~
$ A: claim src/auth.ts --ttl 1s            -> granted
$ A: renew src/auth.ts --ttl 1h            -> exit=2（无 stderr）
$ B（A 过期后）: claim src/auth.ts --ttl 1s -> granted
$ B: commit "B work"                        -> exit=0
（B 的租约也过期，A 从未停止工作）
$ A: commit "A work"                        -> exit=0
final src/auth.ts = "A final work\n"
log = ["A work","B work","hive install","base"]
events = ["claim@agent-A","claim@agent-B"]   （没有任何阻塞/告警）
~~~

即：默认 TTL 5 分钟后，A 的提交不再受保护，B 已提交的内容被 A 的提交静默替换。README 承诺的 "renew long tasks" 完全不可用。**这是整套机制最核心的静默丢失路径。**

### 3.2 release 删除不是 CAS（BLOCKER B2）

代码：`src/lease.js:114-127`，`deleteRef(repo, ref)` 没有传 old（`src/refs.js:77-84` 在 old 为空时执行无条件的 `git update-ref -d ref`）。release 的 readRef 判定 agent 属于自己之后才删，但读与删之间对象可能已被别人 reclaim。

注入实验（A 的租约 ttl 1s；过期后 A 的 release 在删除前被延迟 400 ms；窗口内 B reclaim）：

~~~
$ A: claim src/auth.ts --ttl 1s         -> granted agent-A
（1.3s，过期）
$ B: claim src/auth.ts --ttl 2m         -> exit=0 granted agent-B
   leases while A's release is parked:  src/auth.ts => agent-B
$ A: release（延迟后执行）              -> exit=0 "released src/auth.ts"
   leases after A's release: (none)      <-- B 刚拿到的租约被删掉

随后：
$ B: commit（B 认为自己持有租约）        -> exit=0
$ C: commit（无 live lease，hook 放行）  -> exit=0
final src/auth.ts = "from-C\n"
log = ["C change","B change","hive install","base"]
events = ["claim","claim","release"]
~~~

B 从未收到任何通知；B 的已提交内容在树中被 C 的提交静默替换。**修复**：`git update-ref -d <ref> <oldSha>` 做 CAS 删除；失败则返回 notMine。

### 3.3 文件租约 vs 目录租约：没有包含语义（BLOCKER B5）

文档/SPEC 说 lease on src 覆盖 src/*（README 的 leaf-key 段落明确以此为例）。实测目录租约与被它覆盖的子路径租约可以同时被授予：

~~~
$ HIVE_AGENT=agent-A hive claim src               -> granted agent-A src
$ HIVE_AGENT=agent-B hive claim src/auth.ts       -> granted agent-B src/auth.ts
refs: src => agent-A ; src/auth.ts => agent-B
$ B: commit src/auth.ts（A 的 live 目录租约覆盖此路径） -> exit=0   <-- 误放行
$ A: commit src/auth.ts（A 自己持有的目录租约）          -> exit=1
   [hive] src/auth.ts is leased to agent-B (300s left)
~~~

根因：`claim`（`src/lease.js:54-87`）只 CAS 精确 key，不检查任何祖先/后代；`findLeaseFor`（`src/lease.js:32-41`）从深到浅返回**第一条**命中的租约，子租约因此把父租约"遮住"。结果是"目录租约"既挡不住别人拿子路径，又会在提交时反被更具体的租约阻塞。**修复**：在 claim 与 hook 两侧都做 segment-wise 祖先/后代冲突检查（任一方向、agent 不同、live 即冲突）。

### 3.4 过期判定与时钟偏移（MAJOR M9/M10）

isExpired 只看 `expiresAt` 与本机 `Date.now()`（`src/lease.js:16-18`）。直接改 lease blob 的 expiresAt 模拟跨机时钟差：

~~~
+1h（对端时钟快 1h，实际 ttl 早已到）：
  B claim -> exit=2  "agent-A holds it, 60m00s left"     <-- 多阻塞近 1h
-1h（对端时钟慢 1h，A 仍在工作）：
  B claim -> exit=0 granted                              <-- 持有者被抢
expiresAt="not-a-date"：
  B claim -> exit=2 "agent-A holds it, NaNs left"
  （NaN <= now 恒为 false => 永不过期，只能手工删 ref）
~~~

租约 ref 会随 push 传播（README：a git push carries the leases），因此跨机/容器时钟差会直接改变 TTL 语义；损坏的 expiresAt 则是永久阻塞。**修复**：对 expiresAt 做严格 ISO 校验，解析失败按"损坏/live-unknown"处理并告警；doctor 增加检查；文档明确只支持同机（README Limits 已说 single machine by default，但"leases travel with push"的表述会让用户误以为跨机安全）。

### 3.5 renew 与 reclaim 竞态

renew 自身因 B1 不可用；在它被修好之前，renew 还应当做 CAS（用 readRef 的 sha），否则同样的 TOCTOU 会让 renew 覆盖 reclaim 者的租约。修复时 renew 必须走"读一次、CAS 该 sha"的路径，并在 CAS 失败时返回 not-yours 而不是静默重试。

### 3.6 无身份时 agentId 漂移（MAJOR M6）

~~~
$ hive claim src/auth.ts        -> granted m2.local:4589 src/auth.ts
$ hive renew src/auth.ts        -> exit=2 "not yours or expired: src/auth.ts"
$ hive release src/auth.ts      -> exit=0 "nothing to release"
                                   stderr: held by m2.local:4589: src/auth.ts
$ hive claim src/db.ts          -> granted m2.local:6193 src/db.ts
board rows: [{"agent":"m2.local:4589","pid":4589,...},{"agent":"m2.local:6193","pid":6193,...}]
~~~

CLI 用户不设 HIVE_AGENT 时，每次调用都是新 agent：自己的租约无法续/释放，board 产生多行"幽灵 agent"。这与 hook 的 fail-open 叠加（守护进程不设 env 就等于没有强制）。

---

## 4. 审计目标 3：guard

### 4.1 共享身份 dsh：自持放行 => 互斥消失（BLOCKER B4）

~~~
E5: 两个独立进程，同一个 HIVE_AGENT=dsh
$ A（dsh）claim src/auth.ts           -> exit=0 granted dsh
$ B（dsh）guard src/auth.ts           -> exit=0 guarded dsh src/auth.ts   <-- 自持放行
$ B（dsh）claim src/auth.ts           -> exit=0 granted dsh              <-- live lease 被静默覆盖
$ B commit（dsh）                     -> exit=0
$ A commit（dsh）                     -> exit=0
final src/auth.ts = "from-A"            <-- B 的提交内容被 A 静默替换
~~~

`claim`（lease.js:60）只比较 `current.agent !== agent`；同 identity 的 live lease 直接允许覆盖。hook（hooks.js:30）也只比较 `lease.agent === agent`。只要两个执行器共用 identity，互斥就不存在。

**E5b（更隐蔽）**：repo 的 `git config hive.agent=dsh` 时：

~~~
$ A: claim README.md（经 config 回退到 dsh）    -> granted dsh
$ B（无 env，config 使其也是 dsh）: guard       -> exit=0
$ B: commit README.md                            -> exit=0
   stderr: [hive] HIVE_AGENT is not set: lease enforcement skipped for this commit
$ A: commit README.md                            -> exit=0
final README.md = "from-A"   （两次提交都放行）
~~~

注意：**guard 用 stableAgent 读取了 git config，而 hook 只检查 env**（见 B3），两个组件对"身份是否存在"的判断不一致。

**E5c（身份解析三套实现）**：

~~~
$ A: claim src/auth.ts（HIVE_AGENT=dsh）        -> granted dsh
$ B: guard src/auth.ts（无任何 identity）        -> exit=2 "dsh holds it"
   （guard 回退 stableAgent=toolguard@<host>，与 supervisor 的 dsh 不同 → 自阻塞）
而同一条件下 hook 会因为 env 缺失直接 skip（fail-open）
~~~

三处 identity 解析：claim/renew/release/hook 用 agentId（env → git config → host:pid）；guard 用 stableAgent（env → git config → toolguard@host）；hook 的 fail-open 判定只看 env。**建议**：统一为一个解析函数；agent 场景强制唯一 identity（见 §11 B3/B4 修复）。

### 4.2 --max-leases 折叠到公共目录：过度授权（MAJOR M4）

40 个文件（src/gen/f00.ts … f39.ts）一起 guard，默认 maxLeases=32：

~~~
$ A: guard src/gen/f00.ts ... src/gen/f39.ts
guarded agent-A src/gen for 5m00s
refs: ["src/gen"]       <-- 只签了一条目录租约，覆盖整个 src/gen
$ B: commit src/gen/unrelated.ts（B 从未声明过该文件）
   exit=1  [hive] src/gen/unrelated.ts is leased to agent-A  <-- 被折叠租约误伤
$ B: claim src/gen/unrelated.ts（A 持有父目录租约）
   exit=0 granted agent-B src/gen/unrelated.ts                <-- 又因 B5 穿透父租约
$ B: commit src/gen/unrelated.ts
   exit=0                                                     <-- 误放行
~~~

折叠（guard.js:90-98）把 N 条细粒度租约换成一条更宽的目录租约：既把未声明的文件纳入自己的势力范围（阻塞其他 agent），又因为 B5 的包含关系缺失而挡不住精确子路径的 claim。**修复**：maxLeases 超限时应当拒绝/要求显式 --allow-collapse，或改为逐文件 lease + 警告；同时实现 §3.3 的包含检查。

### 4.3 路径穿越与符号链接（穿越 PASS；symlink 逃逸 MAJOR M3）

~~~
$ guard /etc/passwd                -> exit=2 outside the repository
$ guard src/../../etc/passwd       -> exit=2 outside the repository
$ guard .                          -> exit=2 outside the repository
（以上均 fail-closed，正确）

E16b: 仓库内 symlink link -> /tmp/hive-audit/outside-repo
$ payload {"tool_input":{"file_path":"link/pwn.ts"}}
  -> exit=0 guarded agent-A link/pwn.ts；租约 key=link/pwn.ts
$ 通过 symlink 写入 -> /tmp/hive-audit/outside-repo/pwn.ts 实际生成（仓库外）
  git status 只看到 "?? link"（symlink 本身），内容文件在仓库外，commit 永远看不到
~~~

根因：`normalize`（guard.js:51-60）只做字符串 `path.resolve/relative`，没有 `fs.realpath`。**修复**：对已存在的父目录做 realpath 后重新判断是否仍在 repo 内；对新建路径至少解析最深的已存在祖先。

### 4.4 stdin 解析失败：拒绝（PASS）

~~~
$ ... guard --from-stdin   (stdin="not json")   -> exit=2 "stdin is not JSON"
$ ... guard --from-stdin   (stdin="")           -> exit=2 "no paths"
$ ... guard --from-stdin   ({"tool_input":{"command":"rm -rf /"}}) -> exit=2 "no paths"
$ ... guard --from-stdin   ({"tool_input":{"file_path":"src/auth.ts"}}) -> exit=0, lease src/auth.ts
~~~

结论：解析失败时默认拒绝，不是放行——这一点实现正确。

### 4.5 状态路径免租（MINOR m4）

~~~
$ guard .git/hooks/pre-commit -> exit=0 "guarded agent-A  for 5m00s"（keys 为空，未签任何租约）
$ guard .hive/events.jsonl    -> exit=0（同上）
~~~

即 agent 可以在不受租约约束的情况下改写 .git/hooks/pre-commit（从而关闭后续所有强制），且这属于 guard 明确放行的"state path"。信任模型上可接受（SPEC §12 已声明租约是 advisory），但它是一条无痕的旁路，建议至少记录事件或在 doctor 中检查 hook 是否仍带 hive 标记。

### 4.6 路径提取启发式（MINOR m5）

payload 同时含 `tool_input.file_path` 与顶层 `file_path` 时，只扫描 bag（guard.js 的 BAG_KEYS 优先），顶层目标被忽略：

~~~
$ payload {"tool_input":{"file_path":"src/auth.ts"},"file_path":"/etc/passwd"}
  -> exit=0；只签 src/auth.ts，/etc/passwd 连拒绝都没有
~~~

如果某个宿主工具把真实目标放在顶层、又在 bag 里放了别的 path 字段，guard 会签错路径。建议：对所有识别到的 path 字段求并集并全部 lease/deny，或至少对未扫描的 path 字段告警。

---

## 5. 审计目标 4：pre-commit 强制

### 5.1 校验 staged，不是全工作区（PASS）

~~~
$ A: claim src/db.ts
$ B: 修改 src/db.ts（仅工作区，不 stage）+ stage other.txt
$ B: git commit -m "B other"        -> exit=0
  committed files: ["other.txt"]    （租约文件没进 commit，正确放行）
~~~

partial commit（`git commit -- path`）时，git 给 hook 的是过滤后的临时 index，因此 A 的 staged 租约文件不会造成 B 的误阻塞（实测 B 的 partial commit exit=0，committed 只有 other2.txt）。与初版假设相反，这里没有 head-of-line blocking 问题。

### 5.2 未持有租约却提交该文件（BLOCKER B3 的根因）

hook 的语义是"只在 live lease 属于别人时拒绝"（SPEC §6.5/README 有说明）。因此：

- 文件**没有任何租约** → 放行（设计如此，但意味着"未 claim 就写"完全不受保护）；
- 文件有**已过期**租约（例如 renew 坏掉的 B1）→ 放行；
- 文件有 live 租约、但提交者 identity 与 holder 相同 → 放行（B4）；
- 文件有 live 租约、但执行的是 merge/cherry-pick 等非 commit 操作 → 放行（B6）；
- 提交者 identity 缺失 → 放行（B3，下面）。

### 5.3 HIVE_AGENT 缺失 = 致命洞（BLOCKER B3）

~~~
$ A: claim src/auth.ts                                  -> granted agent-A
$ B: HIVE_AGENT 未设、git config hive.agent 未设
$ B: git commit -m "B edit"
  exit=0  stderr="[hive] HIVE_AGENT is not set: lease enforcement skipped for this commit"
  commit landed: "B edit"
$ A（holder）: git commit -m "A edit"                    -> exit=0
final src/auth.ts = "from-A"    （B 的已提交内容被静默替换；无任何告警）
events: ["claim"]              （没有 commit_blocked 事件）
~~~

并且实现与 SPEC §6.2 不一致：SPEC 要求 "HIVE_AGENT, then git config hive.agent；neither 才 warn+exit 0"，但 `src/hooks.js:19-23` 只看 env，未设就直接 return 0，**永远不会走到 agentId() 的 config 回退**：

~~~
E7b: repo 设置 git config hive.agent=dsh
$ A: claim src/auth.ts（config -> dsh）      -> granted dsh
$ B: claim src/auth.ts（config -> dsh）      -> granted dsh
$ B: commit（无 env）                        -> exit=0；stderr 仍是 "HIVE_AGENT is not set: lease enforcement skipped"
$ A: commit（无 env）                        -> exit=0
final = "from-A"   （两次都放行）
~~~

**明确回答见 §10。**

### 5.4 不可读的租约 blob 被当作无租约（MAJOR M7）

~~~
$ A: claim src/auth.ts                       -> granted
$ chmod 000 .git/objects/<2>/<38>            （模拟坏对象/partial clone 读不到 blob）
$ hive board --json                          -> 仍显示 agent-A 在 working（board ref 可读）
$ B: git commit -m "B edit"（A 的 lease ref 存在但读不出）
  exit=0                                     <-- hook fail-open，提交落地
$ C: claim src/auth.ts
  exit=2  stderr="hive: * — unavailable"     （CAS 零值失败 5 次）
~~~

根因：`readRef`（refs.js:40-46）cat-file 失败返回 null；`listLeases`（lease.js）过滤掉 null；hook 因此认为没有租约。**修复**：区分"ref 不存在"与"ref 存在但 blob 不可读"；后者按 live/unknown 处理并拒绝提交，doctor 增加 refs/hive 可读性检查。

### 5.5 pre-commit 只覆盖 git commit（BLOCKER B6）

给 hook 加一行打点后逐操作执行（每个 case 独立仓库；A 全程持有 src/auth.ts 的 live lease）：

| 操作 | hook 被调用 | 结果 | src/auth.ts 被改？ |
| --- | --- | --- | --- |
| git commit（staged 租约文件） | 1 | exit=1 拒绝 | 否 |
| git commit --amend（改动租约文件） | 1 | exit=1 拒绝 | 否 |
| git merge --ff-only（生成 0 个 commit） | **0** | exit=0 | **是（"side change"）** |
| git merge（非 ff，生成 merge commit） | **0** | exit=0 | **是（"side change"）** |
| git cherry-pick | **0** | exit=0 | **是（"side change"）** |
| git revert | **0** | exit=0 | **是（回退到 "auth"）** |
| git rebase main | **0** | exit=0 | **是（"side change"）** |

（git 2.56 下 merge 不会回退到 pre-commit；仓库只安装了 pre-commit，没有 pre-merge-commit。）

结论：任何 agent 都可以用 merge/rebase/cherry-pick/revert 把改动落到别人 live lease 覆盖的文件上，且 hook 不会打印任何 [hive] 信息。对"多 agent 写同一 checkout"的场景（大家共用一个 main、常用 merge/rebase）这是常态操作，不是边角。**修复**：安装 pre-merge-commit 覆盖 merge；再用 reference-transaction hook（prepared 阶段可拒绝 ref 更新）覆盖 cherry-pick/revert/rebase/ff-merge——在 hook 内比较 `old..new` 树的路径集合与 live leases；或至少在 post-commit/CI 侧阻断并记录。测试需覆盖上表全部 7 条路径。

### 5.6 绕过留痕（MINOR m2）

~~~
$ B: HIVE_DISABLE=1 git commit          -> exit=0；events 仍为 ["claim"]
$ B: git commit --no-verify             -> exit=0；events 仍为 ["claim"]
~~~

注释说 "to override" 但没有记录 override 事件；README 的 Limits 说 "hive doctor and hive board are the audit trail"，实际上这两条旁路没有任何审计痕迹。建议：在 hook 入口对 HIVE_DISABLE 也 append 一条 `commit_bypass` 事件（含 paths），--no-verify 无法从 hook 内感知，至少 doctor/board 可以提示"存在未受检提交"（需要 post-commit 安装，git 允许 post-commit 只在成功后跑，无法阻止）。

---

## 6. 审计目标 5：freeze

### 6.1 基本行为与留痕

~~~
$ hive mode freeze --reason "red tests"          -> mode: freeze
$ A: claim src/auth.ts                            -> exit=2 "mode is freeze: red tests (use --force to override)"
$ A: claim src/auth.ts --force                    -> exit=0 granted agent-A
events: [{"kind":"mode","actor":"m2.local:33593"},{"kind":"claim","actor":"agent-A","keys":["src/auth.ts"]}]
（没有 forced/override 字段或事件）

$ B: git commit -m "B during freeze"（无租约的普通文件） -> exit=0
（hook 只检查 lease，不检查 mode；freeze 期间提交照常）
~~~

### 6.2 读 mode 与 claim 的 TOCTOU（MAJOR M2）

用门闩包装器让 claim 进程读完 mode=free 后停在 lease 读取处，此时协调者写 freeze，再放行：

~~~
  claim is parked after reading mode=free (parked at +375ms)
$ hive mode freeze --reason "flip during claim"   -> mode: freeze (t=+380ms)
  （放行门闩）
  parked claim finished at +680ms: exit=0 "granted agent-A src/auth.ts for 5m00s"
  events: [{"ts":"...36.959Z","kind":"mode"},{"ts":"...37.125Z","kind":"claim"}]
~~~

claim 在 freeze 事件之后完成并 granted。freeze 语义是"stop new claims until the pipeline recovers"，但 mode 读取与 claim 之间没有原子性/二次校验。**修复**：在 claim 事务前后各读一次 mode，或把 mode 版本号写进 claim 事件并在 CAS 前断言未变；至少要在 claim 成功后复查 mode，若已 freeze 则自动 release 并 exit 2。

### 6.3 --force 绕过不留痕

见 6.1：只有普通 claim 事件，没有 "forced": true、没有事件 kind=freeze_bypass、board/doctor 也看不出。建议在 claim/renew/guard 事件中记录 `override: "freeze"`。

---

## 7. 审计目标 6：board / 事件

### 7.1 events.jsonl 并发追加（PASS）

~~~
60 个并发 claim（各自不同 key，task 短）：lines=60 unparsable=0
24 个并发 claim（task=200 KB，单行 >200 KB）：lines=24 unparsable=0
~~~

appendFileSync 单次 O_APPEND 写，在本机文件系统上未观察到交错损坏。但 events 是本地 telemetry（gitignored，不随 push 传播），跨机不可见；"审计线索"的作用有限。

### 7.2 审计丢失（MINOR m3）

~~~
$ chmod 500 .hive ; hive claim src/auth.ts -> exit=0 granted
$ events 文件不存在（appendFileSync 异常被 events.js 的 try/catch 吞掉）
~~~

磁盘满实验同理：claim 在 hash-object 阶段就失败（fail-closed），但若只是 .hive 不可写而 git 可写，操作会成功而审计静默丢失。

### 7.3 agent id 冲突 / board 语义（MAJOR M6、MINOR m8）

- 无身份时 host:pid（见 §3.6）：每个进程一行，renew/release 失效。
- 共享身份时一个 board ref 多进程互相覆盖：E17c 中 dsh 两个进程先后 claim，board 最后只显示最后一个进程的 pid/files；release 的 unpublish 以"该 identity 名下已无租约"为条件，跨进程语义含糊。
- board 的 offline 判定（`src/board.js:5,55`）只看 board 的 updatedAt 是否超过 15 分钟，与 lease 有效性无关：

~~~
$ A: claim src/auth.ts --ttl 1h
（把 board blob 的 updatedAt 改成 16 分钟前，模拟长时间没刷新 board）
$ hive board        -> "No agents on the board."
$ hive board --all  -> agent-A  offline  src/auth.ts  16m ago
$ B: claim src/auth.ts -> exit=2  "agent-A holds it, 60m00s left"
~~~

operator 看到"没人"，但路径被 live lease 阻塞 1 小时。**修复**：offline 判定应同时考虑该 agent 名下是否有未过期 lease（lease 有效就不是 offline），或者 board 输出把 "lease active" 标出来。

---

## 8. 审计目标 7：故障注入

### 8.1 kill -9 持有租约的进程（MINOR m7）

~~~
子进程 claim --ttl 2s 后 sleep；父进程 SIGKILL：
  refs: src/auth.ts => agent-A expiresAt=...39.738Z
  B claim 0.2s 后：exit=2 "agent-A holds it, 2s left"
  B claim 2.2s 后：exit=0 granted agent-B
（默认 TTL 5m：kill 后 B 被阻塞 "5m00s left"）
~~~

租约只在 expiresAt 到期时释放；没有任何 reap/gc/force-release 命令，release 需要死进程执行。默认 5 分钟内该路径不可用，而 B1 又让 renew 无法 keepalive（长时间任务两种坏处叠加）。

### 8.2 只读仓库 / 磁盘满（PASS，fail-closed）

~~~
.git/objects 只读：
  exit=1  hive: git hash-object -w --stdin failed (exit 128): insufficient permission ...
  refs created: []
.git/refs 只读：
  exit=2  hive: * — unavailable      （5 次重试后放弃）
  refs created: []
磁盘满（3 MiB HFS+ 镜像写满）：
  claim -> exit=1  "unable to create temporary file: No space left on device"
  refs: []（没有任何 ref）
  mode freeze -> exit=1；mode 读取仍 exit=0
  git commit 本身也因 index.lock ENOSPC 失败
~~~

结论：磁盘/权限异常时是 fail-closed，不会产生半写 ref；代价是错误信息不区分 "竞争/坏盘/权限"（m1 同类问题）。

---

## 9. 当前 main（1.3.0 起）的 hook 解析变化：新增 fail-open（BLOCKER B7）

审计期间 master 从 1.2.0 前进到 1.3.0（config/hook 可移植性）与 engines 提交；`src/lease.js src/refs.js src/hooks.js src/guard.js src/board.js src/events.js src/mode.js` 与 1.2.0 逐字相同。1.3.0 的 init.js 把 hook 改成运行时解析 CLI（node_modules → PATH → npx → 放弃），实测：

~~~
E23（HEAD=1.3.0）：
  hook 内容：run_hive() { ... node_modules ... command -v ... npx ... }
  A: claim src/auth.ts（用 1.3.0 CLI init + node_modules shim） -> granted
  删除 node_modules，PATH 里没有 hive/CLI：
  B: git commit -m "B edit"
    exit=0  stderr="hive-consensus not found; skipping its pre-commit check"
    commit landed: "B edit"          <-- 在 A 的 live lease 下提交成功
~~~

1.2.0 的行为相反（也是问题，但方向不同）：

~~~
E24（1.2.0）：
  hook 第 3 行："<node abs>" "<checkout abs>/bin/hive.js" hook pre-commit "$@"
  把安装目录移走后 commit：
    exit=1  Error: Cannot find module '/private/tmp/hive-audit/cli-copy/bin/hive.js'
    （所有 commit 被永久拒绝，直到重新 hive init）
~~~

结论：1.2.0 是"位置一变就全拒"（可用性事故），1.3.0 修好了可移植性但引入"CLI 不在就跳过"（安全回归）。这是本次审计里唯一一个**在审计期间被新引入**的 BLOCKER，建议在 1.3.x 发布前修掉：解析失败必须 exit 1（并打印修复命令），是否允许人工放行由显式 HIVE_DISABLE=1 决定（且记录事件）。

---

## 10. 明确回答：HIVE_AGENT 缺失时跳过校验，是否应改为默认拒绝？

**结论：应该改，但不是无条件全局拒绝，而是"条件拒绝 + 显式逃生口 + 审计事件"。**

理由（实验证据）：

1. 现在默认放行（E7/E7b）意味着：在多 agent 共享 checkout 里，只要某个执行器没把 HIVE_AGENT 传进 commit 的环境（本机 DSH 运行器的历史修复记录里就出现过"所有 ctx.shell 命令必须显式带 HIVE_AGENT"的修复；IDE/CI/手工 commit 也常没有），它就能提交任何被 live lease 覆盖的文件，且不产生任何事件。这是**静默丢改动**，正是这套机制存在的目的。
2. 要求"git config hive.agent"也不够安全：config 是仓库级单值，所有 agent 共享（E5b/E7b 已证明两进程都拿到 dsh 并都放行）。identity 必须逐进程/逐执行器唯一。
3. 但"无差别拒绝"会误伤人类：在 hive 初始化的仓库里，人可能不设 identity，而恰好某个 agent 持有相关路径的租约。因此建议拒绝条件限定为：**identity 缺失 且 staged 路径被任一 live lease 覆盖**。没有租约冲突时照常放行（纯人类仓库/普通提交零影响）。

建议的判定顺序（替换 hooks.js:17-25）：

1. HIVE_DISABLE=1 → 允许，但 append 一条 `commit_bypass` 事件（含 paths、原因）。
2. 解析身份：HIVE_AGENT → git config hive.agent（修好 SPEC §6.2 的 config 回退）。
3. 身份仍未解析 → 读取 live leases；若没有任何 live lease 覆盖 staged 路径 → 允许并（可选）记 `commit_unidentified` 警告；若有覆盖 → **拒绝 exit 1**，打印 holder/剩余时间/如何设置身份，append `commit_blocked`（reason=no_identity）。
4. 有身份 → 现有比较逻辑 + §3.3 的包含关系检查。

影响面：

- **人类手工 commit**：只有当 staged 路径正好被某个 live lease 覆盖时才会被拦（此时按设计就该拦）；可用 `HIVE_DISABLE=1 git commit` 一次性放行（有事件）。相比现在"静默覆盖 agent 的进行中工作"，误伤是可控且可解释的。
- **CI/自动化**：需要在 job 里设置 HIVE_AGENT（例如 CI 的 `hive.agent` 是共享身份——不建议；应为每个 job 唯一，如 `ci-$GITHUB_RUN_ID`）。否则与 agent 租约重叠的提交会被拒绝；这通常正是期望行为（防止 CI 机器人提交到别人正在改的文件）。
- **IDE / libgit2 / --no-verify**：这些本来就不跑 hook，默认拒绝不改变它们的行为（README Limits 已说明 hook 可绕过，需要 reference-transaction/CI 兜底，见 B6）。
- **迁移成本**：hive init 是新仓库 opt-in 的，存量仓库升级后：
  - 若团队有依赖"无身份提交"的流程，需要设置 HIVE_AGENT 或显式 HIVE_DISABLE=1；
  - 建议在 .hive/config.json 增加 `unidentifiedCommits: "deny" | "allow"`（init 默认 deny），doctor 在 identity 缺失时 warn 并给出 `export HIVE_AGENT=...`；README/SPEC 更新为默认拒绝；
  - 给 1 个 minor 版本的过渡：先默认 deny 但把错误信息写成"设置 HIVE_AGENT 或用 HIVE_DISABLE=1"，并在 doctor 打印当前策略。
- **不会影响**：没有 lease 的普通仓库/普通提交；只读场景；未安装 hive 的 clone（本来就没有 hook）。

一句话：**默认拒绝只在"有人真的持有租约"时生效，因此安全收益大、误伤面小；无条件的"缺少身份就拒"没有意义（没有租约时拒绝只会骚扰人类）。**

---

## 11. 每个 BLOCKER 的最小修复方案与测试建议（不直接改代码）

### B1 renew 永远失败
- 最小修复：`refs.js writeRefs` 支持可选 old；`lease.js renew` 用 readRef 时拿到的**同一个 sha** 作为 old（或在 readRef 返回 {sha,value} 后统一改造），绝不第二次读。
- 测试：renew 后 expiresAt 前进且 ref sha 变化；非 holder renew exit 2；过期后 renew exit 2；两进程同时 renew 同一 key 只有一个成功（CAS）；renew 与 reclaim 并发时不会覆盖新 holder（配合 B2 的 CAS 思路）。

### B2 release 无 CAS
- 最小修复：release 的 `deleteRef(ref, oldSha)`；删除失败时重新读并报告 notMine（不要重试删除）。
- 测试：过期后 A 的 release 与 B 的 claim 并发，最终必须是"B 的租约存在"或"A 的删除失败"，二者之一；断言 B 的 lease ref 不被 A 删除；release 自己不持有的 key 不产生副作用。

### B3 身份缺失 fail-open（+ 实现与 SPEC 不一致）
- 最小修复：hook 用统一 `agentId()`（env → git config）；identity 为空时按 §10 的条件拒绝；`HIVE_DISABLE=1` 留事件。
- 测试：env 缺失 + 有 live lease 覆盖 staged 路径 → exit 1 且事件含 reason；env 缺失 + 无租约 → exit 0；仅 git config 有 identity → 正常强制；HIVE_DISABLE → 放行且有 commit_bypass 事件。

### B4 共享身份
- 最小修复（组合）：
  1. claim 遇到"同 agent 的 live lease"不再静默覆盖：要求显式 `hive renew`（或 --force），并返回 exit 2 说明 identity 冲突；
  2. lease blob 增加每进程 holder token（如 `instance: sha256(HIVE_INSTANCE || pid+starttime)`），hook 只有在 lease.instance == 当前进程 instance 时才放行"自持"；
  3. 文档/runner：每个 worker 必须用自己的 HIVE_AGENT（DSH supervisor 的 dsh 只能用于任务卡所有权，不能作为 worker 的写租约身份）。
- 测试：两个进程同 HIVE_AGENT 但不同 instance，第二个 claim exit 2；两个 instance 共用 identity 的 commit 互相阻塞；同 instance 的 renew/release 正常。

### B5 目录/子路径包含
- 最小修复：抽一个 `conflicts(a, b)`（segment-wise 前缀关系）；claim 在 CAS 前扫描所有 live lease，若候选 key 与任一别的 agent 的 lease 满足 conflicts → 拒绝；hook 的 findLeaseFor 改为返回全部匹配 lease，只要存在任一不属于自己的 live lease → 拒绝。
- 测试：目录租约持有期间 claim 子路径 exit 2；子路径租约持有期间 claim 父目录 exit 2；hook 双向都拒绝；guard collapse 后行为一致。

### B6 merge/cherry-pick/rebase 绕过
- 最小修复：init 同时安装 `pre-merge-commit`（merge）与 `reference-transaction`（prepared 阶段读取 stdin 的 old/new sha，`git diff --name-only old new` 得到路径集合，拒绝 exit 1 可中止 ref 更新；注意 initial/branch 删除等边界）。cherry-pick/revert/rebase 都能被 reference-transaction 覆盖（它们最终都更新 HEAD/分支 ref）。
- 测试：上表 7 条路径每条都要断言"hook 被调用且 exit 1 / ref 未更新"；另外 fast-forward merge 也必须被 reference-transaction 拦住；同时验证正常 commit 不受影响。

### B7（1.3.0）CLI 解析失败 fail-open
- 最小修复：run_hive 的所有"找不到"分支改为 `exit 1` 并打印 `hive init` / 安装说明；仅显式 HIVE_DISABLE=1 才跳过（并打事件）。
- 测试：PATH 无 hive、无 node_modules、无 npx → commit 必须失败；安装目录移动 → 给出可操作的错误；node_modules 存在 → 正常；npx 下载失败 → 失败而不是放行。

（M1/M7/M9 等 MAJOR 的修复分别并入 B1 的"一次读取"、B7 的"坏 blob 按 live 处理"、M9 的 expiresAt 校验，见 §2.4/§5.4/§3.4。）

---

## 12. 建议第一批修的三件事

1. **CAS 正确性：renew + release（B1/B2，含 M1 的"只读一次"）**——一处改动、收益最大：修好 TTL keepalive、消除"release 删掉新持有者"和"双授予"，并补 renew/release 的并发测试。这是所有静默丢失路径的共同放大器。
2. **身份 fail-closed + 唯一身份（B3/B4）**——hook 缺少身份时按 §10 条件拒绝；claim/hook 用实例 token 区分同 identity 进程；DSH runner 为每个 worker 注入唯一 HIVE_AGENT。没有这一条，其它所有租约都可以被"没带 env 的进程"绕过。
3. **强制面覆盖：目录/子路径包含 + 所有提交路径（B5/B6）**——claim/hook 双向包含检查；安装 pre-merge-commit + reference-transaction，把 merge/rebase/cherry-pick/revert/ff-merge 纳入闸门。这一条决定机制在真实 git 工作流里是否还有意义。

（B7 建议与第 1 条同批合入 1.3.x：hooks 的 fail-open 是当前 main 的新回归。）

---

## 附录 A：复现方法

1）取 1.2.0 快照并准备 CLI：

~~~bash
mkdir -p /tmp/hive-audit/base
cd /path/to/hive-consensus && git archive a9c87a6 | tar -x -C /tmp/hive-audit/base
HIVE=/tmp/hive-audit/base/bin/hive.js
~~~

2）临时仓库（每个实验独立）：

~~~bash
R=$(mktemp -d /tmp/hive-audit/repos/eXX-XXXX)
git -C "$R" init -q .
git -C "$R" config user.email audit@example.com
git -C "$R" config user.name Audit
git -C "$R" config commit.gpgsign false
mkdir -p "$R/src" && echo auth > "$R/src/auth.ts"
git -C "$R" add -A && git -C "$R" commit -qm base
node "$HIVE" init
# 让安装的 hook 在无网络时可解析 CLI：
mkdir -p "$R/node_modules/.bin"
printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$(command -v node)" "$HIVE" > "$R/node_modules/.bin/hive-consensus"
chmod +x "$R/node_modules/.bin/hive-consensus"
git -C "$R" add -A && git -C "$R" commit -qm "hive install"
~~~

3）故障注入 git 包装器（放在 PATH 最前，仅用于实验）：

~~~sh
#!/bin/sh
REAL_GIT=/usr/bin/git
# 模拟慢调度：延迟第二次 rev-parse（claim 的 refSha）
if [ "$HIVE_AUDIT_DELAY_REVPARSE" = "1" ] && [ "$1" = "rev-parse" ] && [ "$2" = "--verify" ] && [ "$3" != "--quiet" ]; then sleep 0.4; fi
# 门闩：读 mode 后暂停，供 freeze TOCTOU 实验
if [ "x$HIVE_AUDIT_GATE" != "x" ]; then
  case "$*" in *"refs/hive/v1/lease/"*)
    if [ "x$HIVE_AUDIT_GATE_MARK" != "x" ]; then echo parked > "$HIVE_AUDIT_GATE_MARK"; fi
    while [ ! -f "$HIVE_AUDIT_GATE" ]; do sleep 0.02; done ;;
  esac
fi
exec "$REAL_GIT" "$@"
~~~

4）判定命令：

~~~bash
git -C "$R" for-each-ref refs/hive/v1/lease --format='%(refname) %(objectname)'
git -C "$R" for-each-ref refs/hive/v1/lease --format='%(refname)' | while read r; do
  git -C "$R" cat-file blob "$(git -C "$R" rev-parse "$r")"; echo
done
git -C "$R" log --oneline -5
cat "$R/.hive/events.jsonl"
~~~

5）hook 是否被调用的打点：在 `$R/.git/hooks/pre-commit` 第 2 行插入
`echo invoked >> /tmp/hive-audit/out/hookmarks.txt`，再逐操作执行 git 命令。

---

## 附录 B：实验清单（25 组 / 82 个用例）

| # | 实验 | 用例数 | 对应结论 |
| --- | --- | --- | --- |
| E1 | claim 后 renew | 3 | B1 |
| E2 | fresh key 8 进程并发 claim ×40 轮 | 2 | PASS（CAS） |
| E3 | 注入 TOCTOU 双授予 | 1 | M1 |
| E3b | 自然过期 reclaim 并发 ×60 轮 | 1 | M1 |
| E4 | release 非 CAS 删除 + 静默覆盖 | 4 | B2 |
| E5 | 共享身份 dsh（3 个子实验） | 3 | B4 |
| E6 | 目录/子路径遮挡 + max-leases 折叠 | 2 | B5, M4 |
| E7 | 身份缺失/仅 config/HIVE_DISABLE/--no-verify | 4 | B3, m2 |
| E8 | staged-only 与 partial commit | 2 | PASS |
| E9 | 7 种 git 操作的 hook 覆盖 | 7 | B6 |
| E10 | freeze 拒绝/--force/提交/TOCTOU | 4 | M2 |
| E11 | events 并发 + 只读 .hive | 3 | PASS, m3 |
| E12 | kill -9 后租约存活 | 2 | m7 |
| E13 | gc/pack-refs/坏 blob | 4 | PASS, M7 |
| E14 | 只读 objects/refs | 3 | PASS |
| E15 | 重试耗尽 + 多 key 原子性 | 2 | m1, PASS |
| E16 | guard stdin/穿越/symlink/state/启发式 | 14 | PASS, M3, m4, m5 |
| E17 | 身份漂移/board offline/board 冲突 | 3 | M6, M5, m8 |
| E18 | hook 解析失败（1.2.0 前提）| 1 | 见 E23/E24 |
| E20 | renew 失败导致的 TTL 静默丢失 | 3 | B1 |
| E22 | 时钟偏移 +/-1h + 损坏 expiresAt | 3 | M10, M9 |
| E23 | 1.3.0 hook CLI 缺失 fail-open | 1 | B7 |
| E24 | 1.2.0 hook 绝对路径移动 | 1 | M8 |
| E25 | CLI 边界 + unborn HEAD + root 折叠 | 7 | PASS, m6 |
| E26 | 磁盘满（3 MiB 镜像） | 2 | PASS |
| 合计 | 25 组 | 82 | 7 BLOCKER / 10 MAJOR / 8 MINOR |

---

## 附录 C：引用代码位置（1.2.0 快照，当前 main 中未变）

- `src/lease.js:70` — claim 的 old 来自第二次 refSha（M1）
- `src/lease.js:95-111` — renew 构造 update 不传 old（B1）
- `src/lease.js:114-127` — release 无条件 deleteRef（B2）
- `src/lease.js:32-41` — findLeaseFor 只返回最近一条（B5）
- `src/lease.js:16-18` — isExpired 用 Date.parse/Date.now（M9/M10）
- `src/refs.js:87-95`（尤其 :92）— writeRefs 的 old=undefined → 全零（B1）
- `src/refs.js:40-46` — readRef 把 cat-file 失败当 null（M7）
- `src/hooks.js:17` — HIVE_DISABLE 直接放行（m2）
- `src/hooks.js:19-23` — 只检查 env，config 回退不可达（B3）
- `src/hooks.js:30` — hook 只按 agent 字符串比较（B4）
- `src/guard.js:51-60` — normalize 无 realpath（M3）
- `src/guard.js:90-98` — maxLeases 折叠（M4）
- `src/guard.js:11` — .git/.hive 免租（m4）
- `src/board.js:8-19,21-27` — agentId / stableAgent 两套身份（B4, M6）
- `src/board.js:5,55` — board offline 只看 updatedAt（M5）
- `src/init.js:33`（1.2.0）— hook 写死 node/checkout 绝对路径（M8）
- `src/init.js:56-75`（1.3.0）— npx 回退与 "skipping" exit 0（B7）

---

*审计时间：2026-12-04；未修改被测仓库任何代码，仅提交本文件。*
