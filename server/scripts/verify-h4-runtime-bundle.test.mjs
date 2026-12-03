import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { bundleRuntime } from "./bundle-runtime.mjs";

// H4 verifier probe. Bundles the real server sources with bundleRuntime, as the image build does from dist/, and checks
// that the startup secret guard runs before every server chunk. All secret values are fakes; nothing prints a value.

const execFileAsync = promisify(execFile);
const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.join(serverDir, "src");
const GUARD = path.join(src, "secrets", "startup-secret-env-guard.ts");
const LEAF = path.join(src, "secrets", "startup-secret-env.ts");
const VERSION = path.join(src, "version.ts");
const SECRET_NAMES = ["PAPERCLIP_SECRETS_MASTER_KEY", "PAPERCLIP_DECISION_SIGNING_SECRET"];
const MAINTENANCE = ["agent-files.mjs", "ephemeral-migration.mjs", "native-harness-prestage.mjs", "online-workspace-migration.mjs"];

let root = "";
let outdir = "";

function chunkImports(file) {
  const code = readFileSync(file, "utf8");
  const staticImports = [...code.matchAll(/^(?:import|export)\s[^;]*?from\s*"(\.\/[^"]+)";|^import\s*"(\.\/[^"]+)";/gm)]
    .map((match) => path.join(path.dirname(file), match[1] ?? match[2]));
  const dynamicImports = [...code.matchAll(/import\("(\.\/[^"]+)"\)/g)].map((match) => path.join(path.dirname(file), match[1]));
  return { staticImports, dynamicImports };
}

function closure(start, { dynamic = false } = {}) {
  const seen = new Set();
  const stack = [start];
  while (stack.length > 0) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const { staticImports, dynamicImports } = chunkImports(file);
    stack.push(...staticImports, ...(dynamic ? dynamicImports : []));
  }
  return seen;
}

function chunkSources(file) {
  const map = `${file}.map`;
  if (!existsSync(map)) return [];
  return JSON.parse(readFileSync(map, "utf8")).sources.map((source) => path.resolve(path.dirname(map), source));
}

describe("server runtime bundle runs the startup secret guard first (H4 verifier probe)", () => {
  beforeAll(async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "verify-h4-runtime-bundle-")));
    // Bare third-party imports in the output resolve through the server's node_modules, as in server/dist-runtime.
    symlinkSync(path.join(serverDir, "node_modules"), path.join(root, "node_modules"));
    outdir = path.join(root, "dist-runtime");
    await bundleRuntime({
      entry: path.join(src, "index.ts"),
      outdir,
      preload: GUARD,
      maintenanceEntry: path.join(src, "maintenance", "agent-files.ts"),
      ephemeralMigrationEntry: path.join(src, "maintenance", "ephemeral-migration.ts"),
      nativeHarnessPrestageEntry: path.join(src, "maintenance", "native-harness-prestage.ts"),
      onlineWorkspaceMigrationEntry: path.join(src, "maintenance", "online-workspace-migration.ts"),
    });
  }, 300_000);

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("the production bundle script passes the compiled guard as the preload", () => {
    const script = readFileSync(path.join(serverDir, "scripts", "bundle-runtime.mjs"), "utf8");
    const main = script.slice(script.indexOf("async function main()"));
    expect(main).toMatch(/preload:\s*join\(serverDir,\s*"dist",\s*"secrets",\s*"startup-secret-env-guard\.js"\)/);
  });

  it("index.mjs imports nothing statically, and its first dynamic import loads only the guard and its leaf", () => {
    const index = path.join(outdir, "index.mjs");
    const { staticImports, dynamicImports } = chunkImports(index);
    expect(staticImports).toEqual([]);
    expect(dynamicImports.map((file) => path.basename(file))).toHaveLength(2);
    expect(path.basename(dynamicImports[1])).toBe("server.mjs");
    const preloadSources = [...closure(dynamicImports[0])].flatMap(chunkSources);
    expect(preloadSources).toContain(GUARD);
    expect(preloadSources.filter((source) => source !== GUARD && source !== LEAF)).toEqual([]);
  });

  it("the server entry reaches the guard and no maintenance entry does", () => {
    const reachesGuard = (entry) => [...closure(path.join(outdir, entry), { dynamic: true })].flatMap(chunkSources).includes(GUARD);
    expect(reachesGuard("server.mjs")).toBe(true);
    for (const entry of MAINTENANCE) expect({ entry, reachesGuard: reachesGuard(entry) }).toEqual({ entry, reachesGuard: false });
  });

  it("git describe, spawned while the server chunks load, sees neither name after the preload and both without it", async () => {
    const index = path.join(outdir, "index.mjs");
    const preload = chunkImports(index).dynamicImports[0];
    const versionChunk = readdirSync(outdir).map((name) => path.join(outdir, name))
      .find((file) => file.endsWith(".mjs") && chunkSources(file).includes(VERSION));
    expect(versionChunk).toBeTruthy();

    const bin = path.join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const log = path.join(root, "git-calls.log");
    writeFileSync(path.join(bin, "git"), [
      "#!/bin/sh",
      "f=",
      `for v in ${SECRET_NAMES.join(" ")}; do eval "[ -n \\"\\\${$v+x}\\" ]" && f="\${f}1" || f="\${f}0"; done`,
      `echo "$1 $f" >> ${JSON.stringify(log)}`,
      "exit 128",
      "",
    ].join("\n"));
    chmodSync(path.join(bin, "git"), 0o755);
    const driver = path.join(root, "driver.mjs");
    writeFileSync(driver, [
      "const [preload, target] = process.argv.slice(2);",
      "if (preload !== \"none\") await import(preload);",
      "await import(target);",
      "process.exit(0);",
      "",
    ].join("\n"));

    const run = async (preloadArg) => {
      rmSync(log, { force: true });
      const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, PAPERCLIP_HOME: path.join(root, "home") };
      for (const name of SECRET_NAMES) env[name] = `fake-${name.toLowerCase()}-value-for-the-probe-only`;
      // The bundle loads the runner through its source shim, so the probe runs it under tsx (from server/node_modules).
      await execFileAsync(process.execPath, ["--import", "tsx", driver, preloadArg, versionChunk], { cwd: serverDir, env, timeout: 240_000 });
      return readFileSync(log, "utf8").trim().split("\n").filter((line) => line.startsWith("describe "));
    };

    const withPreload = await run(preload);
    expect(withPreload.length).toBeGreaterThan(0);
    expect(withPreload.filter((line) => line !== "describe 00")).toEqual([]);

    const withoutPreload = await run("none");
    expect(withoutPreload.length).toBeGreaterThan(0);
    expect(withoutPreload.every((line) => line === "describe 11")).toBe(true);
  }, 300_000);
});
