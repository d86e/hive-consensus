import fs from "node:fs";
import path from "node:path";
import { git, out } from "./git.js";
import { repoInfo } from "./repo.js";
import { HOOKS, MAX_CHAIN_DEPTH, analyzeHookChain, init } from "./init.js";
import { list as boardList, publish, render as renderBoard, unpublish } from "./board.js";
import { agentId, currentIdentity, instanceFor, stableAgent } from "./identity.js";
import { claim, describeDenied, describeHolder, formatDuration, isExpired, isMine, listLeases, parseTtl, release, renew } from "./lease.js";
import { getMode, setMode } from "./mode.js";
import { add as addLesson, list as listLessons, recall } from "./lessons.js";
import { append } from "./events.js";
import { extractPaths, guard, parsePayload } from "./guard.js";
import { preCommit, preMergeCommit, referenceTransaction } from "./hooks.js";
import { addVerdict, listVerdicts, showVerdict } from "./verdict.js";
import { VERSION, configChecks } from "./config.js";

const USAGE = [
  "hive-consensus " + VERSION,
  "",
  "USAGE",
  "  hive init [--force] [--pin <path>]        install the hooks and .hive/",
  "  hive claim <path...> [--task T] [--ttl 5m]  claim paths (exit 2 when held)",
  "  hive guard <path...> [--from-stdin] [--ttl 5m] [--max-leases 32]",
  "                                            pre-tool-use gate: claim on demand, exit 2 to block",
  "  hive renew [<path...>] [--ttl 5m]          extend your leases",
  "  hive release [<path...>]                   drop your leases",
  "  hive board [--json] [--all]                who is doing what",
  "  hive mode [free|freeze] [--reason R]       read or set the work mode",
  "  hive lesson add --scope G [--evidence E] <text>",
  "  hive lesson list [--json]",
  "  hive recall <path|query> [--limit N]       lessons that apply",
  "  hive verdict <sha> --result pass|fail [--note N]  attach a test verdict (git notes)",
  "  hive verdict show [<sha>] | list           read verdicts",
  "  hive doctor                               check git, hooks, mode and config",
  "",
  "ENVIRONMENT",
  "  HIVE_AGENT=name        identity used for leases and the board",
  "  HIVE_INSTANCE=name     distinguishes processes that share one HIVE_AGENT",
  "                         (leases are yours only when agent and instance both match)",
  "  HIVE_DISABLE=1         skip the hook lease check once (recorded as commit_bypass)",
].join("\n");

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
    if (entry.mode === "kept-chain") process.stdout.write("kept the existing hook chain at " + hookPath + " (hive-consensus is inside it)\n");
    else if (entry.mode === "flattened") process.stdout.write("installed " + hookPath + " (existing hook chain flattened)\n");
    else if (entry.mode === "forced") process.stdout.write("installed " + hookPath + " (--force)\n");
    else process.stdout.write("installed " + hookPath + "\n");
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
  const mode = getMode(repo);
  if (mode.mode === "freeze" && !options.force) {
    fail("mode is freeze" + (mode.reason ? ": " + mode.reason : "") + " (use --force to override)", 2);
  }

  const ttlMs = parseTtl(options.ttl);
  const result = claim(repo, { keys: options.keys, identity, task: options.task, ttlMs });

  if (!result.granted) {
    for (const entry of result.denied) {
      const detail =
        entry.reason === "instance"
          ? "held by another instance of " + identity.agent + " (set that worker's HIVE_INSTANCE, or renew from it)"
          : entry.reason === "overlap"
            ? "conflicts with the live lease on " + entry.conflict + " — " + describeDenied(entry.lease)
            : entry.lease
              ? describeDenied(entry.lease)
              : "unavailable";
      process.stderr.write("hive: " + entry.key + " — " + detail + "\n");
    }
    append(repo, { actor: identity.agent, kind: "claim_failed", keys: options.keys });
    process.exit(2);
  }

  publish(repo, { agent: identity.agent, task: options.task || "", state: "working", files: options.keys });
  append(repo, { actor: identity.agent, kind: "claim", keys: options.keys, ttlMs });
  if (options.json) process.stdout.write(JSON.stringify({ granted: true, agent: identity.agent, keys: options.keys, ttl: formatDuration(ttlMs) }, null, 2) + "\n");
  else process.stdout.write("granted " + identity.agent + " " + options.keys.join(", ") + " for " + formatDuration(ttlMs) + "\n");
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
  const mode = getMode(repo);
  if (mode.mode === "freeze" && !options.force) {
    fail("mode is freeze" + (mode.reason ? ": " + mode.reason : "") + " (use --force to override)", 2);
  }

  let paths = options.keys.slice();
  if (options.stdin) {
    const payload = parsePayload(fs.readFileSync(0, "utf8"));
    if (payload === null) fail("guard: stdin is not JSON", 2);
    paths = paths.concat(extractPaths(payload));
  }
  if (paths.length === 0) fail("guard: no paths (pass paths or --from-stdin)", 2);

  const ttlMs = parseTtl(options.ttl);
  const result = guard(repo, { paths, identity, task: options.task, ttlMs, maxLeases: options.maxLeases || 32 });

  if (!result.ok) {
    for (const entry of result.denied) process.stderr.write("hive: " + entry.key + " — " + entry.message + "\n");
    append(repo, { actor: agent, kind: "guard_failed", keys: result.keys });
    process.exit(2);
  }

  if (options.json) {
    process.stdout.write(JSON.stringify({ granted: true, agent, keys: result.keys, collapsed: result.collapsed, ttl: formatDuration(ttlMs) }, null, 2) + "\n");
  } else {
    process.stdout.write("guarded " + agent + " " + result.keys.join(", ") + " for " + formatDuration(ttlMs) + "\n");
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
        process.stderr.write("hive: " + entry.key + " — held by another instance of " + identity.agent + "; renew it from that worker\n");
      } else {
        process.stderr.write("hive: not yours or expired: " + entry.key + "\n");
      }
    }
    if (result.conflict) process.stderr.write("hive: lease changed while renewing; retry\n");
    process.exit(2);
  }
  publish(repo, { agent: identity.agent, task: options.task || "", state: "working", files: keys });
  append(repo, { actor: identity.agent, kind: "renew", keys });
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
    append(repo, { actor: identity.agent, kind: "release", keys: result.released });
  } else {
    process.stdout.write("nothing to release\n");
  }
  const stillMine = listLeases(repo).filter((entry) => isMine(entry.value, identity));
  if (stillMine.length === 0) unpublish(repo, identity.agent);
  else publish(repo, { agent: identity.agent, task: options.task || "", state: "working", files: stillMine.map((entry) => entry.key) });
  for (const entry of result.notMine) {
    process.stderr.write("hive: held by " + describeHolder(entry.lease) + ": " + entry.key + (entry.changed ? " (changed while releasing)" : "") + "\n");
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
  append(repo, { actor: agentId(repo), kind: "mode", mode: mode.mode, reason: mode.reason });
  process.stdout.write("mode: " + mode.mode + "\n");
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
  if (sub !== "add") fail("lesson needs add or list", 2);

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
  append(repo, { actor: agentId(repo), kind: "lesson", id: result.id, scope });
  process.stdout.write("lesson " + result.id + "\n");
}

function commandRecall(argv) {
  const options = parseCommon(argv);
  if (options.keys.length === 0) fail("recall needs a path or query", 2);
  const repo = repoInfo(process.cwd());
  const items = recall(repo, options.keys.join(" "), { limit: 5 });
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
  append(repo, { actor: agentId(repo), kind: "verdict", sha: saved.sha, result });
  process.stdout.write(saved.sha.slice(0, 8) + " " + saved.text + "\n");
}

/** The hook chain git would run, plus whether hive is inside it and it is sane. */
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
  const hooked = hooks.every((entry) => entry.ok);
  const mode = getMode(repo);
  const leases = listLeases(repo);
  const config = configChecks(repo, { actor: agentId(repo) });
  const rows = [
    ["node", process.version, true],
    ["git", gitVersion, true],
    ["hook installed", String(hooked), hooked],
    ["hooks", hooks.map((entry) => entry.name + "=" + (entry.present ? "yes" : "no")).join(", "), true],
    [
      "hook chains",
      hooks.map((entry) => entry.name + " depth=" + entry.depth + (entry.cycle ? " LOOP" : "")).join(", "),
      hooks.every((entry) => !entry.cycle && entry.depth <= MAX_CHAIN_DEPTH),
    ],
  ];
  for (const entry of hooks) {
    if (entry.cycle) {
      rows.push(["hook chain " + entry.name, "loops: " + entry.files.join(" -> ") + "; fix: hive init", false]);
    } else if (!entry.present) {
      rows.push(["hook chain " + entry.name, "hive-consensus is not in the chain; fix: hive init", false]);
    } else if (entry.depth > MAX_CHAIN_DEPTH) {
      rows.push(["hook chain " + entry.name, "depth " + entry.depth + " > " + MAX_CHAIN_DEPTH + "; fix: hive init", false]);
    }
  }
  let failed = false;
  for (const [label, value, pass] of rows) {
    if (!pass) failed = true;
    process.stdout.write((pass ? "ok   " : "FAIL ") + label + ": " + value + "\n");
  }
  // The install record is advisory: a stale one still prints a repair command but
  // does not make doctor fail, because no command resolves binaries through it.
  for (const check of config) {
    process.stdout.write((check.level === "ok" ? "ok   " : "warn ") + "config: " + check.message + "\n");
  }
  process.exit(failed ? 1 : 0);
}

function commandHook(argv) {
  const hook = argv[0];
  const repo = repoInfo(process.cwd());
  if (hook === "pre-commit") process.exit(preCommit(repo));
  if (hook === "pre-merge-commit") process.exit(preMergeCommit(repo));
  if (hook === "reference-transaction") {
    const phase = argv[1] || "";
    const input = fs.readFileSync(0, "utf8");
    process.exit(referenceTransaction(repo, { phase, input }));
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
    if (command === "hook") return commandHook(rest);
    fail("unknown command: " + command, 2);
  } catch (error) {
    fail(error && error.message ? error.message : String(error));
  }
}
