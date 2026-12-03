import path from "node:path";
import { claim, DEFAULT_TTL_MS } from "./lease.js";
import { publish } from "./board.js";

/** Path-bearing keys in the tool payloads of Claude Code, Cursor and DSH. */
const PATH_KEYS = ["file_path", "filePath", "notebook_path", "target_file", "paths", "files", "path"];
/** Keys whose value is the tool argument bag; scanned in preference to the whole payload. */
const BAG_KEYS = ["tool_input", "toolInput", "toolArgs", "tool_args", "arguments", "params", "input"];
/** State the swarm owns; a write here must not mint an announcement. */
const SKIP_PREFIXES = [".git/", ".hive/"];

function pick(value) {
  if (typeof value === "string" && value.trim() !== "") return [value];
  if (Array.isArray(value)) return value.filter((item) => typeof item === "string" && item.trim() !== "");
  return [];
}

/**
 * Collect every path in a hook payload. Recognised bags are scanned first so an
 * unrelated "path" field elsewhere in the envelope cannot mint an announcement.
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

/** Repository-relative path, or why it cannot be announced. */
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
 * Announce a tool call's paths on the consensus board. Guard is an announcement,
 * not a gate: it always succeeds, writes the announcement refs + the board, and
 * reports overlaps with someone else's live announcements as information.
 *
 * Returns { ok: true, keys, collapsed, overlaps, skipped, warnings }. Paths that
 * cannot be announced (outside the repository, hive state) are reported as
 * warnings/skips so the caller can log them without stopping the tool call.
 */
export function guard(repo, { paths, identity, task, ttlMs = DEFAULT_TTL_MS, maxLeases = 32 }) {
  const keys = [];
  const warnings = [];
  const skipped = [];
  for (const file of paths) {
    const result = normalize(repo, file);
    if (result.deny) warnings.push(result.deny);
    else if (result.skip) skipped.push(result.skip);
    else if (!keys.includes(result.key)) keys.push(result.key);
  }

  let announced = keys;
  let collapsed = false;
  if (announced.length > maxLeases) {
    const dir = commonDir(announced);
    if (dir !== "") {
      announced = [dir];
      collapsed = true;
    }
  }

  let overlaps = [];
  if (announced.length > 0) {
    overlaps = claim(repo, { keys: announced, identity, task, ttlMs }).overlaps;
    publish(repo, { agent: identity.agent, task: task || "", state: "working", files: announced });
  }
  return { ok: true, keys: announced, collapsed, overlaps, skipped, warnings };
}
