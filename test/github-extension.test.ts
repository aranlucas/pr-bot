import { assert, expect, test, vi } from "vitest";
import { getCurrentAuth, type SessionAuthContext } from "eve/context";
import type * as EveContext from "eve/context";
import type { ToolContext } from "eve/tools";
import { GITHUB_WRITE_TOOLS } from "@github-tools/sdk";
import { z } from "zod";
import githubMount from "../agent/extensions/github.js";
import { mountedTools, unusedToolContext } from "./fixtures.js";

// oxlint-disable-next-line anti-slop/no-module-mocking -- eve sets the running session internally and exports no test helper; e2e/compiled-turn covers the real one.
vi.mock("eve/context", async (importOriginal) => ({
  ...(await importOriginal<typeof EveContext>()),
  getCurrentAuth: vi.fn(),
}));

const signed: SessionAuthContext = {
  authenticator: "github-webhook",
  principalId: "github:10",
  principalType: "user",
  attributes: {
    repository: "acme/app",
    conversation_kind: "pull_request",
    pull_request_number: "42",
    installation_id: "99",
    repository_id: "123",
  },
};

const ctx: ToolContext = {
  session: {
    id: "session",
    turn: { id: "turn", sequence: 1 },
    auth: { current: signed, initiator: null },
  },
  ...unusedToolContext,
  abortSignal: new AbortController().signal,
  callId: "call",
  toolName: "github__addPullRequestComment",
};

const writes = [
  "addLabels",
  "addPullRequestComment",
  "createLabel",
  "createOrUpdateFile",
  "deletePullRequestComment",
  "removeLabel",
  "replyToReviewComment",
  "requestReviewers",
  "updatePullRequestComment",
];

test("the mounted writes are exactly the ones a policy gates", async () => {
  assert.ok(githubMount);
  const tools = await mountedTools(ctx.session);

  // Merging, reviewing, creating or deleting branches, editing PRs, resolving
  // threads, and setting commit statuses are withheld or gated separately. A new
  // SDK write tool must not appear here without a policy.
  assert.deepEqual(
    Object.keys(tools)
      .filter((name) => Object.hasOwn(GITHUB_WRITE_TOOLS, name))
      .toSorted(),
    writes,
  );

  // The call names another repository, so every policy must refuse it.
  const context = { ...ctx, toolInput: { owner: "acme", repo: "other" } };

  await Promise.all(
    writes.map(async (name) => {
      const approval = tools[name].approval;
      assert.ok(approval);
      const policy = "request" in approval ? approval.request : approval;
      assert.deepInclude(await policy(context), { type: "denied" }, name);
    }),
  );
});

test("the mounted extension publishes replies and pause controls through the GitHub App", async () => {
  const calls: string[] = [];
  const tokenRequests: unknown[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
    calls.push(`${init?.method ?? "GET"} ${path}`);
    const authorization = new Headers(init?.headers).get("authorization");

    if (path === "/app/installations/99/access_tokens") {
      assert.ok(authorization?.startsWith("bearer ey"));
      tokenRequests.push(JSON.parse(z.string().parse(init?.body)));

      return Promise.resolve(
        Response.json({
          token: "installation-token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          permissions: {},
          repository_selection: "all",
        }),
      );
    }

    assert.strictEqual(authorization, "token installation-token");

    if (path === "/repos/acme/app/pulls/42/comments/101/replies") {
      assert.deepEqual(JSON.parse(z.string().parse(init?.body)), {
        body: "Verified fixed at head-sha.",
      });

      return Promise.resolve(Response.json({ id: 102, user: { login: "pr-bot[bot]" } }));
    }

    if (path === "/repos/acme/app/issues/42/labels") {
      assert.deepEqual(JSON.parse(z.string().parse(init?.body)), { labels: ["pr-bot:paused"] });

      return Promise.resolve(Response.json([{ name: "bug" }, { name: "pr-bot:paused" }]));
    }

    if (path === "/repos/acme/app/issues/42/labels/pr-bot%3Apaused") {
      assert.strictEqual(init?.method, "DELETE");

      return Promise.resolve(Response.json([{ name: "bug" }]));
    }

    if (path === "/repos/acme/app/issues/42/comments") {
      assert.deepEqual(JSON.parse(z.string().parse(init?.body)), {
        body: "No concrete defects found.",
      });

      return Promise.resolve(
        Response.json({
          id: 1,
          html_url: "https://github.com/acme/app/pull/42#issuecomment-1",
          body: "No concrete defects found.",
          user: { login: "pr-bot[bot]" },
        }),
      );
    }

    if (path === "/repos/acme/app/issues/43/comments") {
      return Promise.resolve(Response.json({ message: "Not Found" }, { status: 404 }));
    }

    throw new Error(`Unexpected API path: ${path}`);
  });

  vi.mocked(getCurrentAuth).mockReturnValue(signed);

  const tools = await mountedTools(ctx.session);

  const input = { owner: "acme", repo: "app", pullNumber: 42 };

  const reply = await tools.replyToReviewComment.execute(
    { ...input, commentId: 101, body: "Verified fixed at head-sha." },
    { ...ctx, toolName: "github__replyToReviewComment" },
  );

  assert.strictEqual(z.object({ id: z.number() }).parse(reply).id, 102);

  await tools.addLabels.execute(
    { owner: input.owner, repo: input.repo, issueNumber: 42, labels: ["pr-bot:paused"] },
    { ...ctx, toolName: "github__addLabels" },
  );
  await tools.removeLabel.execute(
    { owner: input.owner, repo: input.repo, issueNumber: 42, label: "pr-bot:paused" },
    { ...ctx, toolName: "github__removeLabel" },
  );

  const comment = await tools.addPullRequestComment.execute(
    { ...input, body: "No concrete defects found." },
    ctx,
  );

  assert.strictEqual(z.object({ id: z.number() }).parse(comment).id, 1);

  const summary = z
    .object({ type: z.literal("text"), value: z.string() })
    .parse(await tools.addPullRequestComment.toModelOutput?.(comment));

  assert.include(summary.value, "https://github.com/acme/app/pull/42#issuecomment-1");
  assert.include(summary.value, "updatePullRequestComment");
  assert.include(summary.value, "commentId 1");

  // A failed post throws, so eve never tells the model it was published.
  await expect(
    Promise.resolve(
      tools.addPullRequestComment.execute?.(
        { ...input, pullNumber: 43, body: "No concrete defects found." },
        ctx,
      ),
    ),
  ).rejects.toThrow("github_tools.NOT_FOUND");

  assert.ok(calls.includes("POST /repos/acme/app/issues/42/comments"));
  assert.ok(!calls.includes("PUT /repos/acme/app/pulls/42/merge"));
  assert.ok(!calls.some((call) => call.includes("/repos/") && !call.includes("/repos/acme/app/")));
  // Write tools get write permissions, for that repository alone.
  assert.isNotEmpty(tokenRequests);

  for (const request of tokenRequests) {
    assert.deepEqual(request, {
      repository_ids: [123],
      permissions: {
        metadata: "read",
        contents: "write",
        issues: "write",
        pull_requests: "write",
        checks: "read",
        statuses: "read",
      },
    });
  }
}, 15_000);
