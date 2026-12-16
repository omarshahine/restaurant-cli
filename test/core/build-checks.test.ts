import { expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

it.each([{}, { version: null }, { version: "" }, { version: 12 }, { version: "one\ntwo" }])("rejects invalid manifest version %j", manifest => {
  const root = mkdtempSync(join(tmpdir(), "restaurant-version-"));
  mkdirSync(join(root, "scripts")); mkdirSync(join(root, ".claude-plugin"));
  copyFileSync("scripts/check-versions.sh", join(root, "scripts/check-versions.sh"));
  writeFileSync(join(root, "package.json"), JSON.stringify(manifest));
  writeFileSync(join(root, ".claude-plugin/plugin.json"), JSON.stringify(manifest));
  const result = spawnSync("bash", [join(root, "scripts/check-versions.sh")], { encoding: "utf8" });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("package.json");
});
it("uses frozen dependencies for the release build", () => {
  const workflow = readFileSync(".github/workflows/publish-clawhub.yml", "utf8");
  expect(workflow).toContain("pnpm/action-setup@");
  expect(workflow).toContain("pnpm install --frozen-lockfile");
  expect(workflow).not.toMatch(/^\s+npm install\s*$/m);
});
it("declares and tests the development Node floor separately from runtime support", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  expect(pkg.devEngines.runtime.version).toBe(">=22.18.0");
  expect(readFileSync(".github/workflows/ci.yml", "utf8")).toContain("pnpm lint");
  expect(pkg.engines.node).toBe(">=20");
  expect(pkg.devEngines.runtime.onFail).toBe("warn");
});
it("prepare rebuilds existing output", () => {
  const root = mkdtempSync(join(tmpdir(), "restaurant-prepare-"));
  mkdirSync(join(root, "dist"));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "node_modules/tsup"), { recursive: true });
  writeFileSync(join(root, "node_modules/tsup/index.js"), "");
  copyFileSync("scripts/prepare.mjs", join(root, "scripts/prepare.mjs"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { build: "node -e \"require('fs').writeFileSync('dist/marker','rebuilt')\"" } }));
  // This exercises the actual lifecycle command, with a synthetic build.
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const result = spawnSync("sh", ["-c", pkg.scripts.prepare], { cwd: root, encoding: "utf8" });
  expect(result.status).toBe(0);
  expect(readFileSync(join(root, "dist/marker"), "utf8")).toBe("rebuilt");
});

it("verifies prebuilt files when build dependencies are absent", () => {
  const root = mkdtempSync(join(tmpdir(), "restaurant-integrity-"));
  for (const dir of ["src", "bin", "scripts", "dist/src"]) mkdirSync(join(root, dir), { recursive: true });
  for (const name of ["prepare.mjs", "build-integrity.mjs"]) copyFileSync(`scripts/${name}`, join(root, "scripts", name));
  writeFileSync(join(root, "src/example.ts"), "export const value = 1;");
  for (const ext of [".js", ".js.map", ".d.ts"]) writeFileSync(join(root, `dist/src/example${ext}`), "synthetic output");
  const invoke = (...args: string[]) => spawnSync(process.execPath, args, { cwd: root, encoding: "utf8" });
  expect(invoke("scripts/build-integrity.mjs", "--write").status).toBe(0);
  expect(invoke("scripts/prepare.mjs").status).toBe(0);
  writeFileSync(join(root, "dist/src/extra.js"), "unexpected output");
  expect(invoke("scripts/prepare.mjs").status).not.toBe(0);
  expect(invoke("scripts/build-integrity.mjs", "--write").status).toBe(0);
  expect(invoke("scripts/prepare.mjs").status).toBe(0);
  writeFileSync(join(root, "dist/src/example.js"), "incomplete output");
  expect(invoke("scripts/prepare.mjs").status).not.toBe(0);
});

it("allows production install when only the development runtime is unsupported", () => {
  const root = mkdtempSync(join(tmpdir(), "restaurant-production-install-"));
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  // Force the development mismatch on every test runtime and exercise npm itself.
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "synthetic-install-fixture", version: "1.0.0", engines: pkg.engines,
    devEngines: { runtime: { ...pkg.devEngines.runtime, version: ">=999.0.0" } },
  }));
  const result = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm",
    ["install", "--omit=dev", "--ignore-scripts", "--package-lock=false", "--no-audit", "--no-fund", "--offline"],
    { cwd: root, encoding: "utf8", timeout: 30_000, shell: process.platform === "win32" });
  expect(result.status, result.stderr).toBe(0);
});
