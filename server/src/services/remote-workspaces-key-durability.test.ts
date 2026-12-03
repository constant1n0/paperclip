import { randomBytes } from "node:crypto";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import type { StorageService } from "../storage/index.js";
import { captureStartupSecretEnv } from "../secrets/startup-secret-env.js";
import { assertRemoteWorkspacePersistence } from "./remote-workspaces.js";

// Remote workspace storage needs a key that outlives the volume: the configured
// PAPERCLIP_SECRETS_MASTER_KEY, or a key file that exists. The key file here never
// exists, so the result shows which key source the check saw. Values are fakes.

const DATABASE_URL = "postgres://fixture:fixture@db.test/database";
vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  loadConfig: () => ({
    databaseUrl: DATABASE_URL,
    storageProvider: "s3",
    secretsMasterKeyFilePath: path.join(tmpdir(), "paperclip-remote-workspaces-absent", "master.key"),
  }),
}));

const s3Storage = { provider: "s3" } as unknown as StorageService;

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("paperclip.startupSecretEnv")];
  vi.unstubAllEnvs();
});

it("accepts the master key from the environment as a stable key", () => {
  vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("base64"));

  expect(assertRemoteWorkspacePersistence(s3Storage)).toEqual({ databaseUrl: DATABASE_URL, keyFilePath: null });
});

it("accepts the master key the server captured at startup, after it left process.env", () => {
  vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("base64"));
  captureStartupSecretEnv();

  expect("PAPERCLIP_SECRETS_MASTER_KEY" in process.env).toBe(false);
  expect(assertRemoteWorkspacePersistence(s3Storage)).toEqual({ databaseUrl: DATABASE_URL, keyFilePath: null });
});

it("refuses when there is neither a configured key nor a key file", () => {
  vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "");
  captureStartupSecretEnv();

  expect(() => assertRemoteWorkspacePersistence(s3Storage)).toThrow(
    "Remote workspace storage requires external Postgres, object storage, and a stable configured encryption key.",
  );
});
