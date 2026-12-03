import { execFile } from "node:child_process";
import { createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// H4 verifier probe (decision B): both startup secrets arrive ONLY through the instance .env file. Importing the real
// server entry must capture both, keep both out of process.env and of every child, use the .env values, and never
// create a replacement key file. All values are fakes generated per test; the recorder reports presence only.

const execFileAsync = promisify(execFile);
const MASTER_KEY_NAME = "PAPERCLIP_SECRETS_MASTER_KEY";
const SIGNING_SECRET_NAME = "PAPERCLIP_DECISION_SIGNING_SECRET";
const SECRET_NAMES = [MASTER_KEY_NAME, SIGNING_SECRET_NAME] as const;
const MANAGED_ENV_NAMES = [
  ...SECRET_NAMES, "PATH", "PAPERCLIP_HOME", "PAPERCLIP_INSTANCE_ID", "PAPERCLIP_CONFIG",
  "PAPERCLIP_MANAGED_CONFIG", "PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "PAPERCLIP_SECRETS_MASTER_KEY_FILE",
] as const;
const STATE_KEY = Symbol.for("paperclip.startupSecretEnv");

function keyFilesUnder(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = lstatSync(full);
    if (stat.isDirectory()) found.push(...keyFilesUnder(full));
    else if (entry.endsWith(".key")) found.push(path.relative(dir, full));
  }
  return found;
}

describe("startup secrets supplied only by the instance .env (H4 verifier probe)", () => {
  const savedEnv = new Map<string, string | undefined>();
  let root = "";
  let recorderLog = "";
  let instanceDir = "";

  beforeEach(() => {
    for (const name of MANAGED_ENV_NAMES) savedEnv.set(name, process.env[name]);
    delete (globalThis as Record<symbol, unknown>)[STATE_KEY];
    root = mkdtempSync(path.join(tmpdir(), "verify-h4-instance-env-"));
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
    for (const name of ["PAPERCLIP_MANAGED_CONFIG", "PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "PAPERCLIP_SECRETS_MASTER_KEY_FILE", ...SECRET_NAMES]) {
      delete process.env[name];
    }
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

  it("captures both from the .env, keeps them from every child, uses them, and creates no key file", async () => {
    const fileMasterKey = randomBytes(32);
    const fileSigningSecret = randomBytes(24).toString("hex");
    writeFileSync(
      path.join(instanceDir, ".env"),
      `${MASTER_KEY_NAME}=${fileMasterKey.toString("base64")}\n${SIGNING_SECRET_NAME}=${fileSigningSecret}\n`,
      { mode: 0o600 },
    );

    await import("../index.js");

    expect(SECRET_NAMES.map((name) => name in process.env)).toEqual([false, false]);
    const { stdout } = await execFileAsync(process.execPath, ["-e",
      `process.stdout.write(JSON.stringify(${JSON.stringify(SECRET_NAMES)}.map((name) => name in process.env)))`]);
    expect(JSON.parse(stdout)).toEqual([false, false]);
    const calls = existsSync(recorderLog) ? readFileSync(recorderLog, "utf8").trim().split("\n").filter(Boolean) : [];
    expect(calls.filter((line) => line.startsWith("describe ")).length).toBeGreaterThan(0);
    expect(calls.filter((line) => !line.endsWith(" 00"))).toEqual([]);

    const captured = (globalThis as Record<symbol, Record<string, string> | undefined>)[STATE_KEY];
    expect(captured?.[MASTER_KEY_NAME] === fileMasterKey.toString("base64")).toBe(true);
    expect(captured?.[SIGNING_SECRET_NAME] === fileSigningSecret).toBe(true);

    const { signDecisionSpec } = await import("../services/decision-signing.js");
    const expected = createHmac("sha256", fileSigningSecret).update('decision-spec-v1:{"decision":"approve"}').digest("hex");
    expect(signDecisionSpec({ decision: "approve" })).toBe(`decision-spec-v1.${expected}`);

    const { localEncryptedProvider } = await import("../secrets/local-encrypted-provider.js");
    const prepared = await localEncryptedProvider.createSecret({ value: "fake-plaintext" });
    const material = prepared.material as unknown as { iv: string; tag: string; ciphertext: string };
    const decipher = createDecipheriv("aes-256-gcm", fileMasterKey, Buffer.from(material.iv, "base64"));
    decipher.setAuthTag(Buffer.from(material.tag, "base64"));
    expect(Buffer.concat([decipher.update(Buffer.from(material.ciphertext, "base64")), decipher.final()]).toString("utf8"))
      .toBe("fake-plaintext");
    expect((await localEncryptedProvider.healthCheck()).details).toEqual({ keySource: "env" });

    expect(keyFilesUnder(root)).toEqual([]);
    expect(SECRET_NAMES.map((name) => name in process.env)).toEqual([false, false]);
  }, 180_000);
});
