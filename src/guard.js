import path from "node:path";
import { append } from "./events.js";
import { DEFAULT_TTL_MS, claim, describeDenied } from "./lease.js";
import { publish } from "./board.js";

/** Path-bearing keys in the tool payloads of Claude Code, Cursor and DSH. */
const PATH_KEYS = ["file_path", "filePath", "notebook_path", "target_file", "paths", "files", "path"];
/** Keys whose value is the tool argument bag; scanned in preference to the whole payload. */
const BAG_KEYS = ["tool_input", "toolInput", "toolArgs", "tool_args", "arguments", "params", "input"];
/** State the swarm owns; a write here must not mint a lease. */
const SKIP_PREFIXES = [".git/", ".hive/"];

function pick(value) {
  if (typeof value === "string" && value.trim() !== "") return [value];
  if (Array.isArray(value)) return value.filter((item) => typeof item === "string" && item.trim() !== "");
  return [];
}

/**
 * Collect every path in a hook payload. Recognised bags are scanned first so an
 * unrelated "path" field elsewhere in the envelope cannot mint a lease.
 */
export function extractPaths(payload, found = []) {
  if (payload === null || typeof payload !== "object") return found;
  if (Array.isArray(payload)) {
    for (const item of payload) extractPaths(item, found);
    return found;
  }
  const keys = Object.keys(payload);
  const bags = keys.filter((key) => BAG_KEYS.includes(key));
  const source = bags.length > 0 ? bags : keys;
  for (const key of source) {
    const value = payload[key];
    if (PATH_KEYS.includes(key)) found.push(...pick(value));
    else if (value !== null && typeof value === "object") extractPaths(value, found);
  }
  return found;
}

export function parsePayload(text) {
  const raw = String(text || "").trim();
  if (raw === "") return {};
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Repository-relative path, or a reason it cannot be guarded. */
export function normalize(repo, file) {
  if (typeof file !== "string" || file.trim() === "") return { skip: "empty path" };
  const absolute = path.resolve(repo.cwd, file);
  const relative = path.relative(repo.top, absolute).split(path.sep).join("/");
  if (relative === "" || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) {
    return { deny: "outside the repository: " + file };
  }
  if (SKIP_PREFIXES.some((prefix) => relative.startsWith(prefix))) return { skip: "state path: " + relative };
  return { key: relative };
}

/** The deepest directory that covers every path, used when there are too many. */
export function commonDir(keys) {
  if (keys.length === 0) return "";
  const split = keys.map((key) => key.split("/").slice(0, -1));
  const first = split[0];
  let index = 0;
  while (index < first.length && split.every((parts) => parts[index] === first[index])) index++;
  return first.slice(0, index).join("/");
}

/**
 * Guard a tool call: grant (and auto-sign) the leases it needs, or deny it.
 * Returns { ok, keys, collapsed, denied: [{ key, message }], skipped }.
 */
export function guard(repo, { paths, identity, task, ttlMs = DEFAULT_TTL_MS, maxLeases = 32 }) {
  const keys = [];
  const denied = [];
  const skipped = [];
  for (const file of paths) {
    const result = normalize(repo, file);
    if (result.deny) denied.push({ key: file, message: result.deny });
    else if (result.skip) skipped.push(result.skip);
    else if (!keys.includes(result.key)) keys.push(result.key);
  }
  if (denied.length > 0) return { ok: false, keys, denied, skipped, collapsed: false };

  let guarded = keys;
  let collapsed = false;
  if (guarded.length > maxLeases) {
    const dir = commonDir(guarded);
    if (dir !== "") {
      guarded = [dir];
      collapsed = true;
    }
  }

  const result = claim(repo, { keys: guarded, identity, task, ttlMs });
  if (!result.granted) {
    return {
      ok: false,
      keys: guarded,
      collapsed,
      skipped,
      denied: result.denied.map((entry) => ({
        key: entry.key,
        message:
          entry.reason === "instance"
            ? "held by another instance of " + identity.agent + " (same HIVE_AGENT, different HIVE_INSTANCE)"
            : entry.reason === "overlap"
              ? "conflicts with the live lease on " + entry.conflict + " — " + describeDenied(entry.lease)
              : entry.lease
                ? describeDenied(entry.lease)
                : "lease unavailable, retry",
      })),
    };
  }

  publish(repo, { agent: identity.agent, task, state: "working", files: guarded });
  append(repo, { actor: identity.agent, kind: "guard", keys: guarded, ttlMs, collapsed });
  return { ok: true, keys: guarded, denied: [], skipped, collapsed };
}
