import { git, out } from "./git.js";

export const NOTES_REF = "hive/verdict";

/** Attach a pass/fail verdict to a commit without touching its tree or history. */
export function addVerdict(repo, { sha, result, note }) {
  if (result !== "pass" && result !== "fail") throw new Error("result must be pass or fail");
  const target = sha ? out(["rev-parse", sha], { cwd: repo.top }) : out(["rev-parse", "HEAD"], { cwd: repo.top });
  const text = result + (note ? ": " + note : "");
  git(["notes", "--ref=" + NOTES_REF, "add", "-f", "-m", text, target], { cwd: repo.top });
  return { sha: target, text };
}

export function showVerdict(repo, sha) {
  const target = sha ? out(["rev-parse", sha], { cwd: repo.top }) : out(["rev-parse", "HEAD"], { cwd: repo.top });
  const result = git(["notes", "--ref=" + NOTES_REF, "show", target], { cwd: repo.top, allowFail: true });
  return result.status === 0 ? { sha: target, text: result.stdout.trim() } : null;
}

/** Every verdict note, newest first. */
export function listVerdicts(repo) {
  const raw = git(["notes", "--ref=" + NOTES_REF, "list"], { cwd: repo.top, allowFail: true });
  if (raw.status !== 0 || !raw.stdout.trim()) return [];
  return raw.stdout
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length >= 2)
    .map(([noteObject, target]) => {
      const text = git(["notes", "--ref=" + NOTES_REF, "show", target], { cwd: repo.top, allowFail: true }).stdout.trim();
      return { sha: target, text };
    });
}
