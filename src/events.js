import fs from "node:fs";
import path from "node:path";

/** Append one coordination event to .hive/events.jsonl. Best effort. */
export function append(repo, event) {
  try {
    const file = path.join(repo.stateDir, "events.jsonl");
    fs.mkdirSync(repo.stateDir, { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
  } catch {
    // telemetry must never break a command
  }
}
