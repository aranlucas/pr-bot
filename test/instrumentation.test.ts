import { readdirSync } from "node:fs";
import { assert, afterEach, test, vi } from "vitest";
import type {
  InstrumentationContext,
  InstrumentationEvent,
  InstrumentationScope,
} from "eve/instrumentation";
import instrumentation from "../agent/instrumentation/runtime.js";

const scope: InstrumentationScope = {
  sessionId: "review-session",
  rootSessionId: "review-session",
  turnId: "turn-1",
  runId: "run-3",
  attempt: 0,
};

type State = ReturnType<InstrumentationContext["state"]["get"]>;

function context(initial?: State): InstrumentationContext {
  let value = initial;

  return {
    state: {
      get: () => value,
      set: (next) => {
        value = next;
      },
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

test("model calls report latency and usage without logging prompt or response content", async () => {
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const ctx = context();

  vi.useFakeTimers();
  vi.setSystemTime(1_000);

  await instrumentation.events?.["model.call.started"]?.(
    {
      type: "model.call.started",
      idempotencyKey: "model-3",
      scope,
      model: { modelId: "auto", provider: "freellmapi" },
      input: { messages: ["secret prompt"] },
    },
    ctx,
  );

  vi.setSystemTime(76_000);

  await instrumentation.events?.["model.call.settled"]?.(
    {
      type: "model.call.settled",
      outcome: "completed",
      idempotencyKey: "model-3",
      scope,
      finishReason: "tool-calls",
      responseModelId: "served-model",
      responseId: "provider-response-1",
      usage: { inputTokens: 20_000, outputTokens: 200 },
      content: [{ type: "text", text: "secret response" }],
    },
    context(ctx.state.get()),
  );

  assert.strictEqual(output.mock.calls.length, 2);
  const lines = output.mock.calls.map(([line]) => String(line));

  assert.include(lines[0], '"model":"auto"');
  assert.include(lines[1], '"sessionId":"review-session"');
  assert.include(lines[1], '"operationId":"model-3"');
  assert.include(lines[1], '"durationMs":75000');
  assert.include(lines[1], '"finishReason":"tool-calls"');
  assert.include(lines[1], '"inputTokens":20000');
  assert.include(lines[1], '"responseModelId":"served-model"');
  assert.include(lines[1], '"responseId":"provider-response-1"');
  assert.notInclude(lines.join(""), "secret");
});

test("a completed stream with an error finish reason is logged as a failure", async () => {
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const errors = vi.spyOn(process.stderr, "write").mockReturnValue(true);

  await instrumentation.events?.["model.call.settled"]?.(
    {
      type: "model.call.settled",
      outcome: "completed",
      idempotencyKey: "failed-stream",
      scope,
      finishReason: "error",
      usage: {},
      content: [{ type: "text", text: "secret partial response" }],
    },
    context(),
  );

  assert.strictEqual(errors.mock.calls.length, 1);
  assert.strictEqual(output.mock.calls.length, 0);
  const line = String(errors.mock.calls[0][0]);

  assert.include(line, '"finishReason":"error"');
  assert.include(line, '"sessionId":"review-session"');
  assert.notInclude(line, "secret");
});

test("failed model attempts retain model identity after worker replacement without error content", async () => {
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const errors = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const ctx = context();

  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  await instrumentation.events?.["model.call.started"]?.(
    {
      type: "model.call.started",
      idempotencyKey: "failed-model",
      scope,
      model: { modelId: "auto", provider: "freellmapi.chat" },
    },
    ctx,
  );

  vi.setSystemTime(91_000);
  await instrumentation.events?.["model.call.settled"]?.(
    {
      type: "model.call.settled",
      outcome: "failed",
      errorType: "ModelStreamStalledError",
      idempotencyKey: "failed-model",
      scope,
      error: new Error("secret upstream headers"),
    },
    context(ctx.state.get()),
  );

  const line = String(errors.mock.calls[0][0]);
  assert.include(line, '"model":"auto"');
  assert.include(line, '"provider":"freellmapi.chat"');
  assert.include(line, '"durationMs":90000');
  assert.include(line, '"level":"warning"');
  assert.include(line, '"failureKind":"attempt_failure"');
  assert.include(line, '"errorCode":"ModelStreamStalledError"');
  assert.notInclude(line, "secret");
});

const commentCall: Pick<InstrumentationEvent<"call.requested">, "capability" | "toolName"> = {
  capability: { kind: "tool", name: "github__addPullRequestComment" },
  toolName: "github__addPullRequestComment",
};

// One call, settled on a different worker from the one that started it.
async function settleTool(
  settled: Pick<InstrumentationEvent<"call.settled">, "outcome" | "errorCode" | "output" | "error">,
  requested = commentCall,
) {
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const errors = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const ctx = context();

  vi.useFakeTimers();
  vi.setSystemTime(1_000);

  await instrumentation.events?.["call.requested"]?.(
    {
      type: "call.requested",
      idempotencyKey: "tool-4",
      callId: "call-4",
      scope,
      ...requested,
      frameworkTool: false,
      input: { body: "secret review", token: "secret token" },
    },
    ctx,
  );

  vi.setSystemTime(4_000);

  await instrumentation.events?.["call.settled"]?.(
    { type: "call.settled", idempotencyKey: "tool-4", scope, ...settled },
    context(ctx.state.get()),
  );

  return { output: output.mock.calls.join(""), errors: errors.mock.calls.join("") };
}

test("a failed GitHub call reports its tool, code and latency without upstream content", async () => {
  const { output, errors } = await settleTool({
    outcome: "failed",
    errorCode: "github_tools.FORBIDDEN",
    error: new Error("secret token from upstream"),
  });

  assert.include(errors, '"tool":"github__addPullRequestComment"');
  assert.include(errors, '"durationMs":3000');
  assert.include(errors, '"errorCode":"github_tools.FORBIDDEN"');
  assert.include(errors, '"level":"warning"');
  assert.notInclude(output + errors, "secret");
});

test.each(["secret text a tool threw", "SECRET_TOKEN_VALUE", "github_tools.SECRET"])(
  "the upstream error code %j is withheld whatever the call's outcome",
  async (errorCode) => {
    const failed = await settleTool({ outcome: "failed", errorCode });
    const interrupted = await settleTool({ outcome: "interrupted", errorCode });

    assert.include(failed.errors, '"errorCode":"UNKNOWN"');
    assert.include(interrupted.output, '"errorCode":"UNKNOWN"');
    assert.notMatch(JSON.stringify([failed, interrupted]), /secret/iu);
  },
);

test("a skill name the model typed is not reported", async () => {
  const { output, errors } = await settleTool(
    { outcome: "failed", errorCode: "TOOL_FAILED" },
    { capability: { kind: "skill", name: "secret-skill" }, toolName: "secret-skill" },
  );

  assert.include(output, '"tool":"skill"');
  assert.include(errors, '"tool":"skill"');
  assert.notInclude(output + errors, "secret");
});

test("a tool name that does not exist is not reported", async () => {
  // Eve reports the model's name for it, with an ordinary tool's capability.
  const { output, errors } = await settleTool(
    { outcome: "failed", errorCode: "ACTION_RESULT_FAILED" },
    { capability: { kind: "tool", name: "secretTool" }, toolName: "secretTool" },
  );

  assert.include(output, '"tool":"unknown"');
  assert.include(errors, '"tool":"unknown"');
  assert.notInclude(output + errors, "secret");
});

test.each(readdirSync(new URL("../agent/tools", import.meta.url)))(
  "a call to the tool in %s is reported by name",
  async (file) => {
    const toolName = file.replace(/\.ts$/u, "");

    const { output } = await settleTool(
      { outcome: "completed" },
      { capability: { kind: "tool", name: toolName }, toolName },
    );

    assert.include(output, `"tool":"${toolName}"`);
  },
);

test("a policy denial and a successful call are not failures", async () => {
  const denied = await settleTool({
    outcome: "rejected",
    errorCode: "TOOL_EXECUTION_DENIED",
    error: "secret denial reason",
  });

  const completed = await settleTool({ outcome: "completed", output: { body: "secret output" } });

  assert.strictEqual(denied.errors + completed.errors, "");
  assert.include(denied.output, '"errorCode":"TOOL_EXECUTION_DENIED"');
  assert.include(denied.output, '"failureKind":"policy_denial"');
  assert.include(completed.output, '"outcome":"completed"');
  assert.notInclude(denied.output + completed.output, "secret");
});

test("a failed turn is an error that keeps its code but not its message", async () => {
  const errors = vi.spyOn(process.stderr, "write").mockReturnValue(true);

  await instrumentation.events?.["turn.settled"]?.(
    {
      type: "turn.settled",
      idempotencyKey: "turn-1",
      sessionId: scope.sessionId,
      turnId: "turn-1",
      outcome: "failed",
      errorCode: "MODEL_CALL_FAILED",
      error: new Error("secret error text"),
    },
    context(),
  );

  const line = String(errors.mock.calls[0][0]);
  assert.include(line, '"errorCode":"MODEL_CALL_FAILED"');
  assert.include(line, '"level":"error"');
  assert.include(line, '"turnId":"turn-1"');
  assert.notInclude(line, "secret");
});

test("a spent budget is visible without exposing the question", async () => {
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);

  await instrumentation.events?.["interaction.opened"]?.(
    {
      type: "interaction.opened",
      idempotencyKey: "input-1",
      scope,
      kind: "budget",
      interactionId: "request-1",
      request: { prompt: "secret question" },
    },
    context(),
  );

  const line = String(output.mock.calls[0][0]);
  assert.include(line, '"inputKind":"budget"');
  assert.notInclude(line, "secret");
});

test("runtime log policy excludes content for every audience", () => {
  for (const audience of ["public", "private", "unknown"] as const) {
    assert.deepEqual(
      instrumentation.tracePolicy?.({
        agentName: "pr-bot",
        audience,
        channel: { kind: "channel:github" },
        environment: "production",
        principalType: "app",
      }),
      { emit: true, recordInputs: false, recordOutputs: false },
    );
  }
});
