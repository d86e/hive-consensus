/**
 * Optional hard boundary for task-scoped workers.
 *
 * A runner that hands out task cards exports HIVE_TASK_ID and HIVE_TASK_SCOPE (a JSON
 * array of repository-relative paths/globs). The pre-commit hook matches every staged
 * path against that scope and refuses the commit when something is outside it. This is
 * deliberately opt-in and fail-open: humans, the queen and repositories without the
 * variables keep the announce-only behavior.
 */

const SPECIAL = new Set(".+^$()|[]{}\\".split(""));

function toPosix(value) {
  return String(value === undefined || value === null ? "" : value).replace(/\\/g, "/");
}

function stripRepoTop(text, repoTop) {
  if (!repoTop) return text;
  const top = toPosix(repoTop).replace(/\/+$/, "");
  if (top === "" || top === "/") return text;
  for (const candidate of [top, "/" + top.replace(/^\/+/, "")]) {
    if (text === candidate) return ".";
    if (text.startsWith(candidate + "/")) return text.slice(candidate.length + 1);
  }
  return text;
}

/** Normalize a scope/allow entry to a repository-relative pattern. */
export function normalizePattern(value, repoTop = null) {
  let text = stripRepoTop(toPosix(value).trim(), repoTop);
  if (text === "") return "";
  text = text.replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
  if (text === "") return "";
  if (text === ".") return "**";
  return text;
}

/** Parse a list from HIVE_TASK_SCOPE / HIVE_SCOPE_ALLOW: JSON array first, then commas. */
export function parseList(raw, repoTop = null) {
  if (raw === undefined || raw === null) return [];
  const text = String(raw).trim();
  if (text === "") return [];
  let values = null;
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) values = parsed;
  } catch {
    values = null;
  }
  if (values === null) values = text.split(",");
  return values
    .map((value) => normalizePattern(value, repoTop))
    .filter((value) => value !== "");
}

/**
 * Resolve the scope from the environment.
 * Returns null when enforcement must be skipped (no task id, empty scope, disabled),
 * { failOpen: true, error } when the declaration cannot be parsed, and
 * { taskId, patterns, allow } when it can be enforced.
 */
export function parseScope(env = process.env, { repoTop = null } = {}) {
  try {
    const taskId = String(env.HIVE_TASK_ID === undefined || env.HIVE_TASK_ID === null ? "" : env.HIVE_TASK_ID).trim();
    if (taskId === "") return null;
    const enforce = String(env.HIVE_SCOPE_ENFORCE === undefined ? "" : env.HIVE_SCOPE_ENFORCE).trim().toLowerCase();
    if (enforce === "0" || enforce === "false" || enforce === "off" || enforce === "no") return null;
    const raw = env.HIVE_TASK_SCOPE;
    if (raw === undefined || raw === null || String(raw).trim() === "") return null;
    let parsed;
    try {
      parsed = JSON.parse(String(raw));
    } catch {
      return { failOpen: true, error: "HIVE_TASK_SCOPE is not valid JSON" };
    }
    if (!Array.isArray(parsed)) return { failOpen: true, error: "HIVE_TASK_SCOPE must be a JSON array" };
    const patterns = parsed.map((value) => normalizePattern(value, repoTop)).filter((value) => value !== "");
    if (patterns.length === 0) return null;
    const allow = parseList(env.HIVE_SCOPE_ALLOW, repoTop);
    return { taskId, patterns, allow };
  } catch (error) {
    return { failOpen: true, error: "scope declaration could not be read: " + (error && error.message ? error.message : String(error)) };
  }
}

function globToRegExp(pattern) {
  let source = "^";
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        if (pattern[index + 2] === "/") {
          source += "(?:[^/]+/)*";
          index += 2;
        } else {
          source += ".*";
          index += 1;
        }
      } else {
        source += "[^/]*";
      }
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      continue;
    }
    source += SPECIAL.has(char) ? "\\" + char : char;
  }
  return new RegExp(source + "$");
}

function hasGlob(pattern) {
  return pattern.includes("*") || pattern.includes("?");
}

/**
 * One staged path against one declared entry. A plain entry is a directory prefix
 * ("src" covers "src/a.ts" and "src/a/b.ts"); a glob supports * inside one segment
 * and ** across segments.
 */
export function matchesPattern(file, pattern) {
  const target = toPosix(file).replace(/^\.\//, "");
  if (!hasGlob(pattern)) return target === pattern || target.startsWith(pattern + "/");
  try {
    return globToRegExp(pattern).test(target);
  } catch {
    return false;
  }
}

/** .hive/ is coordination metadata: it never needs to be part of a task scope. */
export function isAlwaysAllowed(file) {
  const target = toPosix(file);
  return target === ".hive" || target.startsWith(".hive/");
}

/** Split staged paths into covered and out-of-scope lists for a resolved scope. */
export function checkScope(paths, scope) {
  const blocked = [];
  for (const raw of paths) {
    const file = toPosix(raw);
    if (isAlwaysAllowed(file)) continue;
    const covered =
      (scope.allow || []).some((pattern) => matchesPattern(file, pattern)) ||
      scope.patterns.some((pattern) => matchesPattern(file, pattern));
    if (!covered && !blocked.includes(file)) blocked.push(file);
  }
  return { ok: blocked.length === 0, blocked };
}
