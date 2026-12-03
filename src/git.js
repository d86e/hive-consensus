import { spawnSync } from "node:child_process";

/** Run git. Throws on spawn failure, or on a non-zero exit unless allowFail. */
export function git(args, { cwd, env, input, allowFail = false } = {}) {
  const result = spawnSync("git", args, {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (!allowFail && result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error("git " + args.join(" ") + " failed (exit " + result.status + ")" + (detail ? ": " + detail : ""));
  }
  return result;
}

export function out(args, opts) {
  return git(args, opts).stdout.trim();
}

export function ok(args, opts) {
  return git(args, { ...opts, allowFail: true }).status === 0;
}

/** True when the repository has at least one commit. */
export function hasHead(cwd) {
  return ok(["rev-parse", "--verify", "--quiet", "HEAD"], { cwd });
}
