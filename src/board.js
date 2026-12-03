import os from "node:os";
import { git } from "./git.js";
import { NS, deleteRef, listRefs, refName, toRefKey, writeRef } from "./refs.js";

export const STALE_AFTER_MS = 15 * 60 * 1000;

/** Identity used for leases, board entries and events. */
export function agentId(repo) {
  const explicit = (process.env.HIVE_AGENT || "").trim();
  if (explicit) return explicit;
  const configured = git(["config", "--get", "hive.agent"], { cwd: repo.top, allowFail: true }).stdout.trim();
  if (configured) return configured;
  return os.hostname() + ":" + process.pid;
}

/**
 * Identity for a hook process. A tool hook is a fresh process per call, so the
 * host:pid fallback of agentId() would mint a new agent for every write; fall
 * back to a host-stable name instead.
 */
export function stableAgent(repo) {
  const explicit = (process.env.HIVE_AGENT || "").trim();
  if (explicit) return explicit;
  const configured = git(["config", "--get", "hive.agent"], { cwd: repo.top, allowFail: true }).stdout.trim();
  return configured || "toolguard@" + os.hostname();
}

/** Publish (or refresh) this agent presence. Nobody else writes this ref. */
export function publish(repo, { agent, task, state, files }) {
  const key = toRefKey(agent);
  const ref = refName("board", key);
  return writeRef(repo, ref, {
    v: 1,
    agent,
    task: task || "",
    state: state || "working",
    files: files || [],
    updatedAt: new Date().toISOString(),
    host: os.hostname(),
    pid: process.pid,
  });
}

export function unpublish(repo, agent) {
  return deleteRef(repo, refName("board", toRefKey(agent)));
}

/** Everyone on the board, with a live/offline flag. */
export function list(repo, now = Date.now()) {
  return listRefs(repo, "board")
    .filter((entry) => entry.value)
    .map((entry) => ({
      ...entry.value,
      key: entry.key,
      offline: now - Date.parse(entry.value.updatedAt || 0) > STALE_AFTER_MS,
    }))
    .sort((a, b) => (a.agent < b.agent ? -1 : 1));
}

export function render(rows) {
  if (rows.length === 0) return "No agents on the board.";
  const header = ["AGENT", "STATE", "TASK", "FILES", "AGE"];
  const lines = rows.map((row) => [
    row.agent,
    row.offline ? "offline" : row.state,
    (row.task || "-").slice(0, 40),
    (row.files || []).join(", ").slice(0, 40) || "-",
    formatAge(Date.now() - Date.parse(row.updatedAt)),
  ]);
  return table([header, ...lines]);
}

function formatAge(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return seconds + "s ago";
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? minutes + "m ago" : Math.round(minutes / 60) + "h ago";
}

function table(rows) {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => String(row[column]).length)));
  return rows
    .map((row, index) =>
      row
        .map((cell, column) => String(cell).padEnd(widths[column]))
        .join("  ")
        .trimEnd() + (index === 0 ? "\n" + widths.map((width) => "-".repeat(width)).join("  ") : ""),
    )
    .join("\n");
}

export { NS };
