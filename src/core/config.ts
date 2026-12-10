import { closeSync, openSync, existsSync, mkdirSync, readFileSync, readlinkSync, rmdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { atomicWrite } from "./atomic-file.js";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import YAML from "yaml";
import { ConfigError } from "./errors.js";
import type { AppConfig, ProviderConfig } from "./types.js";

export function configPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return join(xdg, "restaurant-cli", "config.yaml");
}

export function defaultConfig(): AppConfig {
  return {
    version: 1,
    defaults: {
      provider: "resy",
      partySize: 2,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    },
    providers: {},
    scheduler: { backend: "at" },
    logging: { level: "info" },
  };
}

export function loadConfig(): AppConfig {
  if (!existsSync(configPath())) {
    return defaultConfig();
  }
  let raw: unknown;
  try {
    raw = YAML.parse(readFileSync(configPath(), "utf8"));
  } catch (e) {
    throw new ConfigError(`Failed to parse ${configPath()}: ${(e as Error).message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError(`Invalid config at ${configPath()}: expected an object`);
  }
  const defaults = defaultConfig();
  const sections = raw as Record<string, unknown>;
  for (const key of ["defaults", "providers", "scheduler", "logging"]) {
    if (key in sections && (!sections[key] || typeof sections[key] !== "object" || Array.isArray(sections[key]))) {
      throw new ConfigError(`Invalid config section: ${key} must be a mapping`);
    }
  }
  const merged = { ...defaults, ...(raw as object) } as AppConfig;
  merged.defaults = { ...defaults.defaults, ...merged.defaults };
  merged.scheduler = { ...defaults.scheduler, ...merged.scheduler };
  merged.logging = { ...defaults.logging, ...merged.logging };
  merged.providers = { ...(merged.providers ?? {}) };
  if (typeof merged.defaults.provider !== "string" || !merged.defaults.provider ||
      typeof merged.defaults.timezone !== "string" || !merged.defaults.timezone ||
      !Number.isSafeInteger(merged.defaults.partySize) || merged.defaults.partySize < 1) {
    throw new ConfigError("Invalid config defaults: expected provider, timezone and positive integer partySize");
  }
  if (!["at", "daemon"].includes(merged.scheduler.backend)) throw new ConfigError("Invalid config scheduler backend");
  if (!["debug", "info", "warn", "error"].includes(merged.logging.level) ||
      (merged.logging.file !== undefined && typeof merged.logging.file !== "string")) throw new ConfigError("Invalid config logging settings");
  for (const value of Object.values(merged.providers)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new ConfigError("Invalid config provider settings: expected a mapping");
  }
  return merged;
}

export function saveConfig(config: AppConfig): void {
  atomicWrite(configPath(), YAML.stringify(config));
}

const PROCESS_IDENTITY_PATTERN = /^linux:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:\d+$/;
const PID_NAMESPACE_PATTERN = /^linux:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:pid:\[\d+\]$/;
const MAX_UNVERIFIABLE_OWNER_AGE_MS = 5 * 60_000;

/** Namespace inode numbers are meaningful only within the same kernel boot. */
function pidNamespace(): string | null {
  if (process.platform !== "linux") return null;
  try {
    if (Number(readFileSync("/proc/self/stat", "utf8").split(" ", 1)[0]) !== process.pid) return null;
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const namespace = readlinkSync("/proc/self/ns/pid");
    if (readlinkSync("/proc/1/ns/pid") !== namespace) return null;
    const scope = `linux:${bootId}:${namespace}`;
    return PID_NAMESPACE_PATTERN.test(scope) ? scope : null;
  } catch {
    return null;
  }
}

function timeNamespace(): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const namespace = readlinkSync("/proc/self/ns/time");
    return /^time:\[\d+\]$/.test(namespace) ? namespace : undefined;
  } catch { return undefined; }
}

/** Linux start ticks and boot ID stay stable across clock and timezone changes. */
function processIdentity(pid: number): string | undefined {
  if (!pidNamespace()) return undefined;
  try {
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The parenthesized command may itself contain spaces or parentheses.
    // Field 22 is starttime, relative to boot, not a wall-clock timestamp.
    const endOfCommand = stat.lastIndexOf(")");
    if (endOfCommand < 0) return undefined;
    const ticks = stat.slice(endOfCommand + 1).trim().split(/\s+/)[19];
    const identity = `linux:${bootId}:${ticks}`;
    return PROCESS_IDENTITY_PATTERN.test(identity) ? identity : undefined;
  } catch {
    // Unsupported or inaccessible metadata must never evict a live owner.
    return undefined;
  }
}

/** Serialize setup's entire read/merge/write transaction across CLI processes. */
export async function updateConfig(update: (config: AppConfig) => AppConfig): Promise<void> {
  const lock = `${configPath()}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  const candidate = `${lock}.${randomUUID()}`;
  const owner = `owner-${randomUUID()}.json`;
  mkdirSync(candidate, { mode: 0o700 });
  writeFileSync(join(candidate, owner), JSON.stringify({ pid: process.pid, hostname: hostname(), createdAt: Date.now(), processIdentity: processIdentity(process.pid), timeNamespace: timeNamespace(), pidNamespace: process.platform === "linux" ? pidNamespace() : undefined }), { mode: 0o600 });
  writeFileSync(join(candidate, `${owner}.payload`), "", { mode: 0o600 });
  const deadline = Date.now() + 10_000;
  let acquired = false;
  try {
    for (;;) {
      try {
        if (existsSync(lock)) {
          recoverConfigLock(lock);
        } else {
          // Publish the owner together with its directory. Another contender
          // cannot replace this populated directory during acquisition.
          renameSync(candidate, lock);
          acquired = true;
          break;
        }
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
      if (Date.now() >= deadline) throw new ConfigError("Config is locked by another setup process; retry after it finishes.");
      await setTimeout(20);
    }
    const updated = update(loadConfig());
    if (!ownsConfigLock(lock, owner)) throw new ConfigError("Config lock ownership was lost; retry setup.");
    // Recovery and publication consume the same pre-existing payload pathname.
    // Keep the JSON owner record intact for crash recovery and older contenders.
    const source = join(lock, `${owner}.payload`);
    try {
      // Opening without O_CREAT cannot resurrect a revoked payload.
      const fd = openSync(source, "r+");
      try {
        writeFileSync(fd, YAML.stringify(updated));
      } finally { closeSync(fd); }
      renameSync(source, configPath());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ConfigError("Config lock ownership was lost; retry setup.");
      throw error;
    }
  } finally {
    const directory = acquired ? lock : candidate;
    if (ownsConfigLock(directory, owner)) {
      removePayload(join(directory, `${owner}.payload`));
      unlinkSync(join(directory, owner));
      rmdirSync(directory);
    }
  }
}

function ownsConfigLock(lock: string, owner: string): boolean {
  try {
    const entries = readdirSync(lock);
    return entries.includes(owner) && entries.every(entry => entry === owner || entry === `${owner}.payload`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function removePayload(path: string): void {
  try { unlinkSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function recoverConfigLock(lock: string): void {
  const entries = readdirSync(lock);
  // Recover confirmed dead or replaced owners immediately; age is only a fallback
  // for missing or invalid ownership records.
  if (entries.length === 0) {
    rmdirSync(lock);
    return;
  }
  const ownerName = entries.find(entry => /^owner-.*\.json$/.test(entry));
  if (!ownerName || !entries.every(entry => entry === ownerName || entry === `${ownerName}.payload`)) return;
  const owner = join(lock, ownerName);
  let stale = false;
  try {
    const record = JSON.parse(readFileSync(owner, "utf8")) as { pid?: unknown; hostname?: unknown; createdAt?: unknown; processIdentity?: unknown; timeNamespace?: unknown; pidNamespace?: unknown };
    // Allow small clock adjustments, but do not trust corrupt future dates.
    const createdAt = typeof record.createdAt === "number" && Number.isFinite(record.createdAt)
      && record.createdAt <= Date.now() + 5_000
      ? record.createdAt : statSync(owner).mtimeMs;
    if (typeof record.pid !== "number" || !Number.isSafeInteger(record.pid) || record.pid < 1) {
      stale = Date.now() - createdAt > 30_000;
    } else {
      const currentNamespace = typeof record.pidNamespace === "string" ? pidNamespace() : null;
      const sameHost = typeof record.hostname === "string" && record.hostname.length > 0 && record.hostname === hostname();
      const sameNamespace = sameHost && typeof record.pidNamespace === "string"
        && record.pidNamespace === currentNamespace;
      // A foreign (or unknown) namespace makes both kill(pid, 0) and start
      // ticks refer to a different process. Neither can prove this owner died.
      if ((process.platform === "linux" || record.pidNamespace !== undefined || (record.hostname !== undefined && !sameHost)) && !sameNamespace) {
        const previousBoot = sameHost && typeof record.pidNamespace === "string"
          && PID_NAMESPACE_PATTERN.test(record.pidNamespace) && currentNamespace !== null
          && record.pidNamespace.split(":")[1] !== currentNamespace.split(":")[1];
        // Unverifiable records have a bounded lease rather than blocking setup forever.
        stale = previousBoot || Date.now() - createdAt > MAX_UNVERIFIABLE_OWNER_AGE_MS;
      } else try {
        process.kill(record.pid, 0);
        if (sameNamespace && record.timeNamespace !== undefined && record.timeNamespace === timeNamespace() && typeof record.processIdentity === "string" && PROCESS_IDENTITY_PATTERN.test(record.processIdentity)) {
          const currentIdentity = processIdentity(record.pid);
          stale = currentIdentity !== undefined ? currentIdentity !== record.processIdentity
            : Date.now() - createdAt > MAX_UNVERIFIABLE_OWNER_AGE_MS;
        } else if (sameNamespace) stale = Date.now() - createdAt > MAX_UNVERIFIABLE_OWNER_AGE_MS;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") stale = true;
        else if ((error as NodeJS.ErrnoException).code === "EPERM") {
          if (sameNamespace) stale = Date.now() - createdAt > MAX_UNVERIFIABLE_OWNER_AGE_MS;
        } else throw error;
      }
    }
  } catch (error) {
    if (error instanceof SyntaxError) stale = Date.now() - statSync(owner).mtimeMs > 30_000;
    else throw error;
  }
  if (stale) {
    // Only the contender that removes this unique owner record may remove
    // its directory. Losing contenders retry without touching a new owner.
    removePayload(join(lock, `${ownerName}.payload`));
    unlinkSync(owner);
    rmdirSync(lock);
  }
}

export function upsertProvider(config: AppConfig, id: string, patch: ProviderConfig): AppConfig {
  return {
    ...config,
    providers: {
      ...config.providers,
      [id]: { ...(config.providers[id] ?? {}), ...patch },
    },
  };
}
