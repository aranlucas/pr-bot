import { github } from "@github-tools/eve-extension/tools";
import { emptySessionView } from "eve/events";
import type { Delivery } from "eve/sessions";
import type { ToolContext, ToolDefinition } from "eve/tools";
import { z } from "zod";

export function unexpected(): never {
  throw new Error("Unexpected fixture operation");
}

/** The parts of eve's contexts that no agent code under test may touch. */
export const unusedToolContext = {
  getSandbox: unexpected,
  getToken: unexpected,
  requireAuth: unexpected,
  to: unexpected,
  emitData: unexpected,
  channel: { kind: "channel:github", metadata: {} },
  messages: [],
} satisfies Partial<ToolContext>;

export const eventPosition = {
  position: { line: 0, index: 0 },
  view: emptySessionView(),
  waitUntil: unexpected,
};

/** What eve returns once a channel has handed it a message. */
export const receipt: Delivery = {
  sessionId: "session",
  deliveryId: "delivery",
  stream: unexpected,
  result: unexpected,
};

const dynamic: unique symbol = Symbol.for("eve.dynamic");

type Mounted = Record<string, ToolDefinition>;

interface Resolution extends Pick<ToolContext, "session"> {
  turn: null;
  messages: () => Promise<never[]>;
  memo: () => never;
}

interface DynamicTools {
  [dynamic]: (ctx: Resolution) => Promise<Mounted>;
}

const dynamicTools = z.custom<DynamicTools>((value) => value instanceof Object && dynamic in value);

/**
 * The tools `agent/extensions/github.ts` mounts. eve resolves them before each
 * model call and exports no test helper for it, so read its registered symbol.
 */
export function mountedTools(session: ToolContext["session"]): Promise<Mounted> {
  return dynamicTools.parse(github)[dynamic]({
    session,
    turn: null,
    messages: () => Promise.resolve([]),
    memo: unexpected,
  });
}
