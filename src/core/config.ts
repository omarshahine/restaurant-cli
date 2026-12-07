import { existsSync, mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { atomicWrite } from "./atomic-file.js";
import { homedir } from "node:os";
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

/** Serialize setup's entire read/merge/write transaction across CLI processes. */
export async function updateConfig(update: (config: AppConfig) => AppConfig): Promise<void> {
  const lock = `${configPath()}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  const deadline = Date.now() + 10_000;
  for (;;) {
    try { mkdirSync(lock, { mode: 0o700 }); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() >= deadline) throw new ConfigError("Config is locked by another setup process; retry after it finishes.");
      await setTimeout(20);
    }
  }
  try { saveConfig(update(loadConfig())); } finally { rmdirSync(lock); }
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
