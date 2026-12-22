import {
  defineInstrumentation,
  type InstrumentationContext,
  type InstrumentationEvent,
} from "eve/instrumentation";
import { z } from "zod";
import {
  closeSentry,
  flushSentry,
  reportableErrorCode,
  reportRuntimeFailure,
  setupSentry,
} from "@/sentry";

type RuntimeEvent = InstrumentationEvent<
  | "session.started"
  | "session.ended"
  | "turn.started"
  | "turn.settled"
  | "delivery.consumed"
  | "delivery.settled"
  | "model.started"
  | "model.retried"
  | "model.settled"
  | "model.call.started"
  | "model.call.settled"
  | "call.requested"
  | "call.settled"
  | "interaction.opened"
  | "interaction.settled"
>;

const operationState = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("model"),
    startedAtMs: z.number(),
    model: z.string(),
    provider: z.string(),
  }),
  z.object({ kind: z.literal("tool"), startedAtMs: z.number(), tool: z.string() }),
]);

// Pick named fields only. Events can also carry prompts, tool inputs, outputs,
// and error messages, none of which may reach a log line or Sentry.
function eventDetails(event: RuntimeEvent, ctx: InstrumentationContext) {
  const started = operationState.safeParse(ctx.state.get()).data;
  const durationMs = started ? Date.now() - started.startedAtMs : undefined;

  switch (event.type) {
    case "session.started":
      return { channel: event.channelKind, traceId: event.traceSeed?.traceId };
    case "delivery.consumed":
      return {
        channel: event.delivery?.channelKind,
        deliveryId: event.deliveryId,
        requestId: event.delivery?.requestId,
      };
    case "delivery.settled":
      return { deliveryId: event.deliveryId, outcome: event.outcome };
    case "model.call.started":
      ctx.state.set({
        kind: "model",
        startedAtMs: Date.now(),
        model: event.model.modelId,
        provider: event.model.provider,
      });

      return { model: event.model.modelId, provider: event.model.provider };
    case "model.call.settled":
      return {
        durationMs,
        outcome: event.outcome,
        ...(started?.kind === "model" && { model: started.model, provider: started.provider }),
        ...(event.outcome === "failed" && { errorCode: event.errorType }),
        ...(event.outcome === "completed" && {
          finishReason: event.finishReason,
          responseModelId: event.responseModelId,
          responseId: event.responseId,
          usage: {
            inputTokens: event.usage.inputTokens,
            outputTokens: event.usage.outputTokens,
            cacheReadTokens: event.usage.inputTokenDetails?.cacheReadTokens,
            cacheWriteTokens: event.usage.inputTokenDetails?.cacheWriteTokens,
            costUsd: event.usage.costUsd,
          },
        }),
      };
    case "call.requested":
      ctx.state.set({
        kind: "tool",
        startedAtMs: event.startedAtMs ?? Date.now(),
        tool: invoked(event),
      });

      return { tool: invoked(event), callId: event.callId, kind: event.capability.kind };
    case "call.settled":
      return {
        tool: started?.kind === "tool" ? started.tool : undefined,
        durationMs: event.durationMs ?? durationMs,
        outcome: event.outcome,
        // Eve reads GitHub Tools' own code, such as `github_tools.FORBIDDEN`.
        errorCode: event.errorCode,
      };
    case "interaction.opened":
      return { inputKind: event.kind, requestId: event.interactionId };
    case "interaction.settled":
      return { inputKind: event.kind, requestId: event.interactionId, outcome: event.outcome };
    case "model.retried":
      return { outcome: "failed", errorCode: event.errorCode };
    case "session.ended":
    case "turn.settled":
    case "model.settled":
      return { outcome: event.outcome, errorCode: event.errorCode };
    case "turn.started":
    case "model.started":
      return {};
  }
}

/**
 * What a call invokes. A skill's or subagent's name is whatever the model typed,
 * before eve looks it up, so only a tool's own name is reported.
 */
function invoked({ capability, toolName }: InstrumentationEvent<"call.requested">): string {
  if (capability.kind !== "tool") {
    return capability.kind;
  }

  return /^[\w-]{1,64}$/u.test(toolName) ? toolName : "unknown";
}

function logEvent(event: RuntimeEvent, ctx: InstrumentationContext): void {
  const record = {
    source: "pr-bot.runtime",
    event: event.type,
    operationId: event.idempotencyKey,
    ...("scope" in event
      ? {
          sessionId: event.scope.sessionId,
          turnId: event.scope.turnId,
          runId: event.scope.runId,
          attempt: event.scope.attempt,
        }
      : { sessionId: event.sessionId, ...("turnId" in event && { turnId: event.turnId }) }),
  };

  const details = eventDetails(event, ctx);

  const errorCode = reportableErrorCode.parse(
    "errorCode" in details ? details.errorCode : undefined,
  );

  const metadata = { ...record, ...details, errorCode };

  // A denied call is `rejected`, and `reportRuntimeFailure` labels it a policy denial.
  if (
    errorCode === "TOOL_EXECUTION_DENIED" ||
    ("outcome" in details && details.outcome === "failed") ||
    ("finishReason" in details && details.finishReason === "error")
  ) {
    reportRuntimeFailure(metadata);
  } else {
    process.stdout.write(`${JSON.stringify({ ...metadata, level: "info" })}\n`);
  }
}

export default defineInstrumentation({
  setup: setupSentry,
  flush: flushSentry,
  shutdown: closeSentry,
  tracePolicy: () => ({ emit: true, recordInputs: false, recordOutputs: false }),
  events: {
    "session.started": logEvent,
    "session.ended": logEvent,
    "turn.started": logEvent,
    "turn.settled": logEvent,
    "delivery.consumed": logEvent,
    "delivery.settled": logEvent,
    "model.started": logEvent,
    "model.retried": logEvent,
    "model.settled": logEvent,
    "model.call.started": logEvent,
    "model.call.settled": logEvent,
    "call.requested": logEvent,
    "call.settled": logEvent,
    "interaction.opened": logEvent,
    "interaction.settled": logEvent,
  },
});
