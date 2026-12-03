/**
 * Side-effect module: turns the startup secret capture on, so it captures
 * PAPERCLIP_SECRETS_MASTER_KEY and PAPERCLIP_DECISION_SIGNING_SECRET and removes
 * them from process.env before any other server module loads. Not even a child
 * spawned at import time (such as version.ts's `git describe`) inherits them.
 *
 * - The production runtime entry imports it before the server bundle
 *   (scripts/bundle-runtime.mjs): with code splitting, nothing in index.ts runs
 *   before the bundle's shared chunks.
 * - index.ts imports it first for unbundled runs (tsx, dist/index.js and
 *   `paperclipai run`, which imports the server in-process).
 *
 * Only the server entry imports it; the maintenance entries, the CLI and
 * scripts keep their environment. Its only import is the leaf module, so
 * loading it spawns nothing. config.ts captures again right after it loads the
 * instance .env.
 */
import { captureStartupSecretEnv } from "./startup-secret-env.js";

captureStartupSecretEnv();
