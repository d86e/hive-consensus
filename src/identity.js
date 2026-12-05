import os from "node:os";
import { git } from "./git.js";

/**
 * One identity resolver for claims, renewals, releases, the guard and the hooks.
 *
 * agent    identifies a worker in the board and the events log.
 * instance distinguishes several processes that share one agent name (a shared
 *          DSH runner identity, for example): set HIVE_INSTANCE per worker. When
 *          it is unset the instance falls back to the agent, so a one-name-per-
 *          worker setup keeps working exactly as before.
 *
 * A lease is only "mine" when both the agent and the instance match.
 */
export function instanceFor(agent) {
  return (process.env.HIVE_INSTANCE || "").trim() || agent;
}

/**
 * The explicitly configured identity: HIVE_AGENT, then git config hive.agent.
 * Returns null when neither is set — callers that must fail closed (the hooks)
 * check for that instead of silently inventing an identity.
 */
export function configuredIdentity(repo) {
  const fromEnv = (process.env.HIVE_AGENT || "").trim();
  if (fromEnv) return { agent: fromEnv, instance: instanceFor(fromEnv), source: "env" };
  const fromConfig = git(["config", "--get", "hive.agent"], { cwd: repo.top, allowFail: true }).stdout.trim();
  if (fromConfig) return { agent: fromConfig, instance: instanceFor(fromConfig), source: "config" };
  return null;
}

/** Identity for CLI commands: configured, else a volatile host:pid (see SPEC limits). */
export function agentId(repo) {
  const configured = configuredIdentity(repo);
  if (configured) return configured.agent;
  return os.hostname() + ":" + process.pid;
}

/**
 * Identity for one-shot tool hooks: a fresh process per call, so host:pid would
 * mint a new agent for every write. Falls back to a host-stable name instead.
 */
export function stableAgent(repo) {
  const configured = configuredIdentity(repo);
  if (configured) return configured.agent;
  return "toolguard@" + os.hostname();
}


/**
 * Event attribution decoupled from the claim identity. HIVE_EVENT_ACTOR is set
 * by the runner for worker CLI calls (worker:<role>); the claim owner still uses
 * HIVE_AGENT so leases/recovery keep the runner identity.
 * @param {string} fallback
 * @returns {string}
 */
export function eventActor(fallback) {
  const value = (process.env.HIVE_EVENT_ACTOR || "").trim();
  return value !== "" ? value : fallback;
}
/** The { agent, instance } pair for a command that always runs under some name. */
export function currentIdentity(repo, agent) {
  const selected = agent || agentId(repo);
  return { agent: selected, instance: instanceFor(selected) };
}
