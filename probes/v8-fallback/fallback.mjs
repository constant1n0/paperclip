// Executed inside abs8-h4 with no network or credentials.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const runtime = '/app/server/dist-runtime';
const markers = new Map([['fallbackModel', []], ['Pi fallback policy rejected', []]]);
for (const entry of readdirSync(runtime, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith('.mjs')) continue;
  const path = join(entry.parentPath, entry.name);
  const code = readFileSync(path, 'utf8');
  for (const [marker, paths] of markers) if (code.includes(marker)) paths.push(path);
}
for (const [marker, paths] of markers) {
  assert.ok(paths.length, `${marker} not found in emitted .mjs files under ${runtime}`);
  console.log(`PACKAGING ${marker}: ${paths.sort().join(', ')}`);
}

// The runtime bundle starts the server and has no dedicated adapter entry point.
// Load the image's own workspace adapter via the image's server-side TS loader.
const requireFromServer = createRequire('/app/server/package.json');
const { tsImport } = requireFromServer('tsx/esm/api');
const adapter = '/app/packages/adapters/pi-local/src/server/execute.ts';
const { execute } = await tsImport(adapter, import.meta.url);
console.log(`BEHAVIOUR ${adapter}`);

const qwen = 'qwen-token-plan-individual/X';
const backup = 'nan/deepseek-v4-flash';
const fakePi = readFileSync(new URL('./fake-pi.mjs', import.meta.url));
const cases = [
  { name: 'allowed', model: qwen, retry: true },
  { name: 'disallowed', model: 'openai-codex/X', warning: 'Pi fallback policy rejected' },
  { name: 'tools-started', model: qwen, tool: true, warning: 'Pi model fallback skipped because tools already ran.' },
];
for (const { name, model, retry, tool, warning } of cases) {
  const cwd = mkdtempSync(join('/v8-scratch', `v8-${name}-`));
  const command = join(cwd, 'pi.mjs');
  const journal = join(cwd, 'calls.jsonl');
  writeFileSync(command, fakePi, { mode: 0o700, flag: 'wx' });
  writeFileSync(journal, '', { mode: 0o600, flag: 'wx' });
  const adapterConfig = {
    command, cwd, model, fallbackModel: backup, promptTemplate: 'Reply with a synthetic answer.',
    timeoutSec: 10, graceSec: 1, env: { V8_PROBE_TOOL: tool ? '1' : '0' },
  };
  const warnings = [];
  const result = await execute({
    runId: `v8-${name}`,
    agent: { id: 'v8-agent', companyId: 'v8-company', name: 'Probe', adapterType: 'pi_local', adapterConfig },
    config: adapterConfig,
    context: {},
    runtime: { sessionId: null, sessionDisplayId: null, sessionParams: null, taskKey: null },
    onLog: async (stream, chunk) => { if (stream === 'stderr') warnings.push(chunk); },
  });
  // Discovery is a separate CLI call, not a model invocation. Require both the
  // list call and the exact ordered model invocations with no extra attempts.
  const calls = readFileSync(journal, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const fallbackUsed = result.resultJson?.fallbackUsed;
  console.log(JSON.stringify({ case: name, calls, exitCode: result.exitCode, error: result.errorMessage, fallbackUsed: fallbackUsed ?? null }));
  assert.deepEqual(calls, ['discovery', model, ...(retry ? [backup] : [])], `${name}: unexpected Pi calls`);
  assert.equal(result.exitCode, retry ? 0 : 1, `${name}: adapter exit code`);
  assert.equal(result.errorMessage, retry ? null : 'HTTP 503', `${name}: adapter error`);
  assert.equal(result.model, retry ? backup : model, `${name}: final model`);
  assert.deepEqual(fallbackUsed, retry ? { from: model, to: backup, reason: 'provider_unavailable' } : undefined,
    `${name}: fallbackUsed`);
  if (retry) assert.equal(result.summary, 'Fallback answered.');
  if (warning) assert.ok(warnings.some((chunk) => chunk.includes(warning)), `${name}: missing ${warning}`);
}
