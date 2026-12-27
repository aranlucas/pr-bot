import { assert, beforeEach, expect, test, vi } from "vitest";
import type { GitHubEventContext } from "eve/channels/github";
import { eventPosition, githubContext, unexpected } from "./fixtures.js";

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("SANDBOX_ENABLED", "");
});

test.each([
  { value: undefined, enabled: false },
  { value: "false", enabled: false },
  { value: "true", enabled: true },
])("sandbox configuration for SANDBOX_ENABLED=$value", async ({ value, enabled }) => {
  vi.stubEnv("SANDBOX_ENABLED", value);

  const { env } = await import("../agent/lib/env.js");
  const { default: agent } = await import("../agent/agent.js");
  const { githubEvents } = await import("../agent/channels/github.js");

  assert.strictEqual(env.SANDBOX_ENABLED, enabled);
  assert.strictEqual(agent.defaultTools, enabled);
  // Omitting the override preserves Eve's native checkout when enabled.
  assert.strictEqual("turn.started" in githubEvents, !enabled);
});

test("skipping validation cannot enable sandbox from a raw true string", async () => {
  vi.stubEnv("SKIP_ENV_VALIDATION", "1");
  vi.stubEnv("SANDBOX_ENABLED", "true");
  vi.stubEnv("FREELLM_MODEL", "auto");

  const { default: agent } = await import("../agent/agent.js");
  const { githubEvents } = await import("../agent/channels/github.js");

  assert.strictEqual(agent.defaultTools, false);
  assert.isFunction(githubEvents["turn.started"]);
});

test.each(["1", "FALSE"])("rejects ambiguous SANDBOX_ENABLED=%s", async (value) => {
  vi.stubEnv("SANDBOX_ENABLED", value);
  vi.spyOn(console, "error").mockImplementation(() => {});

  await expect(import("../agent/lib/env.js")).rejects.toThrow("Invalid environment variables");
});

test("disabled sandbox attempts a reaction and proceeds if GitHub rejects it", async () => {
  const react = vi
    .fn<GitHubEventContext["thread"]["react"]>()
    .mockRejectedValue(new Error("GitHub unavailable"));

  const { githubEvents } = await import("../agent/channels/github.js");

  const start = githubEvents["turn.started"];
  assert.isDefined(start);
  const channel = githubContext("pull_request", { react });

  // `getSandbox` throws, so this also proves the override skips the checkout.
  await start(
    {
      type: "turn.started",
      data: { turnId: "turn", cause: { deliveryId: "delivery" }, follows: null },
    },
    {
      ...eventPosition,
      channel,
      session: {
        id: "session",
        auth: { current: null, initiator: null },
        turn: { id: "turn", sequence: 1 },
      },
      getSandbox: unexpected,
    },
  );

  assert.deepEqual(react.mock.calls, [["eyes"]]);
  assert.strictEqual(channel.state.checkoutPath, null);
});

test("importing the GitHub and FreeLLM modules works when validation is skipped without credentials", async () => {
  vi.stubEnv("SKIP_ENV_VALIDATION", "1");
  vi.stubEnv("GITHUB_APP_ID", "");
  vi.stubEnv("FREELLM_API_BASE_URL", "");
  vi.resetModules();

  await expect(import("../agent/lib/github.js")).resolves.toBeDefined();
  const { default: connection } = await import("../agent/connections/freellm.js");

  expect(JSON.stringify(connection)).toContain("/mcp");
});
