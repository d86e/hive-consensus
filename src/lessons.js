import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./atomic.js";
import { append, eventsPath } from "./events.js";
import { withLock } from "./lock.js";

const STATUSES = ["hypothesis", "confirmed", "stale", "promoted"];
const KNOWN_ORDER = ["scope", "evidence", "status", "recalls", "wins", "losses", "lastUsedAt"];
const DAY_MS = 86400000;
const LESSON_LOCK = "lessons";

function slug(text) {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 8);
}

function lessonsDir(repo) {
  return path.join(repo.stateDir, "lessons");
}

function toCount(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

/**
 * Parse one lesson file: the free-form frontmatter (unknown keys are preserved),
 * the experience counters and the markdown body.
 */
function parseLesson(file) {
  const raw = fs.readFileSync(file, "utf8");
  const match = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  const meta = {};
  let body = raw;
  if (match) {
    body = match[2];
    for (const line of match[1].split("\n")) {
      const at = line.indexOf(":");
      if (at > 0) meta[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
    // Empty fields are omitted when rendering; keep the parser's public shape stable.
    if (meta.lastUsedAt === undefined) meta.lastUsedAt = "";
  }
  return {
    id: path.basename(file, ".md"),
    file,
    meta,
    scope: meta.scope || "*",
    evidence: meta.evidence || "",
    status: meta.status || "hypothesis",
    recalls: toCount(meta.recalls),
    wins: toCount(meta.wins),
    losses: toCount(meta.losses),
    lastUsedAt: meta.lastUsedAt || "",
    text: body.trim(),
  };
}

/** Render a lesson back to markdown: known fields first, unknown ones preserved. */
function renderLesson(lesson) {
  const meta = { ...lesson.meta };
  meta.scope = lesson.scope;
  meta.evidence = lesson.evidence;
  meta.status = lesson.status;
  meta.recalls = String(lesson.recalls);
  meta.wins = String(lesson.wins);
  meta.losses = String(lesson.losses);
  meta.lastUsedAt = lesson.lastUsedAt || "";
  const extras = Object.keys(lesson.meta).filter((key) => !KNOWN_ORDER.includes(key));
  const lines = ["---"];
  for (const key of KNOWN_ORDER.concat(extras)) {
    const value = meta[key];
    if (value === undefined) continue;
    // An empty value renders as "key:" (no trailing space, still parsed as "").
    lines.push(value === "" ? key + ":" : key + ": " + String(value));
  }
  lines.push("---", lesson.text, "");
  return lines.join("\n");
}

/** Add one lesson: a small markdown file with a machine-readable header. */
export function add(repo, { scope, evidence, status, text }) {
  const selected = status || "hypothesis";
  if (!STATUSES.includes(selected)) throw new Error("status must be one of: " + STATUSES.join(", "));
  if (!text || !text.trim()) throw new Error("lesson text is required");

  const id = new Date().toISOString().replace(/[:.]/g, "-") + "-" + slug(text);
  const file = path.join(lessonsDir(repo), id + ".md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const content = renderLesson({
    meta: {},
    scope: scope || "*",
    evidence: evidence || "",
    status: selected,
    recalls: 0,
    wins: 0,
    losses: 0,
    lastUsedAt: "",
    text: text.trim(),
  });
  writeFileAtomic(file, content);
  return { id, file };
}

export function list(repo) {
  const dir = lessonsDir(repo);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .map((name) => parseLesson(path.join(dir, name)))
    .sort((a, b) => (a.id < b.id ? 1 : -1));
}

function globToRegExp(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp("^" + escaped.replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*") + "$");
}

function lastUsedMs(lesson) {
  const parsed = lesson.lastUsedAt ? Date.parse(lesson.lastUsedAt) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Record that the lessons were surfaced. Best effort: a recall must still return
 * its lessons when the counter update cannot get the lock, so failures are skipped.
 */
function touchRecalled(repo, lessons, { actor, query }) {
  if (lessons.length === 0) return;
  try {
    withLock(repo, LESSON_LOCK, () => {
      const nowIso = new Date().toISOString();
      const updated = [];
      for (const item of lessons) {
        let lesson;
        try {
          lesson = parseLesson(item.file);
        } catch {
          continue;
        }
        lesson.recalls += 1;
        lesson.lastUsedAt = nowIso;
        writeFileAtomic(lesson.file, renderLesson(lesson));
        updated.push(lesson.id);
      }
      if (updated.length > 0) append(repo, { actor, kind: "lesson_recalled", query, lessons: updated });
    });
  } catch {
    // recall is advisory: never fail it because the usage counters are busy
  }
}

/**
 * Lessons that apply to a path or text query, best first: the win/loss record first
 * (wins minus losses), then the most recently used, then the raw relevance score.
 * The returned lessons get one recall counted and a lesson_recalled event.
 */
export function recall(repo, query, { limit = 5, actor = "hive" } = {}) {
  const now = Date.now();
  const matches = [];
  for (const lesson of list(repo)) {
    if (lesson.status === "stale") continue;
    let relevance = 0;
    for (const pattern of lesson.scope.split(",").map((part) => part.trim()).filter(Boolean)) {
      try {
        if (globToRegExp(pattern).test(query)) relevance = Math.max(relevance, 3);
      } catch {
        // bad glob in a lesson must not break recall
      }
    }
    if (lesson.text.toLowerCase().includes(query.toLowerCase())) relevance = Math.max(relevance, 2);
    if (lesson.status === "confirmed" || lesson.status === "promoted") relevance += 1;
    if (relevance === 0) continue;
    const ageDays = (now - Date.parse(lesson.id.slice(0, 19).replace(/-/g, (match2, index) => (index === 4 || index === 7 ? "-" : match2)))) / DAY_MS;
    matches.push({
      lesson,
      relevance,
      net: lesson.wins - lesson.losses,
      used: lastUsedMs(lesson),
      ageDays: Number.isFinite(ageDays) ? ageDays : 0,
    });
  }
  matches.sort(
    (a, b) =>
      b.net - a.net ||
      b.used - a.used ||
      b.relevance - a.relevance ||
      a.ageDays - b.ageDays ||
      (a.lesson.id < b.lesson.id ? -1 : 1),
  );
  const picked = matches.slice(0, Math.max(0, limit)).map((entry) => ({
    ...entry.lesson,
    relevance: entry.relevance,
    net: entry.net,
  }));
  touchRecalled(repo, picked, { actor, query });
  return picked;
}

/** A lesson_outcome event with the same task, outcome and lesson set already exists? */
function alreadyRecorded(repo, { ids, outcome, task }) {
  const file = eventsPath(repo);
  if (!fs.existsSync(file)) return false;
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return false;
  }
  const wanted = [...ids].map(String).sort().join(",");
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!event || event.kind !== "lesson_outcome") continue;
    if (event.task !== task || event.outcome !== outcome) continue;
    if (!Array.isArray(event.lessons)) continue;
    if ([...event.lessons].map(String).sort().join(",") === wanted) return true;
  }
  return false;
}

/**
 * Record one outcome for a set of lessons: pass increments wins, fail increments
 * losses, and both touch lastUsedAt. The whole set is validated before anything is
 * written; each file is replaced atomically and a mid-batch failure rolls the written
 * files back. A task-scoped record is idempotent: re-running the same task/outcome for
 * the same lesson set is a no-op, so a retried pipeline cannot double-count.
 */
export function record(repo, { ids, outcome, task = null, actor = "hive", now = Date.now() }) {
  if (outcome !== "pass" && outcome !== "fail") throw new Error("outcome must be pass or fail");
  const asked = [...new Set((ids || []).map(String).map((id) => id.trim()).filter(Boolean))];
  if (asked.length === 0) throw new Error("at least one lesson id is required");

  return withLock(repo, LESSON_LOCK, () => {
    const byId = new Map(list(repo).map((lesson) => [lesson.id, lesson]));
    const missing = asked.filter((id) => !byId.has(id));
    if (missing.length > 0) throw new Error("unknown lesson: " + missing.join(", "));
    if (task && alreadyRecorded(repo, { ids: asked, outcome, task })) {
      return { applied: false, duplicate: true, lessons: asked, outcome, task };
    }

    const lessons = asked.map((id) => byId.get(id));
    const originals = new Map(lessons.map((lesson) => [lesson.id, fs.readFileSync(lesson.file, "utf8")]));
    const written = [];
    try {
      for (const lesson of lessons) {
        if (outcome === "pass") lesson.wins += 1;
        else lesson.losses += 1;
        lesson.lastUsedAt = new Date(now).toISOString();
        writeFileAtomic(lesson.file, renderLesson(lesson));
        written.push(lesson);
      }
    } catch (error) {
      for (const lesson of written) {
        try {
          writeFileAtomic(lesson.file, originals.get(lesson.id));
        } catch {
          // best effort rollback; the original error is the one that matters
        }
      }
      throw error;
    }
    append(repo, { actor, kind: "lesson_outcome", lessons: asked, outcome, task: task || null });
    return {
      applied: true,
      duplicate: false,
      lessons: asked,
      outcome,
      task: task || null,
      counts: lessons.map((lesson) => ({ id: lesson.id, wins: lesson.wins, losses: lesson.losses })),
    };
  });
}

/**
 * Lessons whose experience has decayed: losses at least 2 with no wins, or unused for
 * more than days. Read-only: the list is only reported, nothing is deleted.
 */
export function stale(repo, { days = 90, now = Date.now() } = {}) {
  if (!Number.isInteger(days) || days < 0) throw new Error("--days must be a non-negative integer");
  const cutoff = now - days * DAY_MS;
  const items = [];
  for (const lesson of list(repo)) {
    let lastMs = Number.NaN;
    if (lesson.lastUsedAt) lastMs = Date.parse(lesson.lastUsedAt);
    if (!Number.isFinite(lastMs)) {
      try {
        lastMs = fs.statSync(lesson.file).mtimeMs;
      } catch {
        lastMs = 0;
      }
    }
    const reasons = [];
    if (lesson.losses >= 2 && lesson.wins === 0) reasons.push("losses");
    if (lastMs <= cutoff) reasons.push("unused");
    if (reasons.length === 0) continue;
    items.push({
      id: lesson.id,
      scope: lesson.scope,
      status: lesson.status,
      wins: lesson.wins,
      losses: lesson.losses,
      recalls: lesson.recalls,
      lastUsedAt: lesson.lastUsedAt || null,
      lastUsedAtMs: lastMs,
      reasons,
      text: lesson.text.split("\n")[0].slice(0, 160),
    });
  }
  items.sort((a, b) => a.lastUsedAtMs - b.lastUsedAtMs || (a.id < b.id ? -1 : 1));
  return items;
}
