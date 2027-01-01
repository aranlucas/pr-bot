import { assert, beforeEach, expect, test, vi } from "vitest";
import type { ToolContext } from "eve/tools";
import type { ApprovalContext } from "eve/tools/approval";
import { z } from "zod";
import type {
  assessmentInput,
  mergeAssessment as MergeAssessment,
} from "../agent/lib/merge-assessment.js";
import type RecordAssessment from "../agent/tools/record-merge-assessment.js";
import type EnableAutoMerge from "../agent/tools/enable-auto-merge.js";
import type DisableAutoMerge from "../agent/tools/disable-auto-merge.js";
import type PublishReview from "../agent/tools/publish-pull-request-review.js";
import type MergeReviewedPullRequest from "../agent/tools/merge-reviewed-pull-request.js";
import type { approveMerge as ApproveMerge } from "../agent/lib/merge-policy.js";
import { signedAuth, tokenReply, unusedToolContext } from "./fixtures.js";

let mergeAssessment: typeof MergeAssessment;

let recordAssessment: typeof RecordAssessment;

let enableAutoMerge: typeof EnableAutoMerge;

let disableAutoMerge: typeof DisableAutoMerge;

let mergeReviewedPullRequest: typeof MergeReviewedPullRequest;

let publishReview: typeof PublishReview;

let approveMerge: typeof ApproveMerge;

const sha = "a".repeat(40);

const target = { owner: "policy", repo: "app", pullNumber: 42 };

const input = { ...target, mergeMethod: "squash" as const };

const assessment = {
  headSha: sha,
  coverage: "complete",
  unresolvedFindings: false,
  reversibility: "reversible",
  blastRadius: "localized",
  verification: "sufficient",
  reviewOnly: false,
  rationale: "Documentation correction with no runtime effects; all changed files reviewed.",
} satisfies z.infer<typeof assessmentInput>;

/** Any request but a read, a GraphQL query, or minting a token. */
function isWrite(call: string): boolean {
  return !/^(GET|QUERY) /u.test(call) && call !== "POST /app/installations/99/access_tokens";
}

const graphqlOperation = z.object({ query: z.string() });

/** GraphQL sends reads as POST too, so name queries apart from mutations. */
function verb(path: string, init?: RequestInit): string {
  const method = init?.method ?? "GET";

  if (path !== "/graphql") {
    return method;
  }

  const { query } = graphqlOperation.parse(JSON.parse(z.string().parse(init?.body)));

  return query.trimStart().startsWith("query ") ? "QUERY" : method;
}

const ctx: ToolContext = {
  session: {
    id: "session",
    turn: { id: "turn", sequence: 1 },
    auth: {
      initiator: null,
      current: signedAuth({ repository: "policy/app", installationId: "99" }),
    },
  },
  ...unusedToolContext,
  abortSignal: new AbortController().signal,
  callId: "call",
  toolName: "record-merge-assessment",
};

let stored: ReturnType<typeof mergeAssessment.get>;

const fixturePr = z.object({
  number: z.number(),
  state: z.string(),
  merged: z.boolean(),
  draft: z.boolean(),
  mergeable: z.boolean().nullable(),
  head: z.object({
    ref: z.string(),
    sha: z.string(),
    repo: z.object({ full_name: z.string() }).nullable(),
  }),
  base: z.object({ ref: z.string() }),
});

const fixtureData = z.object({
  pr: fixturePr,
  finalPr: fixturePr,
  labels: z.array(z.string()),
  reviews: z.array(
    z.object({
      id: z.number(),
      state: z.string(),
      body: z.string(),
      user: z.object({ login: z.string() }),
    }),
  ),
  checkRuns: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
    }),
  ),
  checkTotal: z.number(),
  statuses: z.array(z.object({ context: z.string(), state: z.string() })),
  statusTotal: z.number(),
  statusState: z.string(),
  commits: z.array(
    z.object({
      sha: z.string(),
      commit: z.object({ author: z.object({ name: z.string() }) }),
      author: z.object({ login: z.string() }),
    }),
  ),
  commitTotal: z.number(),
  failPath: z.string(),
  appSlug: z.string().default("patchling-pr"),
});

interface ParentComment {
  id: string;
}

/** A bot review as the queue query returns it; `replyTo` marks the review GitHub makes for a reply. */
function botReview(state: string, body: string, replyTo: ParentComment | null = null) {
  return { state, body, commit: { oid: sha }, comments: { nodes: [{ replyTo }] } };
}

const threadReply = botReview("COMMENTED", "", { id: "PRRC_1" });

beforeEach(async () => {
  vi.resetModules();
  mergeReviewedPullRequest = (await import("../agent/tools/merge-reviewed-pull-request.js"))
    .default;
  publishReview = (await import("../agent/tools/publish-pull-request-review.js")).default;
  approveMerge = (await import("../agent/lib/merge-policy.js")).approveMerge;
  mergeAssessment = (await import("../agent/lib/merge-assessment.js")).mergeAssessment;
  recordAssessment = (await import("../agent/tools/record-merge-assessment.js")).default;
  enableAutoMerge = (await import("../agent/tools/enable-auto-merge.js")).default;
  disableAutoMerge = (await import("../agent/tools/disable-auto-merge.js")).default;
  stored = null;
  // The durable state boundary is supplied by Eve in production.
  vi.spyOn(mergeAssessment, "get").mockImplementation(() => stored);
  vi.spyOn(mergeAssessment, "update").mockImplementation((update) => {
    stored = update(stored);
  });
});

function fixture() {
  const calls: string[] = [];

  const pr = {
    number: 42,
    state: "open",
    merged: false,
    draft: false,
    mergeable: true,
    head: { ref: "feature", sha, repo: { full_name: "policy/app" } },
    base: { ref: "main" },
  };

  const data = fixtureData.parse({
    pr,
    finalPr: pr,
    labels: [],
    reviews: [],
    checkRuns: [{ id: 1, name: "test", status: "completed", conclusion: "success" }],
    checkTotal: 1,
    statuses: [],
    statusTotal: 0,
    statusState: "pending",
    commits: [{ sha, commit: { author: { name: "Developer" } }, author: { login: "developer" } }],
    commitTotal: 1,
    failPath: "",
  });

  const queuedPr = {
    id: "PR_42",
    headRefOid: sha,
    state: "OPEN",
    isDraft: false,
    mergeStateStatus: "BLOCKED",
    baseRefName: "main",
    reviews: { nodes: [botReview("APPROVED", "")] },
    baseRef: {
      branchProtectionRule: {
        requiresApprovingReviews: true,
        dismissesStaleReviews: true,
        requiredApprovingReviewCount: 1,
      },
    },
  };

  const queueState = { repository: { autoMergeAllowed: true, pullRequest: queuedPr } };

  const cancellation = z
    .object({
      autoMergeRequest: z.object({ enabledAt: z.string() }).nullable(),
    })
    .parse({ autoMergeRequest: { enabledAt: "2026-10-23T00:00:00Z" } });

  const mutations: unknown[] = [];
  let queueError = false;
  let onRequest: ((call: string) => void) | undefined;
  let mergeOnEnable = false;
  let reads = 0;
  let mergeHead = sha;
  let mergeReply: Response | Error | null = null;
  const mergeBodies: unknown[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation((request, init) => {
    const url = new URL(request instanceof Request ? request.url : request.toString());
    const path = url.pathname;
    const method = init?.method ?? "GET";
    calls.push(`${verb(path, init)} ${path}`);
    onRequest?.(`${verb(path, init)} ${path}`);
    const authorization = new Headers(init?.headers).get("authorization");

    if (path === "/app") {
      assert.ok(authorization?.startsWith("bearer ey"));

      return Promise.resolve(
        path === data.failPath
          ? Response.json({ message: "Not found" }, { status: 404 })
          : Response.json({ id: 5335315, slug: data.appSlug }),
      );
    }

    if (path === "/app/installations/99/access_tokens") {
      assert.ok(authorization?.startsWith("bearer ey"));

      // Every token is scoped to the one repository; only writes may write.
      const scope = z
        .object({
          repository_ids: z.tuple([z.literal(123)]),
          permissions: z.object({ contents: z.enum(["read", "write"]) }),
        })
        .parse(JSON.parse(z.string().parse(init?.body)));

      return Promise.resolve(tokenReply(`policy-${scope.permissions.contents}-token`));
    }

    assert.strictEqual(
      authorization,
      method === "GET" ? "token policy-read-token" : "token policy-write-token",
    );

    if (path === data.failPath) {
      return Promise.resolve(Response.json({ message: "Not Found" }, { status: 404 }));
    }

    if (path === "/repos/policy/app/pulls/42") {
      reads += 1;

      return Promise.resolve(Response.json(reads === 1 ? data.pr : data.finalPr));
    }

    if (path === "/repos/policy/app/issues/42") {
      return Promise.resolve(Response.json({ labels: data.labels }));
    }

    if (path === "/repos/policy/app/pulls/42/reviews" && method === "POST") {
      assert.deepInclude(JSON.parse(z.string().parse(init?.body)), {
        event: "APPROVE",
        commit_id: sha,
      });

      return Promise.resolve(Response.json({ id: 100, state: "APPROVED", commit_id: sha }));
    }

    if (path === "/graphql") {
      const body = z
        .object({
          query: z.string(),
          variables: z.object({ input: z.unknown().optional(), botLogin: z.string().optional() }),
        })
        .parse(JSON.parse(z.string().parse(init?.body)));

      if (body.query.includes("mutation EnableAutoMerge")) {
        mutations.push(body.variables.input);

        return Promise.resolve(
          Response.json(
            queueError
              ? { errors: [{ message: "Head changed", type: "UNPROCESSABLE" }] }
              : {
                  data: {
                    enablePullRequestAutoMerge: {
                      pullRequest: {
                        merged: mergeOnEnable,
                        autoMergeRequest: mergeOnEnable ? null : { mergeMethod: "SQUASH" },
                      },
                    },
                  },
                },
          ),
        );
      }

      if (body.query.includes("query AutoMergeCancellation")) {
        return Promise.resolve(
          Response.json({
            data: { repository: { pullRequest: { id: "PR_42", ...cancellation } } },
          }),
        );
      }

      if (body.query.includes("mutation DisableAutoMerge")) {
        mutations.push(body.variables.input);

        return Promise.resolve(
          Response.json(
            queueError
              ? { errors: [{ message: "Cancellation failed", type: "UNPROCESSABLE" }] }
              : {
                  data: {
                    disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } },
                  },
                },
          ),
        );
      }

      assert.include(body.query, "query AutoMergeReadiness");
      assert.strictEqual(body.variables.botLogin, "patchling-pr[bot]");

      // GitHub returns only as many reviews as the query asks for.
      const last = Number(/reviews\(last: (\d+)/u.exec(body.query)?.[1]);
      const { pullRequest } = queueState.repository;
      const reviews = { nodes: pullRequest.reviews.nodes.slice(-last) };

      return Promise.resolve(
        Response.json({
          data: {
            repository: { ...queueState.repository, pullRequest: { ...pullRequest, reviews } },
          },
        }),
      );
    }

    if (path === "/repos/policy/app/pulls/42/reviews") {
      return Promise.resolve(Response.json(data.reviews));
    }

    if (path.startsWith("/repos/policy/app/commits/") && path.endsWith("/check-runs")) {
      return Promise.resolve(
        Response.json({ total_count: data.checkTotal, check_runs: data.checkRuns }),
      );
    }

    if (path.startsWith("/repos/policy/app/commits/") && path.endsWith("/status")) {
      return Promise.resolve(
        Response.json({
          state: data.statusState,
          total_count: data.statusTotal,
          statuses: data.statuses,
        }),
      );
    }

    if (/^\/repos\/policy\/app\/compare\/[a-z]+\.\.\.(a{40}|b{40})$/u.test(path)) {
      return Promise.resolve(
        Response.json({ total_commits: data.commitTotal, commits: data.commits }),
      );
    }

    if (path === "/repos/policy/app/pulls/42/merge") {
      assert.strictEqual(method, "PUT");
      const body: unknown = JSON.parse(z.string().parse(init?.body));
      mergeBodies.push(body);
      assert.deepEqual(body, { sha, merge_method: "squash" });
      assert.strictEqual(init?.signal, ctx.abortSignal);

      if (mergeHead !== sha) {
        return Promise.resolve(Response.json({ message: "Head changed" }, { status: 409 }));
      }

      if (mergeReply instanceof Error) {
        return Promise.reject(mergeReply);
      }

      return Promise.resolve(
        mergeReply ?? Response.json({ merged: true, sha: "merged", message: "Merged" }),
      );
    }

    throw new Error(`Unexpected request: ${method} ${url}`);
  });

  return {
    data,
    calls,
    queueState,
    cancellation,
    mutations,
    mergeBodies,
    onRequest(listener: (call: string) => void) {
      onRequest = listener;
    },
    pushBeforeMerge() {
      mergeHead = "b".repeat(40);
    },
    replyToMerge(reply: Response | Error) {
      mergeReply = reply;
    },
    mergeResult() {
      return mergeReviewedPullRequest.execute(input, {
        ...ctx,
        toolName: "merge-reviewed-pull-request",
      });
    },
    cancel() {
      return disableAutoMerge.execute({}, { ...ctx, toolName: "disable-auto-merge" });
    },
    completeQueueImmediately() {
      mergeOnEnable = true;
    },
    failQueue() {
      queueError = true;
    },
    queue() {
      return enableAutoMerge.execute({}, { ...ctx, toolName: "enable-auto-merge" });
    },
    approve() {
      return publishReview.execute(
        { ...target, event: "APPROVE", body: "No concrete defects found." },
        { ...ctx, toolName: "publish-pull-request-review" },
      );
    },
    async merge(overrides: Partial<ApprovalContext> = {}) {
      // Keep the malformed tool-input cases at the shared policy's untyped boundary.
      if (overrides.toolInput !== undefined) {
        return approveMerge({ ...ctx, toolInput: input, ...overrides });
      }

      const result = await mergeReviewedPullRequest.execute(input, {
        ...ctx,
        ...overrides,
        toolName: "merge-reviewed-pull-request",
      });

      return "type" in result ? result : "not-applicable";
    },
  };
}

test("a recorded, complete review allows the reviewed-head squash merge after fresh GitHub checks", async () => {
  const f = fixture();

  const result = z
    .object({ status: z.string(), reasons: z.array(z.string()) })
    .parse(await recordAssessment.execute({ ...assessment }, ctx));

  assert.strictEqual(result.status, "eligible");
  assert.deepEqual(result.reasons, []);
  assert.strictEqual(await f.merge(), "not-applicable");
  assert.strictEqual(f.calls.at(-1), "PUT /repos/policy/app/pulls/42/merge");
  assert.strictEqual(f.calls.filter((call) => call === "GET /repos/policy/app/pulls/42").length, 2);
});

test.each([
  {
    change: { unresolvedFindings: true },
    status: "human_review_required",
    reason: "unresolved_findings",
  },
  { change: { reviewOnly: true }, status: "human_review_required", reason: "review_only" },
  {
    change: { reversibility: "irreversible" },
    status: "human_review_required",
    reason: "irreversible",
  },
  { change: { reversibility: "uncertain" }, status: "human_review_required", reason: "uncertain" },
  {
    change: { blastRadius: "broad" },
    status: "human_review_required",
    reason: "blast_radius_broad",
  },
  {
    change: { blastRadius: "uncertain" },
    status: "human_review_required",
    reason: "blast_radius_uncertain",
  },
  {
    change: { coverage: "incomplete" },
    status: "waiting_for_evidence",
    reason: "incomplete_coverage",
  },
  {
    change: { verification: "missing" },
    status: "waiting_for_evidence",
    reason: "missing_verification",
  },
] as const)("$reason prevents automatic merging", async ({ change, status, reason }) => {
  const f = fixture();

  const result = z
    .object({ status: z.string(), reasons: z.array(z.string()) })
    .parse(await recordAssessment.execute({ ...assessment, ...change }, ctx));

  assert.strictEqual(result.status, status);
  assert.include(result.reasons, reason);
  assert.deepInclude(await f.merge(), { type: "denied" });
  assert.deepEqual(f.calls, []);
});

test.each([
  {
    state: "eligible",
    change: {},
    line: `Merge assessment: eligible | head ${sha} | reasons: none | next: Publish an APPROVE review; merging still needs fresh GitHub checks.`,
  },
  {
    state: "waiting_for_evidence",
    change: { coverage: "incomplete", verification: "missing" },
    line: `Merge assessment: waiting_for_evidence | head ${sha} | reasons: incomplete_coverage, missing_verification | next: Gather the missing evidence, then reassess this head.`,
  },
  {
    state: "human_review_required",
    change: { unresolvedFindings: true, blastRadius: "broad" },
    line: `Merge assessment: human_review_required | head ${sha} | reasons: unresolved_findings, blast_radius_broad | next: A human must decide; do not merge.`,
  },
] as const)(
  "the $state assessment hands the model one exact status line",
  async ({ change, line }) => {
    const output = await recordAssessment.execute({ ...assessment, ...change }, ctx);

    if (Symbol.asyncIterator in output) {
      throw new Error("record-merge-assessment must return a plain result");
    }

    assert.deepEqual(await recordAssessment.toModelOutput?.(output), {
      type: "text",
      value: `Copy this line verbatim into the PR summary:\n${line}`,
    });
  },
);

test.each([
  "absent",
  "previous turn",
  "previous policy",
  "different PR",
  "assessment for different PR",
  "assessment for different repository",
  "different repository",
  "different strategy",
  "unsigned",
])("rejects an assessment from $0", async (condition) => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);
  assert.ok(stored);

  if (condition === "previous turn") {
    stored.turnId = "old-turn";
  }

  if (condition === "previous policy") {
    stored.policyVersion = 0;
  }

  if (condition === "absent") {
    stored = null;
  }

  if (condition === "assessment for different PR") {
    assert.ok(stored);
    stored.target = { ...target, pullNumber: 43 };
  }

  if (condition === "assessment for different repository") {
    assert.ok(stored);
    stored.target = { ...target, repo: "other" };
  }

  let overrides: Partial<ApprovalContext> = {};

  if (condition === "different PR") {
    overrides = { toolInput: { ...input, pullNumber: 43 } };
  }

  if (condition === "different repository") {
    overrides = { toolInput: { ...input, repo: "other" } };
  }

  if (condition === "different strategy") {
    overrides = { toolInput: { ...input, mergeMethod: "merge" } };
  }

  if (condition === "unsigned") {
    overrides = { session: { ...ctx.session, auth: { current: null, initiator: null } } };
  }

  assert.deepInclude(await f.merge(overrides), { type: "denied" });
  assert.deepEqual(f.calls, []);
});

test.each([
  { condition: "head changed", reason: "the head changed" },
  { condition: "closed", reason: "closed, merged, draft" },
  { condition: "merged", reason: "closed, merged, draft" },
  { condition: "draft", reason: "closed, merged, draft" },
  { condition: "conflicting", reason: "mergeability is unknown" },
  { condition: "unknown mergeability", reason: "mergeability is unknown" },
  { condition: "paused", reason: "merging is paused" },
  { condition: "incomplete reviews", reason: "review history is incomplete" },
  { condition: "pending checks", reason: "CI is pending or unsuccessful" },
  { condition: "failed checks", reason: "CI is pending or unsuccessful" },
  { condition: "incomplete checks", reason: "CI evidence is incomplete" },
  { condition: "failed status", reason: "CI is pending or unsuccessful" },
  { condition: "incomplete statuses", reason: "CI evidence is incomplete" },
  { condition: "own commit name", reason: "contains the bot's commits" },
  { condition: "own commit login", reason: "contains the bot's commits" },
  { condition: "missing commits", reason: "commit authorship evidence is incomplete" },
  { condition: "unknown author", reason: "commit authorship evidence is incomplete" },
  { condition: "read failure", reason: "GitHub readiness could not be verified" },
  { condition: "changed during checks", reason: "changed during readiness checks" },
])("fresh evidence blocks merging: $condition", async ({ condition, reason }) => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);

  if (condition === "head changed") {
    assert.ok(stored);
    stored.assessment.headSha = "b".repeat(40);
  }

  if (condition === "closed") {
    f.data.pr.state = "closed";
  }

  if (condition === "merged") {
    f.data.pr.merged = true;
  }

  if (condition === "draft") {
    f.data.pr.draft = true;
  }

  if (condition === "conflicting") {
    f.data.pr.mergeable = false;
  }

  if (condition === "unknown mergeability") {
    f.data.pr.mergeable = null;
  }

  if (condition === "paused") {
    f.data.labels = ["PR-Bot:Paused"];
  }

  if (condition === "incomplete reviews") {
    f.data.reviews = Array.from({ length: 30 }, (_, id) => ({
      id,
      state: "COMMENTED",
      body: "",
      user: { login: "reviewer" },
    }));
  }

  if (condition === "pending checks") {
    f.data.checkRuns[0].status = "in_progress";
  }

  if (condition === "failed checks") {
    f.data.checkRuns[0].conclusion = "failure";
  }

  if (condition === "incomplete checks") {
    f.data.checkTotal = 2;
  }

  if (condition === "failed status") {
    f.data.statusTotal = 1;
    f.data.statusState = "failure";
    f.data.statuses = [{ context: "ci", state: "failure" }];
  }

  if (condition === "incomplete statuses") {
    f.data.statusTotal = 1;
  }

  if (condition === "own commit name") {
    f.data.commits[0].commit.author.name = "patchling-pr[bot]";
  }

  if (condition === "own commit login") {
    f.data.commits[0].author.login = "patchling-pr[bot]";
  }

  if (condition === "missing commits") {
    f.data.commitTotal = 2;
  }

  if (condition === "unknown author") {
    f.data.commits[0].author.login = "";
    f.data.commits[0].commit.author.name = "";
  }

  if (condition === "read failure") {
    f.data.failPath = "/repos/policy/app/issues/42";
  }

  if (condition === "changed during checks") {
    f.data.finalPr = { ...f.data.pr, head: { ...f.data.pr.head, sha: "b".repeat(40) } };
  }

  const status = await f.merge();
  assert.deepInclude(status, { type: "denied" });
  assert.include(z.object({ reason: z.string() }).parse(status).reason, reason);
  assert.ok(f.calls.every((call) => !call.startsWith("PUT ")));
});

test.each(["neutral", "skipped"])(
  "permits a %s check beside a passing one without treating an absent legacy status as pending CI",
  async (conclusion) => {
    const f = fixture();
    await recordAssessment.execute({ ...assessment }, ctx);
    f.data.checkRuns.push({ id: 2, name: "optional", status: "completed", conclusion });
    f.data.checkTotal = 2;

    assert.strictEqual(await f.merge(), "not-applicable");
  },
);

test("a passing commit status is CI evidence without check runs", async () => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);
  f.data.checkRuns = [];
  f.data.checkTotal = 0;
  f.data.statuses = [{ context: "ci", state: "success" }];
  f.data.statusTotal = 1;
  f.data.statusState = "success";

  assert.strictEqual(await f.merge(), "not-applicable");
});

test.each(["no CI", "only neutral checks", "only skipped checks"])(
  "%s is not CI evidence for merging, approving, or queueing",
  async (condition) => {
    const f = fixture();
    await recordAssessment.execute({ ...assessment }, ctx);

    if (condition === "no CI") {
      f.data.checkRuns = [];
      f.data.checkTotal = 0;
    } else {
      f.data.checkRuns[0].conclusion = condition === "only neutral checks" ? "neutral" : "skipped";
    }

    const reason = "CI has no passing check";
    assert.include(z.object({ reason: z.string() }).parse(await f.merge()).reason, reason);
    assert.include(z.object({ reason: z.string() }).parse(await f.approve()).reason, reason);
    assert.include(z.object({ reason: z.string() }).parse(await f.queue()).reason, reason);
    assert.deepEqual(f.mutations, []);
    assert.deepEqual(f.calls.filter(isWrite), []);
  },
);

test.each([
  { head: "a fork", repo: { full_name: "stranger/app" } },
  { head: "a deleted fork", repo: null },
])("a head in $head is never merged, approved, or queued", async ({ repo }) => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);
  f.data.pr.head.repo = repo;
  f.data.finalPr.head.repo = repo;

  const reason = "fork heads need a human merge";
  assert.include(z.object({ reason: z.string() }).parse(await f.merge()).reason, reason);
  assert.include(z.object({ reason: z.string() }).parse(await f.approve()).reason, reason);
  assert.include(z.object({ reason: z.string() }).parse(await f.queue()).reason, reason);
  assert.deepEqual(f.mutations, []);
  assert.deepEqual(f.calls.filter(isWrite), []);
});

test("an unsigned invocation cannot record an assessment", async () => {
  await expect(
    Promise.resolve().then(() =>
      recordAssessment.execute(
        { ...assessment },
        {
          ...ctx,
          session: { ...ctx.session, auth: { current: null, initiator: null } },
        },
      ),
    ),
  ).rejects.toThrow("signed GitHub pull-request invocation is required");
  assert.isNull(stored);
});

test("a later approval clears a change request; a comment alone does not", async () => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);
  f.data.reviews = [
    { id: 1, state: "CHANGES_REQUESTED", body: "", user: { login: "reviewer" } },
    { id: 2, state: "COMMENTED", body: "", user: { login: "reviewer" } },
  ];

  const blocked = z
    .object({ type: z.literal("denied"), reason: z.string() })
    .parse(await f.merge());

  assert.include(blocked.reason, "review requests changes");
  assert.isEmpty(f.mergeBodies);
  f.data.reviews.push({ id: 3, state: "APPROVED", body: "", user: { login: "reviewer" } });
  assert.strictEqual(await f.merge(), "not-applicable");
});

test("a clean review approves and queues the assessed head while required checks are pending", async () => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);
  f.data.checkRuns[0].status = "in_progress";
  f.data.checkRuns[0].conclusion = null;
  f.data.statuses = [{ context: "build", state: "pending" }];
  f.data.statusTotal = 1;
  assert.deepInclude(await f.approve(), { id: 100, state: "APPROVED" });
  assert.include(f.calls, "POST /repos/policy/app/pulls/42/reviews");
  assert.deepInclude(await f.merge(), { type: "denied" });

  const result = z
    .object({ status: z.literal("queued"), mergeMethod: z.literal("SQUASH") })
    .parse(await f.queue());

  const endsTurn = enableAutoMerge.endsTurn;
  assert.ok(endsTurn && endsTurn !== true);
  assert.isFalse(await endsTurn(result));
  assert.deepEqual(f.mutations, [
    { pullRequestId: "PR_42", expectedHeadOid: sha, mergeMethod: "SQUASH" },
  ]);
});

test.each(["paused", "own commit", "failed CI", "head changed", "review only"])(
  "approval and queueing preserve the existing guard: %s",
  async (condition) => {
    const f = fixture();
    await recordAssessment.execute({ ...assessment, reviewOnly: condition === "review only" }, ctx);

    if (condition === "paused") {
      f.data.labels = ["pr-bot:paused"];
    }

    if (condition === "own commit") {
      f.data.commits[0].author.login = "patchling-pr[bot]";
    }

    if (condition === "failed CI") {
      f.data.checkRuns[0].conclusion = "failure";
    }

    if (condition === "head changed") {
      f.data.pr.head.sha = "new-head";
      f.data.finalPr.head.sha = "new-head";
    }

    assert.deepInclude(await f.approve(), { type: "denied" });
    assert.deepInclude(await f.queue(), { status: "blocked" });
    assert.deepEqual(f.mutations, []);
    assert.ok(f.calls.every((call) => call !== "POST /repos/policy/app/pulls/42/reviews"));
  },
);

test.each([
  "disabled",
  "stale approvals retained",
  "no required reviews",
  "unknown mergeability",
  "draft",
  "new head",
])("queueing fails closed when %s", async (condition) => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);
  const pr = f.queueState.repository.pullRequest;

  if (condition === "disabled") {
    f.queueState.repository.autoMergeAllowed = false;
  }

  if (condition === "stale approvals retained") {
    pr.baseRef.branchProtectionRule.dismissesStaleReviews = false;
  }

  if (condition === "no required reviews") {
    pr.baseRef.branchProtectionRule.requiredApprovingReviewCount = 0;
  }

  if (condition === "unknown mergeability") {
    pr.mergeStateStatus = "UNKNOWN";
  }

  if (condition === "draft") {
    pr.isDraft = true;
  }

  if (condition === "new head") {
    pr.headRefOid = "new-head";
  }

  assert.deepInclude(await f.queue(), { status: "blocked" });
  assert.deepEqual(f.mutations, []);
});

test("a queue request GitHub does not confirm is never reported as blocked", async () => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);
  f.failQueue();

  // The write may have landed, so "blocked" would tell a human to merge a PR
  // that GitHub already queued or merged.
  assert.deepInclude(await f.queue(), { status: "unconfirmed" });
  assert.lengthOf(f.mutations, 1);
});

test.each([
  { change: "the base moves before the readiness check", moveOn: "QUERY /graphql" },
  { change: "protection is removed during the check", moveOn: "GET /repos/policy/app/pulls/42" },
])("queueing uses protection for the base it checked: $change", async ({ moveOn }) => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);
  const pr = f.queueState.repository.pullRequest;
  let moved = false;

  // The head never changes, so `expectedHeadOid` alone would accept this queue.
  f.onRequest((call) => {
    if (moved || call !== moveOn) {
      return;
    }

    moved = true;

    if (moveOn.startsWith("QUERY")) {
      f.data.pr.base.ref = "unprotected";
      f.data.finalPr.base.ref = "unprotected";
    } else {
      pr.baseRef.branchProtectionRule.requiredApprovingReviewCount = 0;
    }
  });

  assert.deepInclude(await f.queue(), { status: "blocked" });
  assert.isTrue(moved);
  assert.deepEqual(f.mutations, []);
});

test("a ready approved head uses the reviewed-head merge path without enabling auto-merge", async () => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);
  f.queueState.repository.pullRequest.mergeStateStatus = "CLEAN";
  assert.deepInclude(await f.queue(), { status: "ready" });
  assert.deepEqual(f.mutations, []);
  // The merge tool owns the readiness check; "ready" must not pay for another.
  assert.notInclude(f.calls, "GET /repos/policy/app/pulls/42");
  assert.strictEqual(await f.merge(), "not-applicable");
  assert.strictEqual(f.calls.at(-1), "PUT /repos/policy/app/pulls/42/merge");
});

test.each(["pending checks", "paused"])(
  "GitHub reporting a clean merge state cannot bypass the bot's own gate: %s",
  async (condition) => {
    const f = fixture();
    await recordAssessment.execute({ ...assessment }, ctx);
    f.queueState.repository.pullRequest.mergeStateStatus = "CLEAN";

    if (condition === "pending checks") {
      f.data.checkRuns[0].status = "in_progress";
      f.data.checkRuns[0].conclusion = null;
    } else {
      f.data.labels = ["pr-bot:paused"];
    }

    await f.queue();
    assert.deepInclude(await f.merge(), { type: "denied" });
    assert.deepEqual(f.mutations, []);
    assert.deepEqual(f.mergeBodies, []);
  },
);

test("queueing requires a published approval at the assessed head", async () => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);
  f.queueState.repository.pullRequest.reviews.nodes[0].commit.oid = "older-head";
  assert.deepInclude(await f.queue(), { status: "blocked" });
  assert.deepEqual(f.mutations, []);
});

test("the bot's own thread replies after its approval do not stop queueing", async () => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);
  f.queueState.repository.pullRequest.reviews.nodes.push(threadReply, threadReply);

  assert.deepInclude(await f.queue(), { status: "queued" });
  assert.lengthOf(f.mutations, 1);
});

test.each([
  { name: "a summary", review: botReview("COMMENTED", "Found a defect.") },
  { name: "only inline findings", review: botReview("COMMENTED", "") },
  { name: "a change request", review: botReview("CHANGES_REQUESTED", "Fix this.") },
])("a later bot review with $name still stops queueing", async ({ review }) => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);
  f.queueState.repository.pullRequest.reviews.nodes.push(review, threadReply);

  assert.deepInclude(await f.queue(), { status: "blocked" });
  assert.deepEqual(f.mutations, []);
});

test("an approval cannot switch heads between its freshness and readiness checks", async () => {
  const f = fixture();
  const previous = "b".repeat(40);
  f.data.pr.head.sha = previous;
  await recordAssessment.execute({ ...assessment, headSha: previous }, ctx);

  const pending = f.approve();
  await recordAssessment.execute({ ...assessment }, ctx);

  const result = await pending;
  assert.notInclude(f.calls, "POST /repos/policy/app/pulls/42/reviews");
  assert.deepInclude(result, { type: "denied" });
});

test.each([true, false])(
  "an in-flight queue request cannot switch to a new head (reviewOnly=%s)",
  async (reviewOnly) => {
    const f = fixture();
    await recordAssessment.execute({ ...assessment }, ctx);

    // Everything GitHub reports after the call begins is the new head, already
    // approved by the bot. Only the head captured at the start can stop this.
    const pending = f.queue();
    const next = "b".repeat(40);
    await recordAssessment.execute({ ...assessment, headSha: next, reviewOnly }, ctx);
    const pr = f.queueState.repository.pullRequest;
    pr.headRefOid = next;
    pr.reviews.nodes[0].commit.oid = next;
    f.data.pr.head.sha = next;
    f.data.finalPr.head.sha = next;

    const result = await pending;
    assert.deepEqual(f.mutations, []);
    assert.deepInclude(result, { status: "blocked" });
  },
);

test("a reassessment between the approval read and the readiness check cannot queue", async () => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);
  const next = "b".repeat(40);
  const recorded = structuredClone(stored);
  assert.ok(recorded);
  let reassessed = false;

  f.onRequest((call) => {
    if (reassessed || call !== "QUERY /graphql") {
      return;
    }

    reassessed = true;
    stored = { ...recorded, assessment: { ...recorded.assessment, headSha: next } };
    f.data.pr.head.sha = next;
    f.data.finalPr.head.sha = next;
  });

  assert.deepInclude(await f.queue(), { status: "blocked" });
  assert.isTrue(reassessed);
  assert.deepEqual(f.mutations, []);
});

test.each(["unavailable", "malformed"])(
  "an %s App identity blocks approval, merging, and queueing, then recovers safely",
  async (condition) => {
    const f = fixture();
    await recordAssessment.execute({ ...assessment }, ctx);
    f.data.failPath = condition === "unavailable" ? "/app" : "";
    f.data.appSlug = condition === "malformed" ? "" : "patchling-pr";

    assert.deepInclude(await f.approve(), { type: "denied" });
    assert.deepInclude(await f.merge(), { type: "denied" });
    assert.deepInclude(await f.queue(), { status: "blocked" });
    assert.deepEqual(f.mutations, []);
    assert.ok(f.calls.every((call) => !/^(POST|PUT) \/repos\//u.test(call)));

    f.data.failPath = "";
    f.data.appSlug = "patchling-pr";
    f.data.commits[0].author.login = "PATCHLING-PR[bot]";

    const denied = z
      .object({ type: z.literal("denied"), reason: z.string() })
      .parse(await f.merge());

    assert.include(denied.reason, "contains the bot's commits");
    assert.deepInclude(await f.queue(), { status: "blocked" });
    assert.deepEqual(f.mutations, []);
  },
);

test.each([true, false])(
  "pausing cancels an existing queue idempotently (queued=%s)",
  async (queued) => {
    const f = fixture();

    if (!queued) {
      f.cancellation.autoMergeRequest = null;
    }

    assert.deepInclude(await f.cancel(), { status: "disabled" });
    assert.deepEqual(f.mutations, queued ? [{ pullRequestId: "PR_42" }] : []);
  },
);

test("failed cancellation cannot report success", async () => {
  const f = fixture();
  f.failQueue();
  assert.deepInclude(await f.cancel(), { status: "blocked" });
});

test.each(["enable", "disable"])(
  "unsigned %s auto-merge calls cannot access GitHub",
  async (operation) => {
    const tool = operation === "enable" ? enableAutoMerge : disableAutoMerge;
    const fetch = vi.spyOn(globalThis, "fetch");
    assert.deepInclude(
      await tool.execute(
        {},
        { ...ctx, session: { ...ctx.session, auth: { current: null, initiator: null } } },
      ),
      { status: "blocked" },
    );
    assert.lengthOf(fetch.mock.calls, 0);
  },
);

test("a queue request that GitHub merges immediately is reported as merged", async () => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);
  f.completeQueueImmediately();

  const result = z.object({ status: z.literal("merged") }).parse(await f.queue());
  const endsTurn = enableAutoMerge.endsTurn;
  assert.ok(endsTurn && endsTurn !== true);
  assert.isTrue(await endsTurn(result));
});

test("a push after the final readiness read prevents a merge without an unpinned retry", async () => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);
  f.pushBeforeMerge();

  await expect(f.mergeResult()).rejects.toThrow("Refresh the PR and reassess");
  assert.deepEqual(f.mergeBodies, [{ sha, merge_method: "squash" }]);
  assert.strictEqual(f.calls.filter((call) => call === "GET /repos/policy/app/pulls/42").length, 2);
});

test.each([403, 500])(
  "a failed merge with HTTP %i does not leak its body or retry",
  async (status) => {
    const f = fixture();
    await recordAssessment.execute({ ...assessment }, ctx);
    f.replyToMerge(Response.json({ message: "private repository response" }, { status }));

    await expect(f.mergeResult()).rejects.toThrow(
      "GitHub could not confirm the reviewed-head merge. Refresh the PR and reassess before retrying.",
    );
    assert.lengthOf(f.mergeBodies, 1);
  },
);

test("a lost merge response does not retry an ambiguous write", async () => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);
  f.replyToMerge(new Error("connection lost"));
  await expect(f.mergeResult()).rejects.toThrow("could not confirm");
  assert.lengthOf(f.mergeBodies, 1);
});

test("an invalid merge response cannot claim success", async () => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);
  f.replyToMerge(Response.json({ sha: "merged", message: "Merged" }));
  await expect(f.mergeResult()).rejects.toThrow("could not confirm");
  assert.lengthOf(f.mergeBodies, 1);
});

test("GitHub's explicit merged-false response remains visible", async () => {
  const f = fixture();
  await recordAssessment.execute({ ...assessment }, ctx);
  const reply = { merged: false, sha, message: "Not merged" };
  f.replyToMerge(Response.json(reply));
  assert.deepEqual(await f.mergeResult(), reply);
  assert.lengthOf(f.mergeBodies, 1);
});
