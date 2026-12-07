import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "../core/errors.js";
import { atomicWrite } from "../core/atomic-file.js";
import type { ScheduledJob } from "./index.js";

/**
 * Compute per-call so env overrides (especially XDG_STATE_HOME used in tests)
 * are honored. Don't capture the path at module load time.
 */
export function jobsFilePath(): string {
  const stateDir = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  return join(stateDir, "restaurant-cli", "jobs.json");
}

interface PersistedJob extends Omit<ScheduledJob, "runAt"> {
  runAt: string; // ISO
}

export function loadJobs(): ScheduledJob[] {
  const f = jobsFilePath();
  let raw: string;
  try {
    raw = readFileSync(f, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new ConfigError(`Cannot read jobs file: ${(error as Error).message}`);
  }
  try {
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr) || !arr.every(j => j && typeof j === "object" &&
      typeof j.id === "string" && typeof j.command === "string" && typeof j.providerId === "string" &&
      typeof j.runAt === "string" && Number.isFinite(new Date(j.runAt).getTime()) &&
      (j.metadata === undefined || (j.metadata !== null && typeof j.metadata === "object" && !Array.isArray(j.metadata))))) {
      throw new Error("Invalid scheduled job records");
    }
    return arr.map((j) => ({ ...j, runAt: new Date(j.runAt) }));
  } catch (error) {
    throw new ConfigError(`Invalid jobs file: ${(error as Error).message}`);
  }
}

export function saveJobs(jobs: ScheduledJob[]): void {
  const f = jobsFilePath();
  const persisted: PersistedJob[] = jobs.map((j) => ({ ...j, runAt: j.runAt.toISOString() }));
  atomicWrite(f, JSON.stringify(persisted, null, 2));
}
