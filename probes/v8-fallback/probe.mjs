// Executed only in the disposable containers. No API bodies or env values are logged.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const dir = '/paperclip/v8-control';
const base = 'http://127.0.0.1:3100';
const names = ['PAPERCLIP_SECRETS_MASTER_KEY', 'PAPERCLIP_DECISION_SIGNING_SECRET'];
const flags = (has) => ({ keys: names.filter(has).length, auth: Number(has('BETTER_AUTH_SECRET')), witness: Number(has('V1214_WITNESS')) });
const envFlags = () => flags((name) => Object.hasOwn(process.env, name));
const digest = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const uuid = (s) => typeof s === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s);
const save = (name, value) => fs.writeFileSync(`${dir}/${name}`, `${JSON.stringify(value)}\n`, { mode: 0o600 });
const [mode, ...args] = process.argv.slice(2);

async function request([method, path, selector]) {
  const [cookie, ...body] = fs.readFileSync(0, 'utf8').split('\n');
  const data = body.join('\n');
  const response = await fetch(`${base}${path}`, {
    method, redirect: 'manual', signal: AbortSignal.timeout(8000),
    headers: { origin: base, ...(cookie ? { cookie } : {}), ...(data ? { 'content-type': 'application/json' } : {}) },
    body: data || undefined,
  });
  const result = await response.json().catch(() => null);
  let value;
  if (selector === 'health') {
    value = Object.fromEntries(['status', 'deploymentMode', 'authReady'].flatMap((key) => {
      const val = result?.[key];
      return ['ok', 'starting', 'unhealthy', 'authenticated', 'local_trusted', true, false].includes(val) ? [[key, val]] : [];
    }));
  } else if (selector === 'provider') {
    const providers = result?.providers;
    const list = Array.isArray(providers) ? providers : Object.values(providers ?? {});
    const local = list.find((item) => item?.provider === 'local_encrypted' || item?.id === 'local_encrypted') ?? providers?.local_encrypted;
    value = local?.details?.keySource === 'env' || local?.keySource === 'env' ? 'env' : 'not-env';
  } else if (selector === 'cookie' && response.ok) {
    // Sent only to the parent's command substitution, never its evidence stream.
    value = response.headers.getSetCookie().map((entry) => entry.split(';', 1)[0]).join('; ');
  } else if (selector === 'id' && uuid(result?.id)) {
    value = result.id;
  } else if (selector === 'decision') {
    value = result?.status === 'decided' || result?.decision?.status === 'decided' ? 'decided' :
      result?.error === 'Decision signature verification failed' ? 'invalid-signature' : 'unconfirmed';
  }
  console.log(JSON.stringify({ status: response.status, value }));
}

function proc(pid, file) {
  try { return fs.readFileSync(`/proc/${pid}/${file}`, 'latin1'); } catch { return ''; }
}

function identity(pid) {
  const stat = proc(pid, 'stat');
  const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
  return [fields[1], fields[19]];
}

const serverEntry = 'server/dist-runtime/index.mjs';
const bootEntry = '/v8-probe/boot.sh';
const probeEntry = '/v8-probe/probe.mjs';
const nodeCommands = new Set(['node', '/usr/local/bin/node', '/opt/paperclip-servidor/node']);
const safeArgs = new Set([...nodeCommands, serverEntry, bootEntry, probeEntry, '/v8-probe/agent.sh',
  'sh', '/bin/sh', 'git', '/usr/bin/git', 'gosu', 'MainThread', 'codex', 'describe', '--version', 'worker', 'agent', 'control']);
const safeArg = (arg) => safeArgs.has(arg) ? arg : '[redacted]';
const argvOf = (cmd) => cmd.split('\0').filter(Boolean);
const pids = () => fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name));

async function findServer() {
  for (let i = 0; i < 600; i++) {
    for (const pid of pids()) {
      if (identity(pid)[0] !== '1') continue;
      const [binary, entry] = argvOf(proc(pid, 'cmdline'));
      if (nodeCommands.has(binary) && entry === serverEntry) return pid;
    }
    await delay(50);
  }
  throw new Error();
}

async function watch() {
  if (process.getuid() !== 1000 || Object.keys(process.env).length !== 0) throw new Error();
  // Wait for the real entrypoint to exec the server. No UID-1000 shell is
  // inserted in that path, and the watcher inherits none of the fixture env.
  const server = await findServer();
  const serverStart = identity(server)[1];
  if (!serverStart) throw new Error();
  const counts = { serverPid: Number(server), uid: 1000, initialEnvCount: 0, sweeps: 0, control: 0,
    readable: 0, forkKeys: 0, execKeys: 0, wrapperKeys: 0, keyHitSamples: 0, auth: 0 };
  const seen = new Set();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hits = fs.openSync(`${dir}/key-hits.ndjson`, 'wx', 0o600);
  save('ready', { serverPid: counts.serverPid, uid: 1000 });
  const deadline = Date.now() + 420_000;
  try {
    while (!fs.existsSync(`${dir}/stop`) && Date.now() < deadline && identity(server)[1] === serverStart) {
      const parent = new Map();
      for (const pid of pids()) {
        const [ppid, started] = identity(pid);
        if (ppid && started) parent.set(pid, [ppid, started]);
      }
      const serverCmd = proc(server, 'cmdline');
      const bootWrapper = argvOf(serverCmd).includes(bootEntry);
      for (const [pid, [ppid, started]] of parent) {
        if (pid === String(process.pid) || (pid === server && !bootWrapper)) continue;
        const cmd = proc(pid, 'cmdline');
        const argv = argvOf(cmd);
        const isControl = argv[1] === probeEntry && argv[2] === 'control';
        let ancestor = ppid;
        while (ancestor && ancestor !== server) ancestor = parent.get(ancestor)?.[0];
        const wrapper = !isControl && bootWrapper && (pid === server || ancestor === server);
        if (!isControl && !wrapper && ancestor !== server) continue;
        const parentCmd = proc(ppid, 'cmdline');
        const env = proc(pid, 'environ');
        // Reject samples across exec, PID reuse or exit instead of guessing their phase.
        if (!env || !cmd || proc(pid, 'cmdline') !== cmd || identity(pid)[1] !== started ||
            (wrapper && proc(server, 'cmdline') !== serverCmd)) continue;
        const entries = env.split('\0');
        const present = (name) => entries.some((entry) => entry.startsWith(`${name}=`));
        const presence = flags(present);
        const phase = pid !== server && cmd === parentCmd ? 'fork' : 'exec';
        const scope = isControl ? 'control' : wrapper ? 'wrapper' : 'server-child';
        if (presence.keys > 0) {
          counts.keyHitSamples++;
          // Tokens outside the fixed allowlist are replaced, not truncated in the clear:
          // an argv token or process name could itself contain a credential.
          fs.writeSync(hits, `${JSON.stringify({ pid: Number(pid), ppid: Number(ppid), phase, scope,
            comm: safeArg(proc(pid, 'comm').trim()), cmdline: argv.map(safeArg).join(' ').slice(0, 160),
            keys: names.filter(present) })}\n`);
        }
        const key = `${pid}:${started}:${scope}:${phase}:${presence.keys}:${presence.auth}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (isControl) {
          if (presence.auth === 1 && presence.keys === 0) counts.control++;
        } else if (wrapper) {
          if (presence.keys > 0) counts.wrapperKeys++;
        } else {
          counts.readable++;
          counts.auth += presence.auth;
          if (presence.keys > 0) counts[phase === 'fork' ? 'forkKeys' : 'execKeys']++;
        }
      }
      counts.sweeps++;
      await delay(1);
    }
  } finally {
    fs.closeSync(hits);
  }
  counts.stopped = fs.existsSync(`${dir}/stop`) && identity(server)[1] === serverStart;
  save('watch.json', counts);
}

function permissions([pid, probe]) {
  if (process.getuid() !== 1000 || !/^\d+$/.test(pid) || !/^v8-[a-z0-9-]+$/.test(probe)) throw new Error();
  const attempt = (fn) => { try { fn(); return 'allowed'; } catch (e) { return e.code ?? 'error'; } };
  const open = (path) => fs.closeSync(fs.openSync(path, 'r'));
  const writable = spawnSync('/usr/bin/find', ['/app', '-xdev', '!', '-type', 'l', '-writable', '-print', '-quit'], { encoding: 'utf8', timeout: 30_000 });
  const results = {
    uid: process.getuid(),
    environ: attempt(() => open(`/proc/${pid}/environ`)),
    mem: attempt(() => open(`/proc/${pid}/mem`)),
    fd: attempt(() => fs.opendirSync(`/proc/${pid}/fd`).closeSync()),
    app: attempt(() => fs.closeSync(fs.openSync(`/app/${probe}`, 'wx', 0o600))),
    writableAppEntriesFound: writable.status !== 0 ? 'scan-failed' : Number(writable.stdout.length > 0),
    git: attempt(() => open('/usr/bin/git')),
  };
  console.log(JSON.stringify(results));
  if (results.writableAppEntriesFound !== 0 ||
      !['environ', 'mem', 'fd', 'app', 'git'].every((name) => results[name] === 'EACCES')) process.exitCode = 1;
}

function keyFiles() {
  const results = Object.fromEntries(['master.key', 'decision-signing.key'].map((name) => {
    try {
      // Metadata only: never opens a key file or enumerates the secrets directory.
      fs.lstatSync(`/paperclip/instances/default/secrets/${name}`);
      return [name, 'present'];
    } catch (e) { return [name, e.code === 'ENOENT' ? 'absent' : e.code ?? 'error']; }
  }));
  console.log(JSON.stringify(results));
  if (!Object.values(results).every((state) => state === 'absent')) process.exitCode = 1;
}

async function agent([kind, shellMaster, shellSigning, shellAuth, shellWitness]) {
  const run = process.env.PAPERCLIP_RUN_ID;
  if (!uuid(run)) throw new Error();
  let result;
  if (kind === 'children') {
    const worker = spawnSync(process.execPath, ['/v8-probe/probe.mjs', 'worker'], { encoding: 'utf8', timeout: 8000 });
    const git = spawnSync('git', ['--version'], { stdio: 'ignore', timeout: 8000 });
    const codex = spawnSync('codex', ['--version'], { stdio: 'ignore', timeout: 8000 });
    result = {
      shell: { keys: Number(shellMaster) + Number(shellSigning), auth: Number(shellAuth), witness: Number(shellWitness) },
      agent: envFlags(), worker: worker.status === 0 ? JSON.parse(worker.stdout) : null,
      git: git.status === 0 ? 'ok' : 'failed',
      codex: codex.error?.code === 'ENOENT' ? 'not-reachable' : codex.status === 0 ? 'ok' : 'failed',
    };
  } else {
    const secret = process.env.V1214_FAKE_VALUE;
    if (!secret) throw new Error();
    result = { sha16: digest(secret) };
    if (kind === 'sign') {
      const company = process.env.PAPERCLIP_COMPANY_ID;
      if (!uuid(company) || !process.env.PAPERCLIP_API_KEY) throw new Error();
      const response = await fetch(`${base}/api/companies/${company}/decisions`, {
        method: 'POST', signal: AbortSignal.timeout(8000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.PAPERCLIP_API_KEY}`, 'x-paperclip-run-id': run },
        body: JSON.stringify({ title: 'V1214 fixture', body: 'Synthetic decision', options: [{ id: 'ok', label: 'OK', effects: [] }], continuationPolicy: 'none' }),
      });
      result.signHttp = response.status;
    }
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  save(`agent-${run}.json`, result);
}

async function main() {
  switch (mode) {
    case 'api': return request(args);
    case 'watch': return watch();
    case 'control': return delay(750);
    case 'permissions': return permissions(args);
    case 'keys': return keyFiles();
    case 'agent': return agent(args);
    case 'worker': await delay(350); console.log(JSON.stringify(envFlags())); return;
    default: throw new Error();
  }
}

main().catch(() => { console.error(`probe ${mode}: operation failed (details suppressed)`); process.exitCode = 1; });
