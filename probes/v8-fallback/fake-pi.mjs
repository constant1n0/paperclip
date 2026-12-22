#!/usr/local/bin/node
import { appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
const log = (entry) => appendFileSync(new URL('./calls.jsonl', import.meta.url), `${JSON.stringify(entry)}\n`);
const models = ['qwen-token-plan-individual/X', 'openai-codex/X', 'nan/deepseek-v4-flash'];
if (args.length === 1 && args[0] === '--list-models') {
  log('discovery');
  console.log('provider  model');
  for (const model of models) console.log(model.replace('/', '  '));
} else {
  const flag = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const route = `${flag('--provider')}/${flag('--model')}`;
  log(route);
  if (flag('--mode') !== 'json' || !args.includes('-p') || !models.includes(route)) {
    throw new Error('Unexpected fake Pi invocation');
  }
  const emit = (event) => console.log(JSON.stringify(event));
  const success = route === 'nan/deepseek-v4-flash';
  if (!success && process.env.V8_PROBE_TOOL === '1') {
    emit({ type: 'tool_execution_start', toolCallId: 'v8-fake-tool', toolName: 'read', args: {} });
  }
  const message = success
    ? { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Fallback answered.' }] }
    : { role: 'assistant', stopReason: 'error', errorMessage: 'HTTP 503', content: [] };
  emit({ type: 'message_end', message });
  emit({ type: 'turn_end', message, toolResults: [] });
  emit({ type: 'agent_end', messages: [message] });
}
