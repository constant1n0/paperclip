/**
 * Startup snapshot of the server-only secrets that may arrive through the
 * environment.
 *
 * Every child process spawned with the default environment inherits
 * `process.env`: git, provisioning `sh -c`, adapter probes, npm. So the server
 * moves these values out of its environment before any other server module
 * loads (startup-secret-env-guard.ts), and again right after config.ts loads
 * the instance .env. The readers below use the snapshot, and no child process
 * of the server inherits the values.
 *
 * Only the server entry turns the capture on. Other entries that load the same
 * modules (the CLI, the maintenance entries, scripts and unit tests) keep the
 * previous behaviour: the values stay in `process.env` and the readers use them.
 */

export const STARTUP_SECRET_ENV = {
  SECRETS_MASTER_KEY: "PAPERCLIP_SECRETS_MASTER_KEY",
  DECISION_SIGNING_SECRET: "PAPERCLIP_DECISION_SIGNING_SECRET",
} as const;

export type StartupSecretEnvName = (typeof STARTUP_SECRET_ENV)[keyof typeof STARTUP_SECRET_ENV];

/** An environment-shaped object that may hold the startup secrets. */
export type StartupSecretEnv = Partial<Record<StartupSecretEnvName, string | undefined>>;

type CapturedValues = Partial<Record<StartupSecretEnvName, string>>;

const STARTUP_SECRET_ENV_NAMES: readonly StartupSecretEnvName[] = Object.values(STARTUP_SECRET_ENV);

// One process-wide slot, shared by every copy of this module: the runtime
// entry's guard and the bundled server can load separate copies, and a reader
// must never see an empty snapshot while the values sit in the other copy.
// The slot is not enumerable and its value prints as a placeholder. Its
// presence means the server entry turned the capture on.
const STATE_KEY = Symbol.for("paperclip.startupSecretEnv");
const REDACTED = "[startup secret env]";

function capturedValues(): Readonly<CapturedValues> | undefined {
  return (globalThis as Record<symbol, Readonly<CapturedValues> | undefined>)[STATE_KEY];
}

function storeCapturedValues(values: CapturedValues): void {
  const state = Object.assign(Object.create(null) as CapturedValues, values);
  Object.defineProperty(state, "toJSON", { value: () => REDACTED });
  Object.defineProperty(state, Symbol.for("nodejs.util.inspect.custom"), { value: () => REDACTED });
  Object.defineProperty(globalThis, STATE_KEY, { value: Object.freeze(state), enumerable: false, configurable: true });
}

function moveIntoSnapshot(names: readonly StartupSecretEnvName[]): void {
  const values: CapturedValues = { ...capturedValues() };
  for (const name of names) {
    const value = process.env[name];
    if (value === undefined || value.trim().length === 0) continue;
    if (values[name] === undefined) values[name] = value;
    delete process.env[name];
  }
  storeCapturedValues(values);
}

/**
 * Turns the capture on and moves the startup secrets from `process.env` into
 * the snapshot. Only the server entry calls it, through the guard.
 *
 * The first captured value of a name wins, which keeps the previous
 * precedence: the process environment over the instance .env (loaded with
 * `override: false`). An empty value stays in `process.env`: it holds no
 * secret, the readers still treat it as unset, and it still keeps the instance
 * .env from setting that name. Calling it again is safe.
 */
export function captureStartupSecretEnv(): void {
  moveIntoSnapshot(STARTUP_SECRET_ENV_NAMES);
}

/** Which startup secret names are in `process.env` now. Names only, never values. */
export function presentStartupSecretEnvNames(): StartupSecretEnvName[] {
  return STARTUP_SECRET_ENV_NAMES.filter((name) => process.env[name] !== undefined);
}

/**
 * Captures again, but only once the server entry turned the capture on, so
 * other entries keep their environment. For code that can put the names back
 * into `process.env`, such as config.ts loading the instance .env. Names in
 * `alreadyPresent` were in `process.env` before that code ran, so it did not
 * add them; they are left as they are.
 */
export function recaptureStartupSecretEnv(alreadyPresent: readonly StartupSecretEnvName[] = []): void {
  if (!isStartupSecretEnvCaptured()) return;
  moveIntoSnapshot(STARTUP_SECRET_ENV_NAMES.filter((name) => !alreadyPresent.includes(name)));
}

/** True once the server entry turned the capture on in this process. */
export function isStartupSecretEnvCaptured(): boolean {
  return capturedValues() !== undefined;
}

/**
 * Returns the value captured at startup. A name that had no value at capture
 * keeps the previous behaviour and reads the live environment, as do processes
 * where the capture is off. Callers keep their own validation and the same
 * precedence as before: this value first, then the key file.
 */
export function readStartupSecretEnv(name: StartupSecretEnvName): string | undefined {
  return capturedValues()?.[name] ?? process.env[name];
}

/**
 * Reads a startup secret from an environment a caller passed in. For
 * `process.env` this is `readStartupSecretEnv`. Another object keeps its own
 * non-empty value. Without one, the value captured at startup applies, so a
 * copy or a filtered version of `process.env` still gets the server's key and
 * never falls back to a key file or creates a new key. While the capture is
 * off, the object is read as it is.
 */
export function readStartupSecretEnvFrom(env: StartupSecretEnv, name: StartupSecretEnvName): string | undefined {
  if (env === process.env) return readStartupSecretEnv(name);
  const own = env[name];
  if (own !== undefined && own.trim().length > 0) return own;
  return capturedValues()?.[name] ?? own;
}

/**
 * For validators that take a whole environment object. Returns `env` itself
 * while the capture is off. Otherwise returns a copy that also answers the
 * captured names the object does not set. Those properties are not
 * enumerable, so spreading, serializing or spawning a child with the copy does
 * not carry them.
 */
export function withStartupSecretEnv<T extends StartupSecretEnv>(env: T): T {
  const captured = capturedValues();
  if (!captured) return env;
  const view = { ...env };
  for (const name of STARTUP_SECRET_ENV_NAMES) {
    const value = captured[name];
    if (value === undefined || view[name] !== undefined) continue;
    Object.defineProperty(view, name, { value, enumerable: false, writable: true, configurable: true });
  }
  return view;
}
