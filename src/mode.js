import { NS, readRef, writeRef } from "./refs.js";

export const MODE_REF = NS + "/mode";
export const MODES = ["free", "freeze"];

export function getMode(repo) {
  return readRef(repo, MODE_REF) || { mode: "free", reason: "", since: null };
}

export function setMode(repo, mode, reason) {
  if (!MODES.includes(mode)) throw new Error("mode must be one of: " + MODES.join(", "));
  const result = writeRef(repo, MODE_REF, {
    v: 1,
    mode,
    reason: reason || "",
    since: new Date().toISOString(),
  });
  if (!result.ok) throw new Error("could not update " + MODE_REF + ": " + result.stderr);
  return getMode(repo);
}
