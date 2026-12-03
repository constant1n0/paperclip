import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// H4 verifier probe. Once the server entry captures PAPERCLIP_SECRETS_MASTER_KEY and PAPERCLIP_DECISION_SIGNING_SECRET,
// a reader that takes either name straight from an environment object sees nothing and falls back to the key file
// (or refuses to start). Every reader must use readStartupSecretEnv / readStartupSecretEnvFrom, or receive an
// environment built with withStartupSecretEnv(...). This probe lists every direct property read of the two names in
// the server and workspace package sources, so a reader added by an upstream update fails here until it is reviewed.

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const repoRoot = path.resolve(serverDir, "..");

const DIRECT_ACCESS = /\.\s*PAPERCLIP_(?:SECRETS_MASTER_KEY|DECISION_SIGNING_SECRET)(?![A-Z0-9_])|\[\s*["'`]PAPERCLIP_(?:SECRETS_MASTER_KEY|DECISION_SIGNING_SECRET)["'`]\s*\]/g;

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === "__tests__" || entry.startsWith(".")) continue;
    const full = path.join(dir, entry);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) files.push(...sourceFiles(full));
    else if (/\.(?:ts|tsx|mts|js|mjs)$/.test(entry) && !/\.(?:test|spec|fixture)\.[cm]?[jt]sx?$/.test(entry) && !entry.endsWith(".d.ts")) {
      files.push(full);
    }
  }
  return files;
}

function directAccesses(): Record<string, number> {
  const roots = [path.join(serverDir, "src"), path.join(repoRoot, "packages")];
  const result: Record<string, number> = {};
  for (const file of roots.flatMap(sourceFiles)) {
    const count = [...readFileSync(file, "utf8").matchAll(DIRECT_ACCESS)].length;
    if (count > 0) result[path.relative(repoRoot, file)] = count;
  }
  return result;
}

describe("startup secret readers (H4 verifier probe)", () => {
  it("only the reviewed whole-environment validators and the maintenance prestage touch the names directly", () => {
    expect(directAccesses()).toEqual({
      // Validators that take an environment object; the server passes withStartupSecretEnv(...) (next test).
      "server/src/managed-cloud-prerequisites.ts": 1,
      "server/src/services/ephemeral-server-contract.ts": 3,
      // Writes the key back for the maintenance entries, then recaptures when the server captured (H4 decision A).
      "server/src/maintenance/native-harness-prestage-runtime.ts": 1,
    });
  });

  it("every server call of those validators passes an environment built with withStartupSecretEnv", () => {
    const callers = sourceFiles(path.join(serverDir, "src"))
      .filter((file) => !file.includes(`${path.sep}maintenance${path.sep}`))
      .filter((file) => !/(?:managed-cloud-prerequisites|ephemeral-server-contract)\.ts$/.test(file));
    const calls: Array<{ file: string; wrapped: boolean }> = [];
    for (const file of callers) {
      const code = readFileSync(file, "utf8");
      for (const match of code.matchAll(/\b(?:assertEphemeralServerConfig|validateManagedCloudPrerequisites|validateManagedCloudBootstrapPrerequisites)\(/g)) {
        if (/import\s*\{[^}]*$/.test(code.slice(Math.max(0, match.index - 200), match.index))) continue;
        const statement = code.slice(match.index, code.indexOf(";", match.index));
        calls.push({ file: path.relative(repoRoot, file), wrapped: statement.includes("withStartupSecretEnv(") });
      }
    }
    expect(calls.length).toBeGreaterThanOrEqual(5);
    expect(calls.filter((call) => !call.wrapped)).toEqual([]);
  });

  it("the server entry imports the guard before any other module", () => {
    const index = readFileSync(path.join(serverDir, "src", "index.ts"), "utf8");
    const firstImport = index.match(/^import\s[^;]*;/m)?.[0];
    expect(firstImport).toBe('import "./secrets/startup-secret-env-guard.js";');
    const guard = readFileSync(path.join(serverDir, "src", "secrets", "startup-secret-env-guard.ts"), "utf8");
    expect([...guard.matchAll(/^import\s[^;]*;/gm)].map((match) => match[0])).toEqual([
      'import { captureStartupSecretEnv } from "./startup-secret-env.js";',
    ]);
    const leaf = readFileSync(path.join(serverDir, "src", "secrets", "startup-secret-env.ts"), "utf8");
    expect(leaf).not.toMatch(/^import\s/m);
  });
});
