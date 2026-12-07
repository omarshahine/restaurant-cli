import { expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

it.each([true, false])("doctor reports malformed config (json=%s)", json => {
  const root = mkdtempSync(join(tmpdir(), "restaurant-doctor-"));
  mkdirSync(join(root, "restaurant-cli"));
  writeFileSync(join(root, "restaurant-cli/config.yaml"), "defaults: []\n");
  const result = spawnSync(process.execPath, ["--import", "tsx", "bin/restaurant.ts", "doctor", "--fail-on", "error", ...(json ? ["--json"] : [])], { env: { ...process.env, XDG_CONFIG_HOME: root }, encoding: "utf8" });
  expect(result.status).toBe(5);
  if (json) expect(JSON.parse(result.stdout)).toMatchObject({ health: "error", config: { ok: false, error: expect.stringContaining("defaults") } });
  else expect(result.stdout).toContain("Invalid config section: defaults");
});
