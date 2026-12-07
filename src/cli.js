import fs from "node:fs";
import path from "node:path";
import { git, out } from "./git.js";
import { repoInfo } from "./repo.js";
import { HOOKS, MAX_CHAIN_DEPTH, RETIRED_HOOKS, analyzeHookChain, init } from "./init.js";
import { list as boardList, publish, render as renderBoard, unpublish } from "./board.js";
import { agentId, currentIdentity, eventActor, instanceFor, stableAgent } from "./identity.js";
import { claim, describeHolder, formatDuration, isExpired, isMine, listLeases, parseTtl, release, renew } from "./lease.js";
import { getMode, setMode } from "./mode.js";
import { add as addLesson, list as listLessons, recall, record as recordLesson, stale as staleLessons } from "./lessons.js";
import { append, parseBefore, prune } from "./events.js";
import { extractPaths, guard, parsePayload } from "./guard.js";
import { preCommit, preMergeCommit, referenceTransaction } from "./hooks.js";
import { addVerdict, listVerdicts, showVerdict } from "./verdict.js";
import { VERSION, configChecks } from "./config.js";

const USAGE = [
  "hive-consensus " + VERSION,
  "",
  "Consensus is a shared announcement board plus collective memory: every agent",
  "can see who is doing what, which paths they are writing, and what was learned.",
  "Announcements never block another agent — concurrent edits are reconciled by",
  "merge-on-commit when the commit is created.",
  "",
  "USAGE",
  "  hive init [--force] [--pin <path>]        install the announce-only hook and .hive/",
  "  hive claim <path...> [--task T] [--ttl 5m]  announce paths you are writing (never blocks)",
  "  hive guard <path...> [--from-stdin] [--ttl 5m] [--max-leases 32]",
  "                                            announce a tool call's paths (always succeeds)",
  "  hive renew [<path...>] [--ttl 5m]          extend your announcements",
  "  hive release [<path...>]                   drop your announcements",
  "  hive board [--json] [--all]                who is doing what",
  "  hive mode [free|freeze] [--reason R]       advisory dispatch mode (never blocks writes)",
  "  hive lesson add --scope G [--evidence E] <text>",
  "  hive lesson list [--json]",
  "  hive lesson record --lessons <id[,id...]> --outcome pass|fail [--task T]",
  "                                            record a lesson outcome (atomic counters + event)",
  "  hive lesson stale [--json] [--days 90]     list lessons whose experience decayed (read-only)",
  "  hive recall <path|query> [--limit N]       prior knowledge that applies",
  "  hive verdict <sha> --result pass|fail [--note N]  attach a test verdict (git notes)",
  "  hive verdict show [<sha>] | list           read verdicts",
  "  hive doctor                               check git, the hook, announcements and config",
  "  hive events prune --before <ISO8601> [--keep N] [--dry-run] [--json]",
  "                                            drop old event-log rows (backup first, atomic replace)",
  "",
  "ENVIRONMENT",
  "  HIVE_AGENT=name        identity used for announcements and the board",
  "  HIVE_INSTANCE=name     distinguishes processes that share one HIVE_AGENT",
].join("\n");

/** Truthy overlaps line for the board-facing commands. */
function overlapAgents(overlaps) {
  return [...new Set(overlaps.map((entry) => entry.agent))].join(", ");
}

function fail(message, code = 1) {
  process.stderr.write("hive: " + message + "\n");
  process.exit(code);
}

function takeValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined) fail(flag + " needs a value", 2);
  return value;
}

function unknown(flag) {
  fail("unknown option: " + flag, 2);
}

function parseCommon(argv, { allowTtl = false, allowPin = false } = {}) {
  const out = { keys: [], agent: null, task: null, ttl: null, json: false, all: false, force: false, reason: null, stdin: false, maxLeases: null, pin: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--agent") out.agent = takeValue(argv, i++, arg);
    else if (arg === "--task") out.task = takeValue(argv, i++, arg);
    else if (arg === "--json") out.json = true;
    else if (arg === "--all") out.all = true;
    else if (arg === "--force") out.force = true;
    else if (arg === "--reason") out.reason = takeValue(argv, i++, arg);
    else if (arg === "--ttl" && allowTtl) out.ttl = takeValue(argv, i++, arg);
    else if (arg === "--from-stdin") out.stdin = true;
    else if (arg === "--max-leases") out.maxLeases = Number(takeValue(argv, i++, arg));
    else if (arg === "--pin" && allowPin) out.pin = takeValue(argv, i++, arg);
    else if (arg.startsWith("-")) unknown(arg);
    else out.keys.push(arg);
  }
  return out;
}

/** Resolve the identity pair for a command; --agent overrides the environment. */
function identityFor(repo, explicit) {
  if (explicit) process.env.HIVE_AGENT = explicit;
  return currentIdentity(repo);
}

function commandInit(argv) {
  const options = parseCommon(argv, { allowPin: true });
  if (options.pin !== null && options.pin.trim() === "") fail("init --pin needs a path", 2);
  const repo = repoInfo(process.cwd());
  const result = init(repo, { force: options.force, pin: options.pin });
  for (const entry of result.results) {
    const hookPath = path.relative(repo.top, entry.installed);
    if (entry.action !== undefined) {
      // A retired interception hook: report only real repairs.
      if (entry.action === "removed") {
        process.stdout.write("removed legacy " + hookPath + " (hive-consensus no longer intercepts commits)\n");
      } else if (entry.action === "restored") {
        process.stdout.write("removed legacy " + hookPath + "; restored " + path.basename(entry.previous) + " as the hook\n");
      }
      for (const warning of entry.warnings) process.stderr.write("hive: " + warning + "\n");
      continue;
    }
    if (entry.mode === "kept-chain") {
      process.stdout.write("kept the existing hook chain at " + hookPath + " (hive-consensus is inside it)\n");
    } else if (entry.mode === "flattened") {
      process.stdout.write("installed " + hookPath + " (existing hook chain flattened)\n");
    } else if (entry.mode === "forced") {
      process.stdout.write("installed " + hookPath + " (--force)\n");
    } else {
      process.stdout.write("installed " + hookPath + " (announce-only; never blocks a commit)\n");
    }
    if (entry.previous) process.stdout.write("  chained previous hook: " + path.relative(repo.top, entry.previous) + " (runs after hive)\n");
    for (const warning of entry.warnings) process.stderr.write("hive: " + warning + "\n");
  }
  if (result.agents.changed) process.stdout.write("updated " + path.relative(repo.top, result.agents.file) + "\n");
  if (result.ignored) process.stdout.write("added .hive/events.jsonl to .gitignore\n");
  process.stdout.write("wrote .hive/config.json (portable record, hive-consensus " + result.config.version + ")\n");
  if (result.config.pin) {
    process.stdout.write("pinned to " + result.config.pin + " (local machine only; re-run hive init on another machine)\n");
  }
}

function commandClaim(argv) {
  const options = parseCommon(argv, { allowTtl: true });
  if (options.keys.length === 0) fail("claim needs at least one path", 2);
  const repo = repoInfo(process.cwd());
  const identity = identityFor(repo, options.agent);
  const ttlMs = parseTtl(options.ttl);
  const result = claim(repo, { keys: options.keys, identity, task: options.task, ttlMs });

  publish(repo, { agent: identity.agent, task: options.task || "", state: "working", files: result.keys });
  append(repo, { actor: eventActor(identity.agent), kind: "claim", keys: result.keys, ttlMs });
  if (result.overlaps.length > 0) {
    append(repo, { actor: eventActor(identity.agent), kind: "claim_overlap", keys: result.keys, overlaps: result.overlaps });
    for (const entry of result.overlaps) {
      process.stderr.write(
        "[hive] also announced by " + entry.agent + ": " + entry.key +
          (entry.task ? " (" + entry.task + ")" : "") + " — continuing; merge-on-commit reconciles the change\n",
      );
    }
  }
  if (options.json) {
    process.stdout.write(JSON.stringify({ granted: true, agent: identity.agent, keys: result.keys, ttl: formatDuration(ttlMs), overlaps: result.overlaps }, null, 2) + "\n");
  } else {
    process.stdout.write("announced " + identity.agent + " " + result.keys.join(", ") + " for " + formatDuration(ttlMs) + "\n");
  }
}

function ownKeys(repo, identity, keys) {
  if (keys.length > 0) return keys;
  return listLeases(repo).filter((entry) => isMine(entry.value, identity)).map((entry) => entry.key);
}

function commandGuard(argv) {
  const options = parseCommon(argv, { allowTtl: true });
  const repo = repoInfo(process.cwd());
  if (options.agent) process.env.HIVE_AGENT = options.agent;
  const agent = stableAgent(repo);
  const identity = { agent, instance: instanceFor(agent) };

  let paths = options.keys.slice();
  if (options.stdin) {
    const payload = parsePayload(fs.readFileSync(0, "utf8"));
    if (payload === null) {
      process.stderr.write("[hive] guard: stdin is not JSON; nothing announced\n");
      process.exit(0);
    }
    paths = paths.concat(extractPaths(payload));
  }
  if (paths.length === 0) {
    process.stderr.write("[hive] guard: no paths to announce; nothing to do\n");
    process.exit(0);
  }

  const ttlMs = parseTtl(options.ttl);
  const result = guard(repo, { paths, identity, task: options.task, ttlMs, maxLeases: options.maxLeases || 32 });
  for (const warning of result.warnings) process.stderr.write("[hive] guard: " + warning + "\n");
  if (result.keys.length === 0) {
    process.stderr.write("[hive] guard: no announceable paths; nothing to do\n");
    process.exit(0);
  }
  if (result.overlaps.length > 0) {
    process.stderr.write(
      "[hive] also being written by " + overlapAgents(result.overlaps) +
        " (" + result.overlaps.map((entry) => entry.key).join(", ") + "); continuing — announcements never block\n",
    );
  }

  append(repo, { actor: eventActor(agent), kind: "guard", keys: result.keys, ttlMs, collapsed: result.collapsed });
  if (result.overlaps.length > 0) {
    append(repo, { actor: eventActor(agent), kind: "claim_overlap", keys: result.keys, overlaps: result.overlaps });
  }

  if (options.json) {
    process.stdout.write(JSON.stringify({ granted: true, agent, keys: result.keys, collapsed: result.collapsed, ttl: formatDuration(ttlMs), overlaps: result.overlaps }, null, 2) + "\n");
  } else {
    process.stdout.write("announced " + agent + " " + result.keys.join(", ") + " for " + formatDuration(ttlMs) + "\n");
  }
}

function commandRenew(argv) {
  const options = parseCommon(argv, { allowTtl: true });
  const repo = repoInfo(process.cwd());
  const identity = identityFor(repo, options.agent);
  const keys = ownKeys(repo, identity, options.keys);
  if (keys.length === 0) fail("nothing to renew", 2);
  const result = renew(repo, { keys, identity, ttlMs: parseTtl(options.ttl) });
  if (!result.renewed) {
    for (const entry of result.missing) {
      if (entry.reason === "instance") {
        process.stderr.write("hive: " + entry.key + " — another instance of " + identity.agent + " re-announced it; renew it from that worker\n");
      } else {
        process.stderr.write("hive: not yours or already expired: " + entry.key + "\n");
      }
    }
    if (result.conflict) process.stderr.write("hive: announcement changed while renewing; retry\n");
    process.exit(2);
  }
  publish(repo, { agent: identity.agent, task: options.task || "", state: "working", files: keys });
  append(repo, { actor: eventActor(identity.agent), kind: "renew", keys });
  process.stdout.write("renewed " + keys.join(", ") + "\n");
}

function commandRelease(argv) {
  const options = parseCommon(argv);
  const repo = repoInfo(process.cwd());
  const identity = identityFor(repo, options.agent);
  const keys = ownKeys(repo, identity, options.keys);
  const result = release(repo, { keys, identity });
  if (result.released.length > 0) {
    process.stdout.write("released " + result.released.join(", ") + "\n");
    append(repo, { actor: eventActor(identity.agent), kind: "release", keys: result.released });
  } else {
    process.stdout.write("nothing to release\n");
  }
  const stillMine = listLeases(repo).filter((entry) => isMine(entry.value, identity));
  if (stillMine.length === 0) unpublish(repo, identity.agent);
  else publish(repo, { agent: identity.agent, task: options.task || "", state: "working", files: stillMine.map((entry) => entry.key) });
  for (const entry of result.notMine) {
    process.stderr.write("hive: announced by " + describeHolder(entry.lease) + ": " + entry.key + (entry.changed ? " (changed while releasing)" : "") + "\n");
  }
}

function commandBoard(argv) {
  const options = parseCommon(argv);
  const repo = repoInfo(process.cwd());
  const rows = boardList(repo).filter((row) => options.all || !row.offline);
  if (options.json) process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
  else process.stdout.write(renderBoard(rows) + "\n");
}

function commandMode(argv) {
  const options = parseCommon(argv);
  const repo = repoInfo(process.cwd());
  if (options.keys.length === 0) {
    const mode = getMode(repo);
    process.stdout.write(mode.mode + (mode.reason ? " (" + mode.reason + ", since " + mode.since + ")" : "") + "\n");
    return;
  }
  const mode = setMode(repo, options.keys[0], options.reason);
  append(repo, { actor: eventActor(agentId(repo)), kind: "mode", mode: mode.mode, reason: mode.reason });
  process.stdout.write("mode: " + mode.mode + " (advisory: pauses dispatch, never blocks writes)\n");
}

function commandLesson(argv) {
  const sub = argv[0];
  const repo = repoInfo(process.cwd());
  if (sub === "list") {
    const options = parseCommon(argv.slice(1));
    const items = listLessons(repo);
    if (options.json) process.stdout.write(JSON.stringify(items, null, 2) + "\n");
    else if (items.length === 0) process.stdout.write("No lessons recorded.\n");
    else for (const item of items) process.stdout.write(item.status + "  " + item.scope + "  " + item.text.split("\n")[0] + "\n");
    return;
  }
  if (sub === "record") {
    let ids = [];
    let outcome = null;
    let task = null;
    const rest = argv.slice(1);
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--lessons") {
        ids = ids.concat(takeValue(rest, i++, arg).split(",").map((id) => id.trim()).filter(Boolean));
      } else if (arg === "--outcome") outcome = takeValue(rest, i++, arg);
      else if (arg === "--task") task = takeValue(rest, i++, arg);
      else if (arg.startsWith("-")) unknown(arg);
      else fail("unexpected lesson record argument: " + arg, 2);
    }
    ids = [...new Set(ids)];
    if (ids.length === 0) fail("lesson record needs --lessons <id[,id...]>", 2);
    if (outcome !== "pass" && outcome !== "fail") fail("--outcome must be pass or fail", 2);
    let result;
    try {
      result = recordLesson(repo, { ids, outcome, task, actor: eventActor(agentId(repo)) });
    } catch (error) {
      fail(error && error.message ? error.message : String(error), 2);
    }
    if (result.duplicate) {
      process.stdout.write("already recorded " + outcome + " for " + ids.join(", ") + (task ? " (task " + task + ")" : "") + "\n");
    } else {
      process.stdout.write("recorded " + outcome + " for " + ids.join(", ") + "\n");
    }
    return;
  }

  if (sub === "stale") {
    const rest = argv.slice(1);
    let json = false;
    let days = 90;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--json") json = true;
      else if (arg === "--days") {
        const raw = takeValue(rest, i++, arg).trim();
        if (!/^\d+$/.test(raw)) fail("--days needs a non-negative integer", 2);
        days = Number(raw);
      } else if (arg.startsWith("-")) unknown(arg);
      else fail("unexpected lesson stale argument: " + arg, 2);
    }
    let items;
    try {
      items = staleLessons(repo, { days });
    } catch (error) {
      fail(error && error.message ? error.message : String(error), 2);
    }
    if (json) process.stdout.write(JSON.stringify(items, null, 2) + "\n");
    else if (items.length === 0) process.stdout.write("No stale lessons.\n");
    else {
      for (const item of items) {
        process.stdout.write(
          item.reasons.join(",") + "  " + item.id + "  " + item.scope + "  wins=" + item.wins +
            " losses=" + item.losses + " lastUsedAt=" + (item.lastUsedAt || "never") + "\n",
        );
      }
    }
    return;
  }
  if (sub !== "add") fail("lesson needs add, list, record or stale", 2);

  let scope = "*";
  let evidence = "";
  let status = "hypothesis";
  const words = [];
  const rest = argv.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--scope") scope = takeValue(rest, i++, arg);
    else if (arg === "--evidence") evidence = takeValue(rest, i++, arg);
    else if (arg === "--status") status = takeValue(rest, i++, arg);
    else if (arg.startsWith("-")) unknown(arg);
    else words.push(arg);
  }
  const text = words.join(" ");
  if (!text) fail("lesson text is required", 2);
  const result = addLesson(repo, { scope, evidence, status, text });
  append(repo, { actor: eventActor(agentId(repo)), kind: "lesson", id: result.id, scope });
  process.stdout.write("lesson " + result.id + "\n");
}

function commandRecall(argv) {
  const options = parseCommon(argv);
  if (options.keys.length === 0) fail("recall needs a path or query", 2);
  const repo = repoInfo(process.cwd());
  const items = recall(repo, options.keys.join(" "), { limit: 5, actor: eventActor(agentId(repo)) });
  if (options.json) process.stdout.write(JSON.stringify(items, null, 2) + "\n");
  else if (items.length === 0) process.stdout.write("Nothing relevant.\n");
  else for (const item of items) process.stdout.write("[" + item.status + "] " + item.text.slice(0, 200) + "\n");
}

function commandVerdict(argv) {
  const sub = argv[0];
  const repo = repoInfo(process.cwd());
  if (sub === "show") {
    const found = showVerdict(repo, argv[1]);
    process.stdout.write(found ? found.sha.slice(0, 8) + " " + found.text + "\n" : "No verdict.\n");
    return;
  }
  if (sub === "list") {
    const items = listVerdicts(repo);
    if (items.length === 0) process.stdout.write("No verdicts recorded.\n");
    else for (const item of items) process.stdout.write(item.sha.slice(0, 8) + "  " + item.text + "\n");
    return;
  }

  let result = null;
  let note = null;
  const rest = argv.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--result") result = takeValue(rest, i++, arg);
    else if (arg === "--note") note = takeValue(rest, i++, arg);
    else if (arg.startsWith("-")) unknown(arg);
  }
  if (!result) fail("verdict needs --result pass|fail", 2);
  const saved = addVerdict(repo, { sha: sub && !sub.startsWith("-") ? sub : null, result, note });
  append(repo, { actor: eventActor(agentId(repo)), kind: "verdict", sha: saved.sha, result });
  process.stdout.write(saved.sha.slice(0, 8) + " " + saved.text + "\n");
}

/** The announce-only pre-commit hook chain, as git would run it. */
function installedHooks(repo) {
  const hooksDir = path.join(repo.gitDir, "hooks");
  return HOOKS.map((name) => {
    const chain = analyzeHookChain(hooksDir, name);
    const present = chain.hiveFiles.length > 0;
    const ok = present && !chain.cycle && chain.depth <= MAX_CHAIN_DEPTH;
    return { name, ...chain, present, ok };
  });
}

function commandDoctor() {
  const repo = repoInfo(process.cwd());
  const gitVersion = out(["--version"]);
  const hooks = installedHooks(repo);
  const hook = hooks[0];
  const announcements = listLeases(repo);
  const now = Date.now();
  const live = announcements.filter((entry) => !isExpired(entry.value, now)).length;
  const expired = announcements.length - live;
  const mode = getMode(repo);
  const config = configChecks(repo, { actor: eventActor(agentId(repo)) });
  const rows = [
    ["git", gitVersion, true],
    ["node", process.version, true],
    ["pre-commit hook", hook.present ? "installed (announce-only, chain depth " + hook.depth + ")" : "missing; fix: hive init", hook.present],
    ["pre-commit chain", hook.files.length ? hook.files.join(" -> ") + (hook.cycle ? " (LOOP)" : "") : "none", !hook.cycle && hook.depth <= MAX_CHAIN_DEPTH],
    [
      "announcements",
      live + " live" + (expired > 0 ? ", " + expired + " expired (ignored; they disappear on the next announcement)" : ""),
      true,
    ],
    ["mode", mode.mode + " (advisory dispatch mode; never blocks writes)", true],
  ];
  let failed = false;
  for (const [label, value, pass] of rows) {
    if (!pass) failed = true;
    process.stdout.write((pass ? "ok   " : "FAIL ") + label + ": " + value + "\n");
  }
  // Retired interception hooks should be gone; report leftovers as a warning with
  // the repair command, never as a failed check.
  for (const name of RETIRED_HOOKS) {
    let stale = false;
    try {
      stale = fs.readFileSync(path.join(repo.gitDir, "hooks", name), "utf8").includes("# hive-consensus");
    } catch {
      stale = false;
    }
    if (stale) process.stdout.write("warn retired hook: " + name + " is still installed; fix: hive init\n");
  }
  for (const check of config) {
    process.stdout.write((check.level === "ok" ? "ok   " : "warn ") + "config: " + check.message + "\n");
  }
  process.exit(failed ? 1 : 0);
}

/**
 * hive events prune: rewrites .hive/events.jsonl only. The backup and the atomic
 * replace live in events.js; this layer validates the flags and renders the counts.
 */
function commandEvents(argv) {
  if (argv[0] !== "prune") fail("events needs a subcommand: prune", 2);
  const rest = argv.slice(1);
  let before = null;
  let keep = null;
  let dryRun = false;
  let json = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--before") before = takeValue(rest, i++, arg);
    else if (arg === "--keep") {
      const raw = takeValue(rest, i++, arg).trim();
      if (!/^\d+$/.test(raw)) fail("--keep needs a non-negative integer", 2);
      keep = Number(raw);
    } else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--json") json = true;
    else if (arg.startsWith("-")) unknown(arg);
    else fail("unexpected events argument: " + arg, 2);
  }
  if (before === null) fail("events prune needs --before <ISO8601>", 2);

  let cutoff;
  try {
    cutoff = parseBefore(before);
  } catch (error) {
    fail(error.message, 2);
  }
  const repo = repoInfo(process.cwd());
  let result;
  try {
    result = prune(repo, { before: cutoff, keep, dryRun });
  } catch (error) {
    fail("could not prune .hive/events.jsonl: " + (error && error.message ? error.message : String(error)), 1);
  }

  if (json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return;
  }
  if (dryRun) {
    process.stdout.write(
      "dry-run: would remove " + result.removed + " of " + result.total + " events (kept " + result.kept + "); no files changed\n",
    );
  } else if (result.removed === 0) {
    process.stdout.write("nothing to prune: all " + result.total + " events are kept\n");
  } else {
    process.stdout.write("removed " + result.removed + " of " + result.total + " events (kept " + result.kept + ")\n");
    if (result.backup) process.stdout.write("backup: " + result.backup + "\n");
  }
}

function commandHook(argv) {
  const hook = argv[0];
  const repo = repoInfo(process.cwd());
  if (hook === "pre-commit") process.exit(preCommit(repo));
  if (hook === "pre-merge-commit") process.exit(preMergeCommit());
  if (hook === "reference-transaction") {
    // Drain the transaction so an old installed shim never sees a broken pipe.
    try { fs.readFileSync(0, "utf8"); } catch { /* no stdin is fine */ }
    process.exit(referenceTransaction());
  }
  fail("unknown hook: " + hook, 2);
}

export function run(argv) {
  const command = argv[0];
  const rest = argv.slice(1);
  try {
    if (command === undefined || command === "-h" || command === "--help" || command === "help") return process.stdout.write(USAGE + "\n");
    if (command === "-V" || command === "--version" || command === "version") return process.stdout.write(VERSION + "\n");
    if (command === "init") return commandInit(rest);
    if (command === "claim") return commandClaim(rest);
    if (command === "guard") return commandGuard(rest);
    if (command === "renew") return commandRenew(rest);
    if (command === "release") return commandRelease(rest);
    if (command === "board") return commandBoard(rest);
    if (command === "mode") return commandMode(rest);
    if (command === "lesson") return commandLesson(rest);
    if (command === "recall") return commandRecall(rest);
    if (command === "verdict") return commandVerdict(rest);
    if (command === "doctor") return commandDoctor();
    if (command === "events") return commandEvents(rest);
    if (command === "hook") return commandHook(rest);
    fail("unknown command: " + command, 2);
  } catch (error) {
    fail(error && error.message ? error.message : String(error));
  }
}