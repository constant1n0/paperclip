import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

// The real startServer() runs until its first configuration check. loadConfig() returns a volume-free
// configuration without a database listener, so startup stops at the volume-free check right after it has
// validated both secrets. Everything before that point is the production startup path.

vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  loadConfig: () => ({
    deploymentMode: "local_trusted",
    storageProvider: "s3",
    databaseUrl: "postgres://fixture:fixture@db.test/database",
  }),
}));

const execFileAsync = promisify(execFile);
const SECRET_NAMES = ["PAPERCLIP_SECRETS_MASTER_KEY", "PAPERCLIP_DECISION_SIGNING_SECRET"] as const;
// A harmless variable that must still reach the child: it proves the child
// really ran with the server's default environment.
const CONTROL_NAME = "PAPERCLIP_STARTUP_SECRET_ENV_TEST_CONTROL";
const PROBED_NAMES = [...SECRET_NAMES, CONTROL_NAME];
const VOLUME_FREE_ENV = {
  PAPERCLIP_EPHEMERAL_SERVER: "true",
  PAPERCLIP_DURABLE_AGENT_FILES: "true",
  PAPERCLIP_SHARED_UI_ASSETS: "true",
} as const;
// The child reports presence only, never a value.
const PRESENCE_PROGRAM = `process.stdout.write(JSON.stringify(Object.fromEntries(${JSON.stringify(PROBED_NAMES)}.map((name) => [name, name in process.env]))));`;
const STATE_KEY = Symbol.for("paperclip.startupSecretEnv");

const savedEnv = new Map<string, string | undefined>();
let tempHome = "";

beforeAll(() => {
  const managed = [...PROBED_NAMES, ...Object.keys(VOLUME_FREE_ENV), "PAPERCLIP_DATABASE_LISTEN_URL", "PAPERCLIP_HOME", "PAPERCLIP_INSTANCE_ID"];
  for (const name of managed) savedEnv.set(name, process.env[name]);
  delete (globalThis as Record<symbol, unknown>)[STATE_KEY];
  tempHome = mkdtempSync(path.join(tmpdir(), "paperclip-startup-secret-env-wiring-"));
  process.env.PAPERCLIP_HOME = tempHome;
  process.env.PAPERCLIP_INSTANCE_ID = "default";
  delete process.env.PAPERCLIP_DATABASE_LISTEN_URL;
});

afterAll(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  delete (globalThis as Record<symbol, unknown>)[STATE_KEY];
  rmSync(tempHome, { recursive: true, force: true });
});

it("validates the startup configuration with the captured secrets while no child can inherit them", async () => {
  process.env.PAPERCLIP_SECRETS_MASTER_KEY = randomBytes(32).toString("base64");
  process.env.PAPERCLIP_DECISION_SIGNING_SECRET = randomBytes(24).toString("hex");
  process.env[CONTROL_NAME] = "1";
  Object.assign(process.env, VOLUME_FREE_ENV);

  const { startServer } = await import("../index.js");
  // Both secrets passed the volume-free check, so it refuses on the next requirement instead.
  await expect(startServer()).rejects.toThrow(
    "Volume-free server configuration: external DATABASE_URL and PAPERCLIP_DATABASE_LISTEN_URL are required",
  );

  expect(Object.fromEntries(SECRET_NAMES.map((name) => [name, name in process.env]))).toEqual({
    PAPERCLIP_SECRETS_MASTER_KEY: false,
    PAPERCLIP_DECISION_SIGNING_SECRET: false,
  });
  const { stdout } = await execFileAsync(process.execPath, ["-e", PRESENCE_PROGRAM]);
  expect(JSON.parse(stdout)).toEqual({
    PAPERCLIP_SECRETS_MASTER_KEY: false,
    PAPERCLIP_DECISION_SIGNING_SECRET: false,
    [CONTROL_NAME]: true,
  });
}, 180_000);
