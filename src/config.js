import fs from "node:fs";
import path from "node:path";
import { append } from "./events.js";
import { readJson, writeJson } from "./repo.js";

/**
 * .hive/config.json is a local install record, not protocol state and not an
 * input to binary resolution: commands are resolved by the caller (env override,
 * repository node_modules, PATH). It therefore records only portable facts; the
 * one exception is an absolute path the user explicitly asked to pin.
 */
export const CONFIG_SCHEMA = 2;
export const HIVE = "hive-consensus";

export const VERSION = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

/** Absolute-path fields written by init <= 1.2.0: the dev checkout and its node. */
const LEGACY_PATH_FIELDS = ["cli", "node"];

export function configPath(repo) {
  return path.join(repo.stateDir, "config.json");
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The absolute-path fields a pre-portable (1.x) config carried. */
export function legacyFields(raw) {
  if (!isRecord(raw)) return [];
  return LEGACY_PATH_FIELDS.filter((key) => Object.hasOwn(raw, key));
}

export function isLegacy(raw) {
  if (!isRecord(raw)) return false;
  return (
    LEGACY_PATH_FIELDS.some((key) => Object.hasOwn(raw, key)) ||
    typeof raw.version === "number" ||
    typeof raw.hive !== "string"
  );
}

function installedAt(raw) {
  const value = isRecord(raw) ? raw.installedAt : null;
  return typeof value === "string" && !Number.isNaN(Date.parse(value))
    ? value
    : new Date().toISOString();
}

/** The current portable record. Only an explicit --pin adds an absolute path. */
export function buildConfig({ pin = null } = {}) {
  const config = {
    schemaVersion: CONFIG_SCHEMA,
    hive: HIVE,
    version: VERSION,
    installedAt: new Date().toISOString(),
  };
  if (pin) config.pin = path.resolve(pin);
  return config;
}

/** Build the portable record from a legacy one, preserving installedAt. */
export function migrateConfig(raw) {
  const config = {
    schemaVersion: CONFIG_SCHEMA,
    hive: HIVE,
    version: VERSION,
    installedAt: installedAt(raw),
  };
  // A pin could only have come from an explicit --pin; keep it if it is absolute.
  if (isRecord(raw) && typeof raw.pin === "string" && path.isAbsolute(raw.pin)) {
    config.pin = raw.pin;
  }
  return config;
}

export function writeConfig(repo, { pin = null } = {}) {
  const config = buildConfig({ pin });
  writeJson(configPath(repo), config);
  return config;
}

/**
 * Read the record, migrating a legacy file in place once. Returns the parsed
 * record plus what had to be repaired. Never throws.
 */
export function readConfig(repo, { persist = true, actor = "hive" } = {}) {
  const file = configPath(repo);
  const exists = fs.existsSync(file);
  const raw = readJson(file, null);
  if (!exists || !isRecord(raw)) {
    return {
      config: null,
      exists,
      migrated: false,
      legacyFields: [],
      warnings: [exists ? "config.json is not valid JSON" : "config.json is missing"],
    };
  }
  if (isLegacy(raw)) {
    const fields = legacyFields(raw);
    const config = migrateConfig(raw);
    if (persist) {
      writeJson(file, config);
      append(repo, { actor, kind: "migrate", from: "legacy", fields });
    }
    return { config, exists, migrated: persist, legacyFields: fields, warnings: [] };
  }
  const warnings = [];
  if (typeof raw.schemaVersion === "number" && raw.schemaVersion > CONFIG_SCHEMA) {
    warnings.push("config.json uses schema " + raw.schemaVersion + " but this hive reads " + CONFIG_SCHEMA);
  }
  return { config: raw, exists, migrated: false, legacyFields: [], warnings };
}

/** Raw inspection that does not migrate: doctor needs to report the old format. */
export function inspectConfig(repo) {
  const file = configPath(repo);
  const exists = fs.existsSync(file);
  const raw = exists ? readJson(file, null) : null;
  return {
    file,
    exists,
    raw,
    invalid: exists && !isRecord(raw),
    legacy: exists && isRecord(raw) && isLegacy(raw),
    legacyFields: isRecord(raw) ? legacyFields(raw) : [],
  };
}

/**
 * Doctor lines for the install record. Every problem comes with a repair command;
 * none of them is fatal, because no command resolves binaries through this file.
 */
export function configChecks(repo, { actor = "hive" } = {}) {
  const before = inspectConfig(repo);
  if (!before.exists) return [{ level: "warn", message: "missing; fix: hive init" }];
  if (before.invalid) return [{ level: "warn", message: "not valid JSON; fix: hive init" }];

  const { config, migrated } = readConfig(repo, { actor });
  const checks = [];
  if (migrated) {
    const removed = before.legacyFields.length > 0
      ? "fields (" + before.legacyFields.join(", ") + ")"
      : "schema";
    checks.push({
      level: "warn",
      message: "migrated legacy " + removed + "; fix: hive init to refresh version and installedAt",
    });
  } else if (typeof config.schemaVersion === "number" && config.schemaVersion > CONFIG_SCHEMA) {
    checks.push({ level: "warn", message: "schema " + config.schemaVersion + " is newer than this hive; fix: upgrade hive-consensus" });
  }
  if (config.version !== VERSION) {
    checks.push({
      level: "warn",
      message: "records hive-consensus " + config.version + " but this is " + VERSION + "; fix: hive init",
    });
  }
  if (typeof config.pin === "string" && config.pin !== "") {
    if (!path.isAbsolute(config.pin)) {
      checks.push({ level: "warn", message: "pin is not an absolute path: " + config.pin + "; fix: hive init --pin <path> (or hive init to drop it)" });
    } else if (!fs.existsSync(config.pin)) {
      checks.push({ level: "warn", message: "pinned path does not exist: " + config.pin + "; fix: hive init --pin <path> (or hive init to drop it)" });
    } else {
      checks.push({
        level: "warn",
        message: "pinned to " + config.pin + " — local machine only; re-run hive init on another machine",
      });
    }
  }
  if (checks.length === 0) {
    checks.push({ level: "ok", message: config.hive + " " + config.version + ", schema " + CONFIG_SCHEMA + ", no pinned path" });
  }
  return checks;
}
