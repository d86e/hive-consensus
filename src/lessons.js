import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const STATUSES = ["hypothesis", "confirmed", "stale", "promoted"];

function slug(text) {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 8);
}

/** Add one lesson: a small markdown file with a machine-readable header. */
export function add(repo, { scope, evidence, status, text }) {
  const selected = status || "hypothesis";
  if (!STATUSES.includes(selected)) throw new Error("status must be one of: " + STATUSES.join(", "));
  if (!text || !text.trim()) throw new Error("lesson text is required");

  const id = new Date().toISOString().replace(/[:.]/g, "-") + "-" + slug(text);
  const file = path.join(repo.stateDir, "lessons", id + ".md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [
    "---",
    "scope: " + (scope || "*"),
    "evidence: " + (evidence || ""),
    "status: " + selected,
    "---",
    text.trim(),
    "",
  ];
  fs.writeFileSync(file, lines.join("\n"));
  return { id, file };
}

function parse(file) {
  const raw = fs.readFileSync(file, "utf8");
  const match = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  const meta = {};
  let body = raw;
  if (match) {
    body = match[2];
    for (const line of match[1].split("\n")) {
      const at = line.indexOf(":");
      if (at > 0) meta[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
  }
  return {
    id: path.basename(file, ".md"),
    file,
    scope: meta.scope || "*",
    evidence: meta.evidence || "",
    status: meta.status || "hypothesis",
    text: body.trim(),
  };
}

export function list(repo) {
  const dir = path.join(repo.stateDir, "lessons");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .map((name) => parse(path.join(dir, name)))
    .sort((a, b) => (a.id < b.id ? 1 : -1));
}

function globToRegExp(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp("^" + escaped.replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*") + "$");
}

/** Lessons that apply to a path or text query, best first. */
export function recall(repo, query, { limit = 5 } = {}) {
  const now = Date.now();
  const scored = [];
  for (const lesson of list(repo)) {
    if (lesson.status === "stale") continue;
    let score = 0;
    for (const pattern of lesson.scope.split(",").map((part) => part.trim()).filter(Boolean)) {
      try {
        if (globToRegExp(pattern).test(query)) score = Math.max(score, 3);
      } catch {
        // bad glob in a lesson must not break recall
      }
    }
    if (lesson.text.toLowerCase().includes(query.toLowerCase())) score = Math.max(score, 2);
    if (lesson.status === "confirmed" || lesson.status === "promoted") score += 1;
    if (score === 0) continue;
    const ageDays = (now - Date.parse(lesson.id.slice(0, 19).replace(/-/g, (m, i) => (i === 4 || i === 7 ? "-" : m)))) / 86400000;
    scored.push({ ...lesson, score, ageDays: Number.isFinite(ageDays) ? ageDays : 0 });
  }
  return scored.sort((a, b) => b.score - a.score || a.ageDays - b.ageDays).slice(0, limit);
}
