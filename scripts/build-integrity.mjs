import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? files(`${dir}/${entry.name}`) : [`${dir}/${entry.name}`]);
}
function digest(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
const inputs = [...files("src"), ...files("bin")].filter(file => file.endsWith(".ts"));
const outputs = inputs.flatMap(file => [".js", ".js.map", ".d.ts"].map(ext => `dist/${file.slice(0, -3)}${ext}`));
const manifestPath = "dist/build-integrity.json";
if (process.argv.includes("--write")) {
  writeFileSync(manifestPath, JSON.stringify(Object.fromEntries([...new Set([...inputs, ...outputs, ...files("dist").filter(file => file !== manifestPath)])].map(file => [file, digest(file)]))));
} else {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  for (const file of new Set([...inputs, ...outputs, ...files("dist").filter(file => file !== manifestPath), ...Object.keys(manifest)])) {
    if (manifest[file] !== digest(file)) throw new Error(`Build output is stale or incomplete: ${file}. Install development dependencies and rebuild.`);
  }
}
