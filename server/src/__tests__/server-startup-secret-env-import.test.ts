import { execFile } from "node:child_process";
import { createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Imports the real server entry (no mocks): module evaluation runs config.ts (instance .env) and version.ts
// (`git describe`). A recorder `git` first in PATH logs, for every invocation, its subcommand and whether each
// secret name was present. All values are fakes generated per test; the recorder and the child report presence only.

const execFileAsync = promisify(execFile);
const MASTER_KEY_NAME = "PAPERCLIP_SECRETS_MASTER_KEY";
const SIGNING_SECRET_NAME = "PAPERCLIP_DECISION_SIGNING_SECRET";
const SECRET_NAMES = [MASTER_KEY_NAME, SIGNING_SECRET_NAME] as const;
const MANAGED_ENV_NAMES = [
  ...SECRET_NAMES,
  "PATH",
  "PAPERCLIP_HOME",
  "PAPERCLIP_INSTANCE_ID",
  "PAPERCLIP_CONFIG",
  "PAPERCLIP_MANAGED_CONFIG",
  "PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN",
  "DATABASE_URL",
  // Written by the worktree startup path in config.ts.
  "PAPERCLIP_IN_WORKTREE",
  "PAPERCLIP_AGENT_JWT_SECRET",
  "PAPERCLIP_TOOL_ACTION_SIGNING_SECRET",
  "BETTER_AUTH_SECRET",
  "PAPERCLIP_CONTEXT",
  "PAPERCLIP_WORKTREE_NAME",
  "PAPERCLIP_DB_BACKUP_ENABLED",
  "PORT",
] as const;
const PRESENCE_PROGRAM = `process.stdout.write(JSON.stringify(${JSON.stringify(SECRET_NAMES)}.map((name) => name in process.env)));`;
const STATE_KEY = Symbol.for("paperclip.startupSecretEnv");

interface RecordedGitCall {
  subcommand: string;
  sawSecretName: boolean;
}

function readRecorder(log: string): RecordedGitCall[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => {
    const [subcommand, flags] = line.split(" ");
    return { subcommand, sawSecretName: flags.includes("1") };
  });
}

async function childSeesSecretNames(): Promise<boolean[]> {
  const { stdout } = await execFileAsync(process.execPath, ["-e", PRESENCE_PROGRAM]);
  return JSON.parse(stdout);
}

describe("server entry import", () => {
  const savedEnv = new Map<string, string | undefined>();
  let root = "";
  let recorderLog = "";
  let instanceDir = "";

  beforeEach(() => {
    for (const name of MANAGED_ENV_NAMES) savedEnv.set(name, process.env[name]);
    delete (globalThis as Record<symbol, unknown>)[STATE_KEY];
    root = mkdtempSync(path.join(tmpdir(), "paperclip-startup-secret-import-"));
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    recorderLog = path.join(root, "git-calls.log");
    writeFileSync(path.join(bin, "git"), [
      "#!/bin/sh",
      "f=",
      `for v in ${SECRET_NAMES.join(" ")}; do eval "[ -n \\"\\\${$v+x}\\" ]" && f="\${f}1" || f="\${f}0"; done`,
      `echo "$1 $f" >> ${JSON.stringify(recorderLog)}`,
      "exit 128",
      "",
    ].join("\n"));
    chmodSync(path.join(bin, "git"), 0o755);
    instanceDir = path.join(root, "instances", "default");
    mkdirSync(instanceDir, { recursive: true });
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
    process.env.PAPERCLIP_HOME = root;
    process.env.PAPERCLIP_INSTANCE_ID = "default";
    process.env.PAPERCLIP_CONFIG = path.join(instanceDir, "config.json");
    delete process.env.PAPERCLIP_MANAGED_CONFIG;
    delete process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;
    delete process.env[MASTER_KEY_NAME];
    delete process.env[SIGNING_SECRET_NAME];
    vi.resetModules();
  });

  afterEach(() => {
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    delete (globalThis as Record<symbol, unknown>)[STATE_KEY];
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps both names away from every child spawned while the server modules load, git describe included", async () => {
    process.env[MASTER_KEY_NAME] = randomBytes(32).toString("base64");
    process.env[SIGNING_SECRET_NAME] = randomBytes(24).toString("hex");

    await import("../index.js");

    const calls = readRecorder(recorderLog);
    expect(calls.filter((call) => call.subcommand === "describe").length).toBeGreaterThan(0);
    expect(calls.filter((call) => call.sawSecretName)).toEqual([]);
    expect(SECRET_NAMES.map((name) => name in process.env)).toEqual([false, false]);
    expect(await childSeesSecretNames()).toEqual([false, false]);
  }, 180_000);

  it("captures values from the instance .env without letting a child see them, and the process env still wins", async () => {
    const envMasterKey = randomBytes(32);
    const fileMasterKey = randomBytes(32);
    const fileSigningSecret = randomBytes(24).toString("hex");
    process.env[MASTER_KEY_NAME] = envMasterKey.toString("base64");
    writeFileSync(
      path.join(instanceDir, ".env"),
      `${MASTER_KEY_NAME}=${fileMasterKey.toString("base64")}\n${SIGNING_SECRET_NAME}=${fileSigningSecret}\n`,
      { mode: 0o600 },
    );

    await import("../index.js");

    expect(SECRET_NAMES.map((name) => name in process.env)).toEqual([false, false]);
    expect(await childSeesSecretNames()).toEqual([false, false]);
    expect(readRecorder(recorderLog).filter((call) => call.sawSecretName)).toEqual([]);

    const { signDecisionSpec } = await import("../services/decision-signing.js");
    const expectedSignature = createHmac("sha256", fileSigningSecret).update('decision-spec-v1:{"decision":"approve"}').digest("hex");
    expect(signDecisionSpec({ decision: "approve" })).toBe(`decision-spec-v1.${expectedSignature}`);

    const { localEncryptedProvider } = await import("../secrets/local-encrypted-provider.js");
    const prepared = await localEncryptedProvider.createSecret({ value: "fake-plaintext" });
    const material = prepared.material as unknown as { iv: string; tag: string; ciphertext: string };
    const decipher = createDecipheriv("aes-256-gcm", envMasterKey, Buffer.from(material.iv, "base64"));
    decipher.setAuthTag(Buffer.from(material.tag, "base64"));
    const plaintext = Buffer.concat([decipher.update(Buffer.from(material.ciphertext, "base64")), decipher.final()]).toString("utf8");
    expect(plaintext).toBe("fake-plaintext");
    expect((await localEncryptedProvider.healthCheck()).details).toEqual({ keySource: "env" });
  }, 180_000);

  it("leaves both names in place for a non-server entry that only loads config.ts, such as the CLI or a maintenance entry", async () => {
    const fileSigningSecret = randomBytes(24).toString("hex");
    process.env[MASTER_KEY_NAME] = randomBytes(32).toString("base64");
    writeFileSync(path.join(instanceDir, ".env"), `${SIGNING_SECRET_NAME}=${fileSigningSecret}\n`, { mode: 0o600 });

    const { loadConfig } = await import("../config.js");
    loadConfig();

    expect(SECRET_NAMES.map((name) => name in process.env)).toEqual([true, true]);
    expect(process.env[SIGNING_SECRET_NAME] === fileSigningSecret).toBe(true);
    expect(await childSeesSecretNames()).toEqual([true, true]);
    const { isStartupSecretEnvCaptured } = await import("../secrets/startup-secret-env.js");
    expect(isStartupSecretEnvCaptured()).toBe(false);
  }, 180_000);

  it("keeps both names out of process.env on the worktree startup path, which runs after the .env capture", async () => {
    // A `<root>/.paperclip/` instance marked seed-empty: config.ts loads its .env, captures, then applies the
    // worktree's saved keys and repairs the worktree env. Those steps write other names; none may bring these back.
    const worktreeDir = path.join(root, "worktree", ".paperclip");
    mkdirSync(worktreeDir, { recursive: true });
    writeFileSync(path.join(worktreeDir, "seed-empty"), "");
    const toolActionSecret = randomBytes(24).toString("hex");
    const signingSecret = randomBytes(24).toString("hex");
    writeFileSync(path.join(worktreeDir, ".env"), [
      "PAPERCLIP_IN_WORKTREE=true",
      `PAPERCLIP_AGENT_JWT_SECRET=${randomBytes(24).toString("hex")}`,
      `PAPERCLIP_TOOL_ACTION_SIGNING_SECRET=${toolActionSecret}`,
      `${MASTER_KEY_NAME}=${randomBytes(32).toString("base64")}`,
      `${SIGNING_SECRET_NAME}=${signingSecret}`,
      "",
    ].join("\n"), { mode: 0o600 });
    process.env.PAPERCLIP_CONFIG = path.join(worktreeDir, "config.json");
    process.env.PAPERCLIP_IN_WORKTREE = "true";
    delete process.env.PAPERCLIP_TOOL_ACTION_SIGNING_SECRET;

    await import("../index.js");

    expect(process.env.PAPERCLIP_TOOL_ACTION_SIGNING_SECRET === toolActionSecret).toBe(true);
    expect(SECRET_NAMES.map((name) => name in process.env)).toEqual([false, false]);
    expect(await childSeesSecretNames()).toEqual([false, false]);
    const { signDecisionSpec } = await import("../services/decision-signing.js");
    const expectedSignature = createHmac("sha256", signingSecret).update('decision-spec-v1:{"decision":"approve"}').digest("hex");
    expect(signDecisionSpec({ decision: "approve" })).toBe(`decision-spec-v1.${expectedSignature}`);
  }, 180_000);

  it("validates the managed cloud bootstrap with the captured master key", async () => {
    process.env.PAPERCLIP_MANAGED_CONFIG = JSON.stringify({
      v: 1, mode: "cloud", catalogVersion: "2026.720.0", features: {}, plugins: { autoInstall: [] },
    });
    process.env.DATABASE_URL = "postgres://fixture:fixture@db.test/database";
    process.env[MASTER_KEY_NAME] = randomBytes(32).toString("hex");

    await import("../secrets/startup-secret-env-guard.js");
    const { loadCloudBootstrapConfig } = await import("../config.js");

    expect(MASTER_KEY_NAME in process.env).toBe(false);
    expect(loadCloudBootstrapConfig()).toMatchObject({ databaseMode: "postgres", databaseUrl: "postgres://fixture:fixture@db.test/database" });
  }, 180_000);
});
