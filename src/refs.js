import { git, out } from "./git.js";

export const NS = "refs/hive/v1";

/**
 * Every keyed ref ends with this leaf component. Without it a lease on "src"
 * (a ref file) and a lease on "src/auth.ts" (which needs "src" to be a
 * directory) collide in the loose ref store.
 */
export const KEY_LEAF = "__key__";

/** Encode one path segment so it is a legal git ref component. */
function encodeSegment(segment) {
  let value = encodeURIComponent(segment);
  if (value.startsWith(".")) value = "%2E" + value.slice(1);
  if (/\.lock$/i.test(segment)) value = value.replace(/\.lock$/i, "%2Elock");
  if (value.length === 0) throw new Error("empty path segment");
  return value;
}

/** "src/auth.ts" -> "src/auth.ts"; keeps slashes, escapes the rest. */
export function toRefKey(input) {
  const parts = String(input).trim().split("/").filter((part) => part.length > 0 && part !== ".");
  if (parts.length === 0) throw new Error("empty key: " + JSON.stringify(input));
  if (parts.some((part) => part === "..")) throw new Error("invalid key: " + JSON.stringify(input));
  return parts.map(encodeSegment).join("/");
}

export function refName(kind, key) {
  return NS + "/" + kind + "/" + key + "/" + KEY_LEAF;
}

/** Inverse of refName: strip the prefix and the leaf component. */
export function keyFromRef(kind, ref) {
  const prefix = NS + "/" + kind + "/";
  return ref.slice(prefix.length, -(KEY_LEAF.length + 1));
}

/**
 * One consistent observation of a ref: the sha it had and the JSON blob that sha
 * points at. Callers that need compare-and-swap MUST reuse `sha` as the old value
 * instead of reading the ref a second time (a second read can observe a newer
 * writer and turn a CAS into a blind overwrite).
 */
export function readRefEntry(repo, ref) {
  const rev = git(["rev-parse", "--verify", "--quiet", ref], { cwd: repo.top, allowFail: true });
  if (rev.status !== 0) return { exists: false, sha: null, value: null };
  const sha = rev.stdout.trim();
  const blob = git(["cat-file", "blob", sha], { cwd: repo.top, allowFail: true });
  if (blob.status !== 0) return { exists: true, sha, value: null };
  try { return { exists: true, sha, value: JSON.parse(blob.stdout) }; } catch { return { exists: true, sha, value: null }; }
}

/** Read the JSON blob a ref points at, or null. */
export function readRef(repo, ref) {
  return readRefEntry(repo, ref).value;
}

export function readRefSha(repo, ref) {
  const result = git(["rev-parse", "--verify", "--quiet", ref], { cwd: repo.top, allowFail: true });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function refExists(repo, ref) {
  return git(["rev-parse", "--verify", "--quiet", ref], { cwd: repo.top, allowFail: true }).status === 0;
}

function zero(blob) {
  return "0".repeat(blob.length);
}

function hashBlob(repo, value) {
  return out(["hash-object", "-w", "--stdin"], { cwd: repo.top, input: JSON.stringify(value) });
}
/**
 * Create or replace one ref with a JSON blob.
 * `old === undefined` means "whatever it is now" (single-writer refs such as
 * the board and the mode); pass an explicit sha (or null) for compare-and-swap.
 */
export function writeRef(repo, ref, value, old = undefined) {
  const blob = hashBlob(repo, value);
  const expected = old === undefined ? readRefSha(repo, ref) : old;
  const result = git(["update-ref", ref, blob, expected || zero(blob)], { cwd: repo.top, allowFail: true });
  return { ok: result.status === 0, blob, stderr: (result.stderr || "").trim() };
}

/**
 * Delete a ref. With `old` this is a compare-and-swap delete: git refuses the
 * deletion when the ref no longer points at that sha, so a stale holder can never
 * delete a lease someone else has just taken over.
 */
export function deleteRef(repo, ref, old = null) {
  const args = ["update-ref", "-d", ref];
  if (old) args.push(old);
  return git(args, { cwd: repo.top, allowFail: true }).status === 0;
}

/**
 * Update several refs in one transaction: either all of them move or none do.
 * updates: [{ ref, value, old }]
 */
export function writeRefs(repo, updates) {
  if (updates.length === 0) return { ok: true };
  const lines = ["start"];
  for (const update of updates) {
    const blob = hashBlob(repo, update.value);
    lines.push("update " + update.ref + " " + blob + " " + (update.old || zero(blob)));
  }
  lines.push("prepare", "commit");
  const result = git(["update-ref", "--stdin"], { cwd: repo.top, input: lines.join("\n") + "\n", allowFail: true });
  return { ok: result.status === 0, stderr: (result.stderr || "").trim() };
}

/** Replace one ref with no compare-and-swap; the last announcement wins. */
export function replaceRef(repo, ref, value) {
  const blob = hashBlob(repo, value);
  const result = git(["update-ref", ref, blob], { cwd: repo.top, allowFail: true });
  return { ok: result.status === 0, blob, stderr: (result.stderr || "").trim() };
}

/** All refs of one kind, decoded into [{ key, ref, value }]. */
export function listRefs(repo, kind) {
  const prefix = NS + "/" + kind + "/";
  const raw = git(["for-each-ref", "--format=%(refname)", prefix], { cwd: repo.top }).stdout.trim();
  if (!raw) return [];
  return raw
    .split("\n")
    .filter((ref) => ref.endsWith("/" + KEY_LEAF))
    .map((ref) => ({ kind, ref, key: keyFromRef(kind, ref), value: readRef(repo, ref) }));
}
