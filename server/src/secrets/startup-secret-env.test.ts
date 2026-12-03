import { execFile } from "node:child_process";
import { createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signDecisionSpec, verifyDecisionSpec } from "../services/decision-signing.js";
import { deriveLocalEncryptedInstanceSecret, localEncryptedProvider } from "./local-encrypted-provider.js";
import {
  captureStartupSecretEnv,
  isStartupSecretEnvCaptured,
  presentStartupSecretEnvNames,
  readStartupSecretEnv,
  readStartupSecretEnvFrom,
  recaptureStartupSecretEnv,
  withStartupSecretEnv,
  type StartupSecretEnv,
} from "./startup-secret-env.js";

// Every value in this file is a fake generated per test. Assertions only
// compare derived results (plaintext round-trips, signatures, presence flags),
// so a failing run never prints a key.

const execFileAsync = promisify(execFile);
const MASTER_KEY_NAME = "PAPERCLIP_SECRETS_MASTER_KEY";
const SIGNING_SECRET_NAME = "PAPERCLIP_DECISION_SIGNING_SECRET";
const SECRET_NAMES = [MASTER_KEY_NAME, SIGNING_SECRET_NAME] as const;
// The capture lives in one process-wide slot so every copy of the module (a bundle chunk, the runtime
// entry's guard, a test's fresh import) reads the same values. Tests reset it by deleting the slot.
const STATE_KEY = Symbol.for("paperclip.startupSecretEnv");
const MANAGED_ENV_NAMES = [
  ...SECRET_NAMES,
  "PAPERCLIP_SECRETS_MASTER_KEY_FILE",
  "PAPERCLIP_HOME",
  "PAPERCLIP_INSTANCE_ID",
] as const;
// The child reports presence only, never a value.
const PRESENCE_PROGRAM = `process.stdout.write(JSON.stringify(${JSON.stringify(SECRET_NAMES)}.map((name) => name in process.env)));`;

interface LocalEncryptedMaterial {
  iv: string;
  tag: string;
  ciphertext: string;
}

function decryptWithKey(key: Buffer, material: LocalEncryptedMaterial): string {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(material.iv, "base64"));
  decipher.setAuthTag(Buffer.from(material.tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(material.ciphertext, "base64")), decipher.final()]).toString("utf8");
}

function expectedDecisionSignature(secret: string, canonicalSpec: string): string {
  return `decision-spec-v1.${createHmac("sha256", secret).update(`decision-spec-v1:${canonicalSpec}`).digest("hex")}`;
}

function expectedInstanceSecret(key: Buffer, purpose: string): string {
  return Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), `paperclip:instance-secret:v1\0${purpose}`, 32)).toString("base64url");
}

describe("startup secret env capture", () => {
  const savedEnv = new Map<string, string | undefined>();
  let tempHome = "";
  let masterKeyFile = "";
  let signingKeyFile = "";

  beforeEach(() => {
    for (const name of MANAGED_ENV_NAMES) savedEnv.set(name, process.env[name]);
    delete (globalThis as Record<symbol, unknown>)[STATE_KEY];
    tempHome = mkdtempSync(path.join(tmpdir(), "paperclip-startup-secret-env-"));
    masterKeyFile = path.join(tempHome, "master.key");
    signingKeyFile = path.join(tempHome, "instances", "default", "secrets", "decision-signing.key");
    process.env.PAPERCLIP_HOME = tempHome;
    process.env.PAPERCLIP_INSTANCE_ID = "default";
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = masterKeyFile;
    delete process.env[MASTER_KEY_NAME];
    delete process.env[SIGNING_SECRET_NAME];
  });

  afterEach(() => {
    delete (globalThis as Record<symbol, unknown>)[STATE_KEY];
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(tempHome, { recursive: true, force: true });
  });

  it("moves both names out of process.env, so a child spawned with the default env inherits neither", async () => {
    process.env[MASTER_KEY_NAME] = randomBytes(32).toString("base64");
    process.env[SIGNING_SECRET_NAME] = randomBytes(24).toString("hex");

    captureStartupSecretEnv();

    expect(isStartupSecretEnvCaptured()).toBe(true);
    expect(SECRET_NAMES.map((name) => name in process.env)).toEqual([false, false]);
    const { stdout } = await execFileAsync(process.execPath, ["-e", PRESENCE_PROGRAM]);
    expect(JSON.parse(stdout)).toEqual([false, false]);
  });

  it("shares one capture between separate instances of the module, and the first capture of a name wins", async () => {
    vi.resetModules();
    const first = await import("./startup-secret-env.js");
    vi.resetModules();
    const second = await import("./startup-secret-env.js");
    expect(second).not.toBe(first);
    const signingSecret = randomBytes(24).toString("hex");
    process.env[SIGNING_SECRET_NAME] = signingSecret;

    first.captureStartupSecretEnv();

    expect(SIGNING_SECRET_NAME in process.env).toBe(false);
    expect(second.readStartupSecretEnv(SIGNING_SECRET_NAME) === signingSecret).toBe(true);
    process.env[SIGNING_SECRET_NAME] = randomBytes(24).toString("hex");
    second.recaptureStartupSecretEnv();
    expect(SIGNING_SECRET_NAME in process.env).toBe(false);
    expect(first.readStartupSecretEnv(SIGNING_SECRET_NAME) === signingSecret).toBe(true);
  });

  it("does nothing on recapture until the server guard turned the capture on, so other entries keep their env", () => {
    const masterKey = randomBytes(32).toString("base64");
    process.env[MASTER_KEY_NAME] = masterKey;

    recaptureStartupSecretEnv();

    expect(isStartupSecretEnvCaptured()).toBe(false);
    expect(MASTER_KEY_NAME in process.env).toBe(true);
    expect(readStartupSecretEnv(MASTER_KEY_NAME) === masterKey).toBe(true);
  });

  it("on recapture, moves only the names the caller added, such as those config.ts loads from the instance .env", () => {
    captureStartupSecretEnv();
    process.env[SIGNING_SECRET_NAME] = randomBytes(24).toString("hex");
    const before = presentStartupSecretEnvNames();
    expect(before).toEqual([SIGNING_SECRET_NAME]);
    const loadedMasterKey = randomBytes(32).toString("base64");
    process.env[MASTER_KEY_NAME] = loadedMasterKey;

    recaptureStartupSecretEnv(before);

    expect(SECRET_NAMES.map((name) => name in process.env)).toEqual([false, true]);
    expect(readStartupSecretEnv(MASTER_KEY_NAME) === loadedMasterKey).toBe(true);
  });

  it("keeps a captured value even if the name reappears in process.env later", () => {
    const signingSecret = randomBytes(24).toString("hex");
    const masterKey = randomBytes(32);
    process.env[SIGNING_SECRET_NAME] = signingSecret;
    process.env[MASTER_KEY_NAME] = masterKey.toString("base64");
    captureStartupSecretEnv();

    process.env[SIGNING_SECRET_NAME] = randomBytes(24).toString("hex");
    process.env[MASTER_KEY_NAME] = randomBytes(32).toString("base64");

    expect(readStartupSecretEnv(SIGNING_SECRET_NAME) === signingSecret).toBe(true);
    const spec = { decision: "approve" };
    expect(signDecisionSpec(spec)).toBe(expectedDecisionSignature(signingSecret, '{"decision":"approve"}'));
    expect(deriveLocalEncryptedInstanceSecret("fake-purpose", process.env) === expectedInstanceSecret(masterKey, "fake-purpose")).toBe(true);
  });

  it("leaves an empty variable in place, where it keeps meaning unset and still blocks the instance .env", () => {
    process.env[MASTER_KEY_NAME] = "";

    captureStartupSecretEnv();

    expect(process.env[MASTER_KEY_NAME]).toBe("");
    expect(readStartupSecretEnv(MASTER_KEY_NAME)).toBe("");
  });

  it("keeps the previous live-env behaviour for a name that had no value at capture", () => {
    captureStartupSecretEnv();
    const lateSecret = randomBytes(24).toString("hex");

    process.env[SIGNING_SECRET_NAME] = lateSecret;

    expect(readStartupSecretEnv(SIGNING_SECRET_NAME) === lateSecret).toBe(true);
    expect(signDecisionSpec({ decision: "approve" })).toBe(expectedDecisionSignature(lateSecret, '{"decision":"approve"}'));
  });

  it("encrypts and decrypts with the captured master key after it left process.env, and health still reports the env key", async () => {
    const masterKey = randomBytes(32);
    process.env[MASTER_KEY_NAME] = masterKey.toString("base64");

    captureStartupSecretEnv();

    expect(MASTER_KEY_NAME in process.env).toBe(false);
    const prepared = await localEncryptedProvider.createSecret({ value: "fake-plaintext" });
    expect(decryptWithKey(masterKey, prepared.material as unknown as LocalEncryptedMaterial)).toBe("fake-plaintext");
    await expect(
      localEncryptedProvider.resolveVersion({ material: prepared.material, externalRef: null }),
    ).resolves.toBe("fake-plaintext");
    expect(deriveLocalEncryptedInstanceSecret("fake-purpose", process.env) === expectedInstanceSecret(masterKey, "fake-purpose")).toBe(true);
    expect(existsSync(masterKeyFile)).toBe(false);

    const health = await localEncryptedProvider.healthCheck();
    expect(health.status).toBe("ok");
    expect(health.message).toBe("Local encrypted provider is using PAPERCLIP_SECRETS_MASTER_KEY");
    expect(health.details).toEqual({ keySource: "env" });
  });

  it("still uses an explicit env object passed by the caller instead of the capture", () => {
    process.env[MASTER_KEY_NAME] = randomBytes(32).toString("base64");
    captureStartupSecretEnv();
    const explicitKey = randomBytes(32);

    const derived = deriveLocalEncryptedInstanceSecret("fake-purpose", { [MASTER_KEY_NAME]: explicitKey.toString("hex") });

    expect(derived === expectedInstanceSecret(explicitKey, "fake-purpose")).toBe(true);
  });

  it("gives a copied or filtered environment the captured master key, never a key file or a new key", () => {
    const masterKey = randomBytes(32);
    process.env[MASTER_KEY_NAME] = masterKey.toString("base64");
    captureStartupSecretEnv();
    const expected = expectedInstanceSecret(masterKey, "fake-purpose");

    const fromCopy = deriveLocalEncryptedInstanceSecret("fake-purpose", { ...process.env });
    const fromFiltered = deriveLocalEncryptedInstanceSecret("fake-purpose", { PAPERCLIP_SECRETS_MASTER_KEY_FILE: masterKeyFile });
    const fromEmpty = deriveLocalEncryptedInstanceSecret("fake-purpose", { [MASTER_KEY_NAME]: "" });

    expect([fromCopy, fromFiltered, fromEmpty].map((derived) => derived === expected)).toEqual([true, true, true]);
    expect(existsSync(masterKeyFile)).toBe(false);
  });

  it("reads a copied or filtered environment as before while the capture is off", () => {
    const masterKey = randomBytes(32);
    process.env[MASTER_KEY_NAME] = masterKey.toString("base64");

    expect(deriveLocalEncryptedInstanceSecret("fake-purpose", { ...process.env }) === expectedInstanceSecret(masterKey, "fake-purpose")).toBe(true);
    expect(() => deriveLocalEncryptedInstanceSecret("fake-purpose", { PAPERCLIP_SECRETS_MASTER_KEY_FILE: masterKeyFile }, { allowCreate: false }))
      .toThrow(`Secrets master key file is missing: ${masterKeyFile}`);
    expect(existsSync(masterKeyFile)).toBe(false);
  });

  // Objects a caller may pass as an environment, including malformed ones. Values are fakes.
  const passedEnvs: Record<string, () => StartupSecretEnv> = {
    missing: () => ({}),
    undefinedValue: () => ({ [MASTER_KEY_NAME]: undefined }),
    empty: () => ({ [MASTER_KEY_NAME]: "" }),
    blank: () => ({ [MASTER_KEY_NAME]: "   " }),
    explicit: () => ({ [MASTER_KEY_NAME]: "fake-explicit-key" }),
    nullValue: () => ({ [MASTER_KEY_NAME]: null }) as unknown as StartupSecretEnv,
    numberValue: () => ({ [MASTER_KEY_NAME]: 0 }) as unknown as StartupSecretEnv,
    inheritsProcessEnv: () => Object.create(process.env) as StartupSecretEnv,
    nullPrototype: () => Object.create(null) as StartupSecretEnv,
    proxy: () => new Proxy({}, { get: () => undefined }) as StartupSecretEnv,
  };

  it("reads any passed object exactly as before while the capture is off, null and numbers included", () => {
    process.env[MASTER_KEY_NAME] = randomBytes(32).toString("base64");

    for (const [label, make] of Object.entries(passedEnvs)) {
      const env = make();
      expect({ label, same: Object.is(readStartupSecretEnvFrom(env, MASTER_KEY_NAME), env[MASTER_KEY_NAME]) }).toEqual({ label, same: true });
    }
  });

  it("under capture, gives the captured key to every passed object without a usable own value, and the view agrees", () => {
    const masterKey = randomBytes(32).toString("base64");
    process.env[MASTER_KEY_NAME] = masterKey;
    captureStartupSecretEnv();

    for (const [label, make] of Object.entries(passedEnvs)) {
      const expected = label === "explicit" ? "fake-explicit-key" : masterKey;
      const read = readStartupSecretEnvFrom(make(), MASTER_KEY_NAME);
      const viewed = withStartupSecretEnv(make())[MASTER_KEY_NAME];
      expect({ label, read: read === expected, viewed: viewed === expected }).toEqual({ label, read: true, viewed: true });
    }
  });

  it("refuses, rather than guess, a passed object that names a different key file while the server's key is captured", () => {
    const masterKey = randomBytes(32);
    const otherKey = randomBytes(32);
    const otherKeyFile = path.join(tempHome, "other.key");
    const otherEnv: StartupSecretEnv = { PAPERCLIP_SECRETS_MASTER_KEY_FILE: otherKeyFile };
    const refusal = "This environment names its own PAPERCLIP_SECRETS_MASTER_KEY_FILE, but the server's PAPERCLIP_SECRETS_MASTER_KEY was captured at startup";

    // With no key captured (a server that uses its key file), the object keeps reading its own file.
    captureStartupSecretEnv();
    writeFileSync(otherKeyFile, otherKey.toString("base64"), { mode: 0o600 });
    expect(deriveLocalEncryptedInstanceSecret("fake-purpose", otherEnv) === expectedInstanceSecret(otherKey, "fake-purpose")).toBe(true);
    rmSync(otherKeyFile);

    delete (globalThis as Record<symbol, unknown>)[STATE_KEY];
    process.env[MASTER_KEY_NAME] = masterKey.toString("base64");
    captureStartupSecretEnv();

    // Neither the server's key nor a new key in the other file: a visible error.
    expect(() => deriveLocalEncryptedInstanceSecret("fake-purpose", otherEnv)).toThrow(refusal);
    expect(existsSync(otherKeyFile)).toBe(false);
    writeFileSync(otherKeyFile, otherKey.toString("base64"), { mode: 0o600 });
    expect(() => deriveLocalEncryptedInstanceSecret("fake-purpose", otherEnv)).toThrow(refusal);
    expect(withStartupSecretEnv(otherEnv)[MASTER_KEY_NAME]).toBeUndefined();
    expect(withStartupSecretEnv(otherEnv)[SIGNING_SECRET_NAME]).toBeUndefined();

    // The server's own key file, as written, and copies of process.env get the captured key.
    const fromSameFile = deriveLocalEncryptedInstanceSecret("fake-purpose", { PAPERCLIP_SECRETS_MASTER_KEY_FILE: ` ${masterKeyFile} ` });
    const fromCopy = deriveLocalEncryptedInstanceSecret("fake-purpose", { ...process.env });
    expect([fromSameFile, fromCopy].map((derived) => derived === expectedInstanceSecret(masterKey, "fake-purpose"))).toEqual([true, true]);
    expect(existsSync(masterKeyFile)).toBe(false);
  });

  it("signs and verifies decisions with the captured signing secret after it left process.env", () => {
    const signingSecret = randomBytes(24).toString("hex");
    process.env[SIGNING_SECRET_NAME] = signingSecret;

    captureStartupSecretEnv();

    expect(SIGNING_SECRET_NAME in process.env).toBe(false);
    const spec = { decision: "approve", issueId: "fake-issue" };
    const signature = signDecisionSpec(spec);
    expect(signature).toBe(expectedDecisionSignature(signingSecret, '{"decision":"approve","issueId":"fake-issue"}'));
    expect(verifyDecisionSpec(spec, signature)).toBe(true);
    expect(verifyDecisionSpec({ ...spec, decision: "reject" }, signature)).toBe(false);
    expect(existsSync(signingKeyFile)).toBe(false);
  });

  it("keeps the file-based keys when neither variable is set, and rejects invalid captured values with the same messages", async () => {
    captureStartupSecretEnv();

    const prepared = await localEncryptedProvider.createSecret({ value: "fake-plaintext" });
    await expect(
      localEncryptedProvider.resolveVersion({ material: prepared.material, externalRef: null }),
    ).resolves.toBe("fake-plaintext");
    expect(statSync(masterKeyFile).mode & 0o777).toBe(0o600);
    const fileHealth = await localEncryptedProvider.healthCheck();
    expect(fileHealth.details).toEqual({ keySource: "file", keyFilePath: masterKeyFile });

    const spec = { decision: "approve" };
    const signature = signDecisionSpec(spec);
    expect(statSync(signingKeyFile).mode & 0o777).toBe(0o600);
    expect(verifyDecisionSpec(spec, signature)).toBe(true);

    process.env[MASTER_KEY_NAME] = "not-a-valid-fake-master-key";
    process.env[SIGNING_SECRET_NAME] = "too-short-fake";
    captureStartupSecretEnv();

    expect(MASTER_KEY_NAME in process.env).toBe(false);
    expect(SIGNING_SECRET_NAME in process.env).toBe(false);
    await expect(localEncryptedProvider.createSecret({ value: "fake-plaintext" })).rejects.toThrow(
      "Invalid PAPERCLIP_SECRETS_MASTER_KEY (expected 32-byte base64, 64-char hex, or raw 32-char string)",
    );
    const invalidHealth = await localEncryptedProvider.healthCheck();
    expect(invalidHealth.status).toBe("error");
    expect(invalidHealth.message).toBe(
      "PAPERCLIP_SECRETS_MASTER_KEY is invalid; expected 32-byte base64, 64-char hex, or raw 32-char string",
    );
    expect(() => signDecisionSpec(spec)).toThrow(
      "PAPERCLIP_DECISION_SIGNING_SECRET must be at least 32 characters when set (unset it to use an auto-generated key)",
    );
  });

  it("gives validators a view that reads the captured values but never lists them", async () => {
    const masterKey = randomBytes(32).toString("base64");
    process.env[MASTER_KEY_NAME] = masterKey;
    expect(withStartupSecretEnv(process.env)).toBe(process.env);

    captureStartupSecretEnv();
    const view = withStartupSecretEnv(process.env);
    const explicitSigning = randomBytes(24).toString("hex");
    const explicitEnv: NodeJS.ProcessEnv = { ...process.env, [SIGNING_SECRET_NAME]: explicitSigning };
    const withExplicit = withStartupSecretEnv(explicitEnv);

    expect(view).not.toBe(process.env);
    expect(view[MASTER_KEY_NAME] === masterKey).toBe(true);
    expect(MASTER_KEY_NAME in process.env).toBe(false);
    expect(Object.keys(view)).not.toContain(MASTER_KEY_NAME);
    expect(Object.keys({ ...view })).not.toContain(MASTER_KEY_NAME);
    expect(JSON.stringify(view).includes(masterKey)).toBe(false);
    expect(withExplicit[SIGNING_SECRET_NAME] === explicitSigning).toBe(true);
    expect(withExplicit[MASTER_KEY_NAME] === masterKey).toBe(true);
    // Even if a view reached a spawn call, the child would not inherit the captured values.
    const { stdout } = await execFileAsync(process.execPath, ["-e", PRESENCE_PROGRAM], { env: view });
    expect(JSON.parse(stdout)).toEqual([false, false]);
  });
});
