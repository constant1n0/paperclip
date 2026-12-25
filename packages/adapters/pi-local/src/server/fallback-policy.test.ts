import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const { home, runChildProcess } = await vi.hoisted(async () => {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await vi.importActual<typeof import("node:os")>("node:os");
  const { join } = await import("node:path");
  return {
    home: await mkdtemp(join(tmpdir(), "paperclip-pi-fallback-policy-")),
    runChildProcess: vi.fn(async (_runId: string, _command: string, _args: string[]) => processResult("")),
  };
});

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, default: { ...actual, homedir: () => home } };
});

vi.mock("@paperclipai/adapter-utils/server-utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@paperclipai/adapter-utils/server-utils")>()),
  ensureCommandResolvable: vi.fn(async () => undefined),
  resolveCommandForLogs: vi.fn(async () => "pi"),
  runChildProcess,
}));

vi.mock("./models.js", () => ({ ensurePiModelConfiguredAndAvailable: vi.fn() }));
vi.mock("./session-files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-files.js")>();
  return { ...actual, copyPiSession: vi.fn(actual.copyPiSession) };
});

import { execute } from "./execute.js";
import { ensurePiModelConfiguredAndAvailable } from "./models.js";
import { copyPiSession } from "./session-files.js";

const qwen = "qwen-token-plan-individual/qwen3-coder";
const deepseek = "qwen-token-plan-individual/DeEpSeEk-v4";
const nanDeepseek = "nan/deepseek-v4-flash";
const nanGlm = "nan/glm5.3-flash";
const nanQwen = "nan/qwen4-max";
const nanDeepseekPrimary = "nan/deepseek-v4-flash";
const deepseekDirect = "deepseek/deepseek-flash";
const primaryStdout = JSON.stringify({
  type: "message_end",
  message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 503" },
});
const fallbackStdout = JSON.stringify({
  type: "agent_end",
  messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Backup answered." }] }],
});

function processResult(stdout: string, stderr = "") {
  return { exitCode: 0, signal: null, timedOut: false, stdout, stderr, pid: 1, startedAt: new Date().toISOString() };
}

async function runWithSavedSession(
  model: string,
  fallbackModel?: string,
  onLog?: AdapterExecutionContext["onLog"],
) {
  const dir = join(home, ".pi", "paperclips");
  await mkdir(dir, { recursive: true });
  const sessionId = join(dir, "existing.jsonl");
  const history = `${JSON.stringify({ type: "session", id: "existing", cwd: home })}\n`;
  await writeFile(sessionId, history);
  vi.mocked(ensurePiModelConfiguredAndAvailable).mockResolvedValueOnce(
    (fallbackModel ? [model, fallbackModel] : [model]).map((id) => ({ id, label: id })),
  );
  runChildProcess.mockResolvedValueOnce(processResult(primaryStdout, "primary stderr"));
  runChildProcess.mockResolvedValueOnce(processResult(fallbackStdout));
  const logs: Array<[string, string]> = [];
  const ctx: AdapterExecutionContext = {
    runId: "pi-fallback-policy-test",
    agent: { id: "agent-1", companyId: "company-1", name: "Pi", adapterType: "pi_local", adapterConfig: {} },
    runtime: { sessionId, sessionParams: { sessionId, cwd: home }, sessionDisplayId: sessionId, taskKey: null },
    config: { command: "pi", cwd: home, model, ...(fallbackModel ? { fallbackModel } : {}) },
    context: {},
    onLog: async (stream, chunk) => {
      logs.push([stream, chunk]);
      await onLog?.(stream, chunk);
    },
  };
  const result = await execute(ctx);
  expect(await readFile(sessionId, "utf8")).toBe(history);
  return { result, logs, sessionId };
}

function expectPrimaryFailure(result: Awaited<ReturnType<typeof execute>>, model: string, sessionId: string) {
  expect(result).toMatchObject({ exitCode: 1, errorMessage: "HTTP 503", model, sessionId, clearSession: false });
  expect(result.resultJson).toEqual({ stdout: primaryStdout, stderr: "primary stderr" });
  expect(runChildProcess).toHaveBeenCalledTimes(1);
  expect(copyPiSession).not.toHaveBeenCalled();
}

function policyWarnings(logs: Array<[string, string]>) {
  return logs.filter(([stream, chunk]) => stream === "stderr" && /\bfallback policy\b/i.test(chunk)).map(([, chunk]) => chunk);
}

describe("fork Pi fallback policy", () => {
  beforeEach(() => {
    runChildProcess.mockReset();
    vi.mocked(ensurePiModelConfiguredAndAvailable).mockReset();
    vi.mocked(copyPiSession).mockClear();
  });
  afterAll(async () => { await rm(home, { recursive: true, force: true }); });

  it.each([
    [qwen, nanDeepseek],
    [qwen, nanGlm],
    [deepseek, nanGlm],
    [nanQwen, deepseekDirect],
    [nanDeepseekPrimary, deepseekDirect],
    ["openai-codex/gpt-6.3-astra", deepseekDirect],
  ])(
    "allows %s to fall back to %s", async (model, fallbackModel) => {
      const { result, logs } = await runWithSavedSession(model, fallbackModel);
      expect(runChildProcess).toHaveBeenCalledTimes(2);
      const [primaryArgs, fallbackArgs] = runChildProcess.mock.calls.map((call) => call[2]);
      const [primaryProvider, primaryId] = model.split("/");
      const [fallbackProvider, fallbackId] = fallbackModel.split("/");
      expect(primaryArgs[primaryArgs.indexOf("--provider") + 1]).toBe(primaryProvider);
      expect(primaryArgs[primaryArgs.indexOf("--model") + 1]).toBe(primaryId);
      expect(fallbackArgs[fallbackArgs.indexOf("--provider") + 1]).toBe(fallbackProvider);
      expect(fallbackArgs[fallbackArgs.indexOf("--model") + 1]).toBe(fallbackId);
      expect(copyPiSession).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        exitCode: 0, errorMessage: null, summary: "Backup answered.", model: fallbackModel,
        resultJson: { stdout: fallbackStdout, stderr: "", fallbackUsed: { from: model, to: fallbackModel, reason: "provider_unavailable" } },
      });
      expect(policyWarnings(logs)).toEqual([]);
    },
  );

  it.each([
    ["openai-codex/gpt-5.4", nanDeepseek],
    [qwen, "nan/deepseek-v4-pro"],
    [qwen, "other/glm5.3-flash"],
    [deepseek, nanDeepseek],
    [nanQwen, "deepseek/deepseek-v4-pro"],
    [nanQwen, nanGlm],
    [qwen, deepseekDirect],
    ["openai-codex/gpt-5.4", nanGlm],
    ["openai-codex/gpt-5.4", "deepseek/deepseek-v4-pro"],
  ])("rejects %s → %s without taking a snapshot or retrying", async (model, fallbackModel) => {
    const { result, logs, sessionId } = await runWithSavedSession(model, fallbackModel);
    expectPrimaryFailure(result, model, sessionId);
    const warnings = policyWarnings(logs);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(model);
    expect(warnings[0]).toContain(fallbackModel);
  });

  it("runs the primary without a rejected fallback even if the policy warning cannot be logged", async () => {
    const model = "openai-codex/gpt-5.4";
    const { result, logs, sessionId } = await runWithSavedSession(model, nanDeepseek, async (stream, chunk) => {
      if (stream === "stderr" && /\bfallback policy\b/i.test(chunk)) throw new Error("log sink unavailable");
    });

    expectPrimaryFailure(result, model, sessionId);
    expect(policyWarnings(logs)).toEqual([expect.stringContaining(`${model} → ${nanDeepseek}`)]);
  });

  it("leaves a primary failure without a configured fallback untouched and silent", async () => {
    const model = "openai-codex/gpt-5.4";
    const { result, logs, sessionId } = await runWithSavedSession(model);
    expectPrimaryFailure(result, model, sessionId);
    expect(policyWarnings(logs)).toEqual([]);
  });
});
