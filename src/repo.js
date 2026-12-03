import fs from "node:fs";
import path from "node:path";
import { out } from "./git.js";

export function repoInfo(cwd = process.cwd()) {
  const gitDir = out(["rev-parse", "--absolute-git-dir"], { cwd });
  const top = out(["rev-parse", "--show-toplevel"], { cwd });
  return { cwd, gitDir, top, stateDir: path.join(top, ".hive"), gitStateDir: path.join(gitDir, "hive") };
}

export function ensureState(repo) {
  for (const dir of [repo.stateDir, path.join(repo.stateDir, "lessons"), path.join(repo.stateDir, "skills")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

/** Repository-relative path (forward slashes). */
export function relPath(repo, file) {
  return path.relative(repo.top, path.resolve(repo.cwd, file)).split(path.sep).join("/");
}
