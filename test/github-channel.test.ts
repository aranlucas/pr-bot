import { createHmac } from "node:crypto";
import { assert, beforeEach, describe, test, vi } from "vitest";
import type { ChannelSendOptions, RouteHandlerArgs } from "eve/channels";
import type { GitHubChannelState, GitHubConversationKind } from "eve/channels/github";
import initialChannel, { githubEvents } from "../agent/channels/github.js";
import { eventPosition, githubContext, receipt, tokenReply, unexpected } from "./fixtures.js";

let channel = initialChannel;

interface Delivery {
  readonly address: string;
  readonly options: ChannelSendOptions<GitHubChannelState>;
}

interface CompletionCase {
  kind: GitHubConversationKind;
  message: string;
  posted: boolean;
}

const repository = { id: 123, full_name: "Acme/App", name: "App", owner: { login: "Acme" } };

const changedFile = {
  filename: "app.ts",
  status: "modified",
  additions: 1,
  deletions: 1,
  patch: "@@ -1 +1 @@\n-export const enabled = false;\n+export const enabled = true;",
};

const envelope = {
  repository,
  installation: { id: 99 },
  sender: { id: 10, login: "author", type: "User" },
};

/** A mention comment; `null` omits `author_association`, which the trust gate reads. */
function mention(body: string, association: string | null = "OWNER") {
  return {
    id: 1,
    body,
    user: envelope.sender,
    ...(association !== null && { author_association: association }),
  };
}

function prMentionEvent(association: string | null, text = "@aranlucas-pr-bot review") {
  return JSON.stringify({
    ...envelope,
    action: "created",
    issue: {
      number: 7,
      pull_request: { url: "https://api.github.com/repos/Acme/App/pulls/7" },
    },
    comment: mention(text, association),
  });
}

const submittedReview = {
  id: 1,
  body: "",
  user: { login: "patchling-pr[bot]" },
  commit_id: "head",
  state: "APPROVED",
  submitted_at: "2026-10-23T00:00:00Z",
};

/** The payload fields the trust gate reads: a member's PR from a branch in this repository. */
const trusted = {
  author_association: "OWNER",
  user: envelope.sender,
  head: { sha: "head", repo: { id: repository.id } },
  base: { sha: "base", repo: { id: repository.id } },
};

interface AuthorChanges {
  author_association?: string;
  user?: typeof envelope.sender | null;
  head?: { sha: string; repo: { id: number } | null };
}

function automaticEvent(changes: AuthorChanges = {}, sender = envelope.sender) {
  return JSON.stringify({
    ...envelope,
    sender,
    action: "synchronize",
    pull_request: {
      number: 7,
      state: "open",
      merged: false,
      draft: false,
      labels: [],
      ...trusted,
      ...changes,
    },
  });
}

test.each([
  {
    kind: "pull_request",
    message: "The PR was already merged. I finish the turn silently.",
    posted: false,
  },
  {
    kind: "review_thread",
    message: "The PR was already merged. I finish the turn silently.",
    posted: false,
  },
  { kind: "issue", message: "Here is the requested explanation.", posted: true },
] satisfies CompletionCase[])(
  "assistant completion on $kind: $message",
  async ({ kind, message, posted }) => {
    const post = vi.fn().mockResolvedValue({ id: 1 });

    const context = githubContext(kind, { post });

    const completed = githubEvents["content.completed"];
    assert.isDefined(completed);

    await completed(
      {
        type: "content.completed",
        data: { partId: "part", kind: "text", phase: "reply", value: message },
      },
      {
        ...eventPosition,
        channel: context,
        session: {
          id: "session",
          auth: { current: null, initiator: null },
          turn: { id: "turn", sequence: 1 },
        },
        getSandbox: unexpected,
      },
    );

    assert.deepEqual(post.mock.calls, posted ? [[message]] : []);
  },
);

function fixture() {
  const deliveries: Delivery[] = [];
  const pending: Promise<unknown>[] = [];

  const args: RouteHandlerArgs<GitHubChannelState> = {
    from: (address) => ({
      create: unexpected,
      send: (_message, options) => {
        deliveries.push({ address, options });

        return Promise.resolve(receipt);
      },
      respond: unexpected,
      cancel: unexpected,
      compact: unexpected,
      clear: unexpected,
      reset: unexpected,
      end: unexpected,
    }),
    resolveSession: unexpected,
    attachSession: unexpected,
    to: unexpected,
    params: {},
    waitUntil: (task) => {
      pending.push(task);
    },
    requestIp: null,
    describe: unexpected,
    listSkillFiles: unexpected,
    readSkill: unexpected,
    invokeTool: unexpected,
    experimental: { subscriptions: { emit: unexpected } },
  };

  const route =
    channel.routes.find((candidate) => candidate.transport !== "websocket") ?? unexpected();

  async function dispatch(name: string, body: string, secret = "secret") {
    const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

    const response = await route.handler(
      new Request("https://example.com/eve/v1/github", {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          "x-github-event": name,
          "x-github-delivery": "delivery",
          "x-hub-signature-256": signature,
        },
      }),
      args,
    );

    await Promise.all(pending);

    return response;
  }

  return { dispatch, deliveries };
}

/**
 * Replaces the /reviews reply, and the inline comments of each review in it;
 * the returned spy counts reads of the list.
 */
function stubReviews(reviews: unknown[], comments: unknown[] = []) {
  const fetch = vi.mocked(globalThis.fetch).getMockImplementation();
  assert.ok(fetch);
  const read = vi.fn();
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());

    if (/\/reviews\/\d+\/comments$/u.test(url.pathname)) {
      return Promise.resolve(Response.json(comments));
    }

    if (!url.pathname.endsWith("/reviews")) {
      return fetch(input, init);
    }

    read();

    return Promise.resolve(Response.json(reviews));
  });

  return read;
}

describe("native GitHub webhook integration", () => {
  beforeEach(async () => {
    vi.resetModules();
    channel = (await import("../agent/channels/github.js")).default;
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;

      switch (path) {
        case "/app":
          return Promise.resolve(Response.json({ id: 5335315, slug: "patchling-pr" }));
        case "/app/installations/99/access_tokens":
          return Promise.resolve(tokenReply("installation-token"));
        case "/repos/Acme/App/pulls/7":
          return Promise.resolve(
            Response.json({
              number: 7,
              title: "Fix",
              state: "open",
              merged: false,
              draft: false,
              labels: [],
              head: { sha: "head" },
              base: { sha: "base" },
            }),
          );
        case "/repos/Acme/App/pulls/7/files":
          return Promise.resolve(Response.json([changedFile]));
        case "/repos/Acme/App/pulls/7/reviews":
          return Promise.resolve(Response.json([]));
        case "/repos/Acme/App/compare/base...head":
          return Promise.resolve(Response.json({ files: [changedFile] }));
        default:
          throw new Error(`Unexpected GitHub API request: ${path}`);
      }
    });
  });

  test("a signed PR webhook needs the right key and a trusted author, and one review per head", async () => {
    const f = fixture();
    const fetch = vi.mocked(globalThis.fetch).getMockImplementation();
    assert.ok(fetch);
    // This App and its review login differ from the shared fixture's.
    let reviewed = false;
    let head = "head";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const { pathname } = new URL(input instanceof Request ? input.url : input.toString());

      if (pathname === "/app") {
        return Response.json({ id: 5335315, slug: "fixture-pr" });
      }

      if (pathname.endsWith("/reviews")) {
        return Response.json(
          reviewed
            ? [
                {
                  ...submittedReview,
                  user: { login: "fixture-pr[bot]" },
                  state: "COMMENTED",
                  body: "Reviewed.",
                },
              ]
            : [],
        );
      }

      const response = await fetch(input, init);

      return pathname.endsWith("/pulls/7")
        ? Response.json({ ...(await response.json()), head: { sha: head } })
        : response;
    });

    const body = automaticEvent();

    assert.strictEqual((await f.dispatch("pull_request", body, "forged")).status, 401);
    assert.lengthOf(f.deliveries, 0);

    const stranger = automaticEvent({ author_association: "NONE" });
    assert.strictEqual((await f.dispatch("pull_request", stranger)).status, 200);
    assert.lengthOf(f.deliveries, 0);

    assert.strictEqual((await f.dispatch("pull_request", body)).status, 200);
    assert.lengthOf(f.deliveries, 1);
    assert.strictEqual(f.deliveries[0].address, "repo:123:pull:7");
    assert.strictEqual(f.deliveries[0].options.auth?.attributes?.installation_id, "99");
    assert.ok(
      f.deliveries[0].options.context?.some((entry) => entry.includes("+export const enabled")),
    );

    // The App's own COMMENTED review at this head suppresses a replay.
    reviewed = true;
    assert.strictEqual((await f.dispatch("pull_request", body)).status, 200);
    assert.lengthOf(f.deliveries, 1);

    // With the review cleared, only the stale head can stop the unchanged body.
    reviewed = false;
    head = "next-head";
    assert.strictEqual((await f.dispatch("pull_request", body)).status, 200);
    assert.lengthOf(f.deliveries, 1);
  });

  test("completed check runs and check suites do not start a turn", async () => {
    const f = fixture();

    const check = {
      id: 1,
      head_sha: "head",
      status: "completed",
      conclusion: "success",
      app: { id: 2, slug: "github-actions" },
      pull_requests: [{ number: 7 }],
    };

    const responses = await Promise.all(
      ["check_run", "check_suite"].map((event) =>
        f.dispatch(event, JSON.stringify({ ...envelope, action: "completed", [event]: check })),
      ),
    );

    assert.deepEqual(
      responses.map((response) => response.status),
      [200, 200],
    );
    assert.strictEqual(f.deliveries.length, 0);
  });

  test("submitted bot change requests suppress automatic review for the same head", async () => {
    const f = fixture();
    stubReviews([{ ...submittedReview, state: "CHANGES_REQUESTED" }]);

    const response = await f.dispatch("pull_request", automaticEvent());

    assert.strictEqual(response.status, 200);
    assert.lengthOf(f.deliveries, 0);
  });

  test.each([
    { ...submittedReview, commit_id: "old-head" },
    { ...submittedReview, user: { login: "human" } },
    { ...submittedReview, user: { login: "aranlucas-pr-bot[bot]" } },
    { ...submittedReview, user: null },
    { ...submittedReview, state: "PENDING", submitted_at: null },
    { ...submittedReview, state: "DISMISSED" },
  ])("an unrelated or unsubmitted review still permits an automatic review: %j", async (review) => {
    const f = fixture();
    stubReviews([review]);

    await f.dispatch("pull_request", automaticEvent());

    assert.lengthOf(f.deliveries, 1);
  });

  // GitHub wraps every reply in a review of the current head, with no body.
  const threadReply = { ...submittedReview, state: "COMMENTED" };

  test("the bot's reply in a thread does not count as its review of the head", async () => {
    const f = fixture();
    stubReviews([threadReply], [{ id: 12, in_reply_to_id: 10 }]);

    await f.dispatch("pull_request", automaticEvent());

    assert.lengthOf(f.deliveries, 1);
  });

  test.each([
    { name: "a summary", review: { ...threadReply, body: "Reviewed." }, comments: [] },
    { name: "only inline findings", review: threadReply, comments: [{ id: 12 }] },
  ])("a bot review with $name counts as its review of the head", async ({ review, comments }) => {
    const f = fixture();
    stubReviews([review], comments);

    await f.dispatch("pull_request", automaticEvent());

    assert.lengthOf(f.deliveries, 0);
  });

  test("duplicate detection reads subsequent pages and uses the signed installation", async () => {
    const f = fixture();
    const fetch = vi.mocked(globalThis.fetch).getMockImplementation();
    assert.ok(fetch);
    const pages: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());

      if (url.pathname.endsWith("/reviews")) {
        assert.strictEqual(
          new Headers(init?.headers).get("authorization"),
          "token installation-token",
        );
        assert.strictEqual(url.searchParams.get("per_page"), "100");
        const page = url.searchParams.get("page") ?? "";
        pages.push(page);

        return Promise.resolve(
          Response.json(
            page === "1"
              ? Array.from({ length: 100 }, () => ({ ...submittedReview, commit_id: "old-head" }))
              : [submittedReview],
            page === "1"
              ? {
                  headers: {
                    link: '<https://api.github.com/repos/Acme/App/pulls/7/reviews?per_page=100&page=2>; rel="next"',
                  },
                }
              : {},
          ),
        );
      }

      return fetch(input, init);
    });

    await f.dispatch("pull_request", automaticEvent());

    assert.deepEqual(pages, ["1", "2"]);
    assert.lengthOf(f.deliveries, 0);
  });

  test.each([
    { head: { sha: "new-head" } },
    { state: "closed" },
    { merged: true },
    { draft: true },
    { labels: [{ name: "PR-Bot:Paused" }] },
  ])("a stale automatic event cannot start a review: %j", async (changes) => {
    const f = fixture();
    const fetch = vi.mocked(globalThis.fetch).getMockImplementation();
    assert.ok(fetch);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const response = await fetch(input, init);

      return url.pathname.endsWith("/pulls/7")
        ? Response.json({ ...(await response.json()), ...changes })
        : response;
    });

    await f.dispatch("pull_request", automaticEvent());

    assert.lengthOf(f.deliveries, 0);
  });

  test.each([
    "PR read failed",
    "review read failed",
    "malformed reviews",
    "App read failed",
    "malformed App",
  ])(
    "automatic review is skipped when duplicate detection cannot be verified: %s",
    async (condition) => {
      const f = fixture();
      const fetch = vi.mocked(globalThis.fetch).getMockImplementation();
      assert.ok(fetch);
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());

        if (
          (condition === "App read failed" && url.pathname === "/app") ||
          (condition === "PR read failed" && url.pathname.endsWith("/pulls/7")) ||
          (condition === "review read failed" && url.pathname.endsWith("/reviews"))
        ) {
          return Promise.resolve(Response.json({ message: "Not found" }, { status: 404 }));
        }

        if (condition === "malformed App" && url.pathname === "/app") {
          return Promise.resolve(Response.json({ id: 5335315, slug: "" }));
        }

        if (condition === "malformed reviews" && url.pathname.endsWith("/reviews")) {
          return Promise.resolve(Response.json({ error: "Unexpected response" }));
        }

        return fetch(input, init);
      });

      const response = await f.dispatch("pull_request", automaticEvent());

      assert.strictEqual(response.status, 200);
      assert.lengthOf(f.deliveries, 0);
    },
  );

  test("an explicit review request can reassess a head with a completed bot review", async () => {
    const f = fixture();
    const reviewRead = stubReviews([submittedReview]);

    await f.dispatch("pull_request", automaticEvent());
    assert.lengthOf(f.deliveries, 0);
    await f.dispatch("issue_comment", prMentionEvent("OWNER", "@aranlucas-pr-bot review again"));

    assert.lengthOf(f.deliveries, 1);
    assert.strictEqual(reviewRead.mock.calls.length, 1);
  });

  test.each(["opened", "reopened", "ready_for_review"])(
    "reviews an open PR on %s",
    async (action) => {
      const f = fixture();

      const response = await f.dispatch(
        "pull_request",
        JSON.stringify({
          ...envelope,
          action,
          pull_request: {
            number: 7,
            state: "open",
            merged: false,
            draft: false,
            labels: [],
            ...trusted,
          },
        }),
      );

      assert.strictEqual(response.status, 200);
      assert.strictEqual(f.deliveries.length, 1);
      assert.strictEqual(f.deliveries[0].address, "repo:123:pull:7");
      assert.strictEqual(f.deliveries[0].options.auth?.authenticator, "github-webhook");
      assert.strictEqual(f.deliveries[0].options.auth?.attributes?.installation_id, "99");
      assert.strictEqual(f.deliveries[0].options.state?.installationId, 99);
      assert.ok(
        f.deliveries[0].options.context?.some((entry) =>
          entry.includes(`Automatic review: ${action}, event head head`),
        ),
      );
      assert.ok(
        f.deliveries[0].options.context?.some(
          (entry) =>
            entry.includes(changedFile.filename) && entry.includes("+export const enabled = true;"),
        ),
      );
    },
  );

  test.each([
    { action: "synchronize", state: "open", merged: false, draft: true, labels: [] },
    { action: "reopened", state: "closed", merged: false, draft: false, labels: [] },
    {
      action: "synchronize",
      state: "open",
      merged: false,
      draft: false,
      labels: [{ name: "PR-Bot:Paused" }],
    },
    { action: "labeled", state: "open", merged: false, draft: false, labels: [] },
  ])(
    "does not automatically review $action with state=$state, merged=$merged, draft=$draft, labels=$labels",
    async ({ action, ...pr }) => {
      const f = fixture();

      const response = await f.dispatch(
        "pull_request",
        JSON.stringify({
          ...envelope,
          action,
          pull_request: { number: 7, ...trusted, ...pr },
        }),
      );

      assert.strictEqual(response.status, 200);
      assert.strictEqual(f.deliveries.length, 0);
    },
  );

  const dependabot = { id: 49699333, login: "dependabot[bot]", type: "Bot" };
  const fork = { sha: "head", repo: { id: 456 } };

  test.each([
    { name: "a collaborator's branch", changes: { author_association: "COLLABORATOR" } },
    { name: "a member's own fork", changes: { author_association: "MEMBER", head: fork } },
    {
      name: "Dependabot's branch",
      changes: { author_association: "NONE", user: dependabot },
      sender: dependabot,
    },
  ])("an automatic review starts for $name", async ({ changes, sender }) => {
    const f = fixture();

    await f.dispatch("pull_request", automaticEvent(changes, sender));

    assert.lengthOf(f.deliveries, 1);
  });

  test.each([
    { name: "a stranger", changes: { author_association: "NONE" } },
    { name: "a past contributor", changes: { author_association: "CONTRIBUTOR" } },
    { name: "a missing association", changes: { author_association: undefined } },
    { name: "a missing author", changes: { user: null } },
    {
      name: "someone else's push to the fork behind an owner's PR",
      changes: { head: fork },
      sender: { id: 11, login: "fork-owner", type: "User" },
    },
    { name: "a deleted fork", changes: { head: { sha: "head", repo: null } } },
    {
      name: "a bot named like Dependabot with another account ID",
      changes: { author_association: "NONE", user: { ...dependabot, id: 5 } },
    },
    {
      name: "Dependabot's account ID on a user account",
      changes: { author_association: "NONE", user: { ...dependabot, type: "User" } },
    },
    {
      name: "Dependabot content served from a fork",
      changes: { author_association: "NONE", user: dependabot, head: fork },
      sender: dependabot,
    },
  ])("no automatic review or GitHub read for $name", async ({ changes, sender }) => {
    const f = fixture();

    const response = await f.dispatch("pull_request", automaticEvent(changes, sender));

    assert.strictEqual(response.status, 200);
    assert.lengthOf(f.deliveries, 0);
    assert.lengthOf(vi.mocked(globalThis.fetch).mock.calls, 0);
  });

  test("a GitHub failure while checking the PR for a mention is reported, not dropped silently", async () => {
    const f = fixture();
    const fetch = vi.mocked(globalThis.fetch).getMockImplementation();
    assert.ok(fetch);
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());

      return url.pathname.endsWith("/pulls/7")
        ? Promise.resolve(Response.json({ message: "Not found" }, { status: 404 }))
        : fetch(input, init);
    });

    await f.dispatch("issue_comment", prMentionEvent("OWNER"));

    assert.lengthOf(f.deliveries, 0);
    assert.isAbove(diagnostic.mock.calls.length, 0);
  });

  test("a mention cannot start a review on a draft PR", async () => {
    const f = fixture();
    const fetch = vi.mocked(globalThis.fetch).getMockImplementation();
    assert.ok(fetch);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const response = await fetch(input, init);

      return url.pathname.endsWith("/pulls/7")
        ? Response.json({ ...(await response.json()), draft: true })
        : response;
    });

    const response = await f.dispatch("issue_comment", prMentionEvent("OWNER"));

    assert.strictEqual(response.status, 200);
    assert.lengthOf(f.deliveries, 0);
  });

  test("quoting an earlier mention does not run it again", async () => {
    const f = fixture();
    const quote = "> @aranlucas-pr-bot pause reviews";

    await f.dispatch("issue_comment", prMentionEvent("OWNER", `${quote}\n\nNo need, merged soon.`));
    assert.lengthOf(f.deliveries, 0);

    await f.dispatch(
      "issue_comment",
      prMentionEvent("OWNER", `${quote}\n\n@aranlucas-pr-bot resume reviews`),
    );
    assert.lengthOf(f.deliveries, 1);
  });

  test("a mention can request a review on a paused PR", async () => {
    const f = fixture();

    const response = await f.dispatch(
      "issue_comment",
      JSON.stringify({
        ...envelope,
        action: "created",
        issue: {
          number: 7,
          state: "open",
          labels: [{ name: "pr-bot:paused" }],
          pull_request: { url: "https://api.github.com/repos/Acme/App/pulls/7" },
        },
        comment: mention("@aranlucas-pr-bot review only"),
      }),
    );

    assert.strictEqual(response.status, 200);
    assert.strictEqual(f.deliveries.length, 1);
    assert.strictEqual(f.deliveries[0].address, "repo:123:pull:7");
    assert.ok(
      f.deliveries[0].options.context?.some(
        (entry) =>
          entry.includes(changedFile.filename) && entry.includes("+export const enabled = true;"),
      ),
    );
  });

  test("an inline mention follows the original finding's review thread", async () => {
    const f = fixture();

    const response = await f.dispatch(
      "pull_request_review_comment",
      JSON.stringify({
        ...envelope,
        action: "created",
        pull_request: { number: 7, head: { sha: "head" }, base: { sha: "base" } },
        comment: {
          ...mention("@aranlucas-pr-bot explain this finding"),
          id: 12,
          in_reply_to_id: 10,
          path: "app.ts",
        },
      }),
    );

    assert.strictEqual(response.status, 200);
    assert.strictEqual(f.deliveries.length, 1);
    assert.strictEqual(f.deliveries[0].address, "repo:123:pull:7:review-comment:10");
    assert.strictEqual(
      f.deliveries[0].options.auth?.attributes?.conversation_kind,
      "review_thread",
    );
  });

  test.each(["OWNER", "MEMBER", "COLLABORATOR"])(
    "a mention from an %s starts a turn",
    async (association) => {
      const f = fixture();

      await f.dispatch("issue_comment", prMentionEvent(association));

      assert.lengthOf(f.deliveries, 1);
      assert.strictEqual(f.deliveries[0].address, "repo:123:pull:7");
    },
  );

  test.each(["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "NONE", "MANNEQUIN", null])(
    "a mention from author association %s starts no turn and reads nothing",
    async (association) => {
      const f = fixture();

      const issueMention = await f.dispatch("issue_comment", prMentionEvent(association));

      const threadMention = await f.dispatch(
        "pull_request_review_comment",
        JSON.stringify({
          ...envelope,
          action: "created",
          pull_request: { number: 7, head: { sha: "head" }, base: { sha: "base" } },
          comment: {
            ...mention("@aranlucas-pr-bot fix this finding", association),
            id: 12,
            in_reply_to_id: 10,
            path: "app.ts",
          },
        }),
      );

      assert.deepEqual([issueMention.status, threadMention.status], [200, 200]);
      assert.lengthOf(f.deliveries, 0);
      assert.lengthOf(vi.mocked(globalThis.fetch).mock.calls, 0);
    },
  );
});
