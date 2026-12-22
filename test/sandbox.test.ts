import { assert, beforeEach, expect, test, vi } from "vitest";
import type { GitHubEventContext } from "eve/channels/github";
import { eventPosition, unexpected } from "./fixtures.js";

function githubContext(react: GitHubEventContext["thread"]["react"]): GitHubEventContext {
  const repository = { id: 123, fullName: "Acme/App", name: "App", owner: "Acme", private: false };

  return {
    conversation: { kind: "pull_request", issueNumber: 7, pullRequestNumber: 7 },
    repository,
    github: { installationId: 99, repository, request: unexpected },
    thread: { kind: "pull_request", post: unexpected, react },
    state: {
      baseRef: null,
      baseSha: null,
      checkoutPath: null,
      conversationKind: "pull_request",
      defaultBranch: null,
      headRef: null,
      headSha: "head",
      installationId: 99,
      issueNumber: 7,
      owner: "Acme",
      pullRequestNumber: 7,
      repo: "App",
      repositoryId: 123,
      reviewCommentId: null,
      reviewThreadRootCommentId: null,
      triggeringCommentId: null,
      triggeringUserLogin: null,
    },
  };
}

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
  const channel = githubContext(react);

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
