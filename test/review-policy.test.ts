import { assert, beforeEach, expect, test, vi } from "vitest";
import type { ApprovalContext } from "eve/tools/approval";
import { approveReview } from "../agent/lib/review-policy.js";
import { mergeAssessment, mergePolicyVersion } from "../agent/lib/merge-assessment.js";
import publishReview from "../agent/tools/publish-pull-request-review.js";
import { z } from "zod";

const target = { owner: "review-policy", repo: "app", pullNumber: 42 };

const ctx: ApprovalContext = {
  session: {
    id: "session",
    turn: { id: "turn", sequence: 1 },
    auth: {
      initiator: null,
      current: {
        authenticator: "github-webhook",
        principalId: "github:1",
        principalType: "user",
        attributes: {
          repository: "review-policy/app",
          conversation_kind: "pull_request",
          pull_request_number: "42",
        },
      },
    },
  },
  abortSignal: new AbortController().signal,
  toolInput: { ...target, event: "COMMENT", body: "review" },
  approvedTools: new Set(),
  toolName: "publish-pull-request-review",
  callId: "call",
  getSandbox() {
    throw new Error("Unexpected sandbox access");
  },
};

const recorded = {
  policyVersion: mergePolicyVersion,
  turnId: "turn",
  target,
  status: "human_review_required",
  assessment: {
    headSha: "reviewed-head",
    coverage: "complete",
    unresolvedFindings: true,
    reversibility: "reversible",
    blastRadius: "localized",
    verification: "sufficient",
    reviewOnly: true,
    rationale: "A concrete blocking finding.",
  },
} satisfies NonNullable<ReturnType<typeof mergeAssessment.get>>;

beforeEach(() => {
  vi.spyOn(mergeAssessment, "get").mockReturnValue(recorded);
});

const freshPr = {
  base: { ref: "main" },
  head: { sha: "reviewed-head" },
  state: "open",
  merged: false,
  draft: false,
};

const finding = {
  path: "app.ts",
  line: 12,
  side: "RIGHT" as const,
  body: "Repeated input charges twice.",
};

function fixture(
  pr: Partial<typeof freshPr> = freshPr,
  status = 200,
  pushAfterRead = false,
  publication?: () => Response,
) {
  const calls: string[] = [];
  let head = pr.head ?? freshPr.head;

  vi.spyOn(globalThis, "fetch").mockImplementation((request, init) => {
    const url = new URL(request instanceof Request ? request.url : request.toString());
    calls.push(`${init?.method ?? "GET"} ${url.pathname}`);

    if (url.pathname === "/repos/review-policy/app/installation") {
      return Promise.resolve(Response.json({ id: 199 }));
    }

    if (url.pathname === "/app/installations/199/access_tokens") {
      return Promise.resolve(
        Response.json({
          token: "test-token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          permissions: {},
          repository_selection: "all",
        }),
      );
    }

    if (url.pathname === "/repos/review-policy/app/pulls/42/reviews") {
      assert.strictEqual(init?.method, "POST");

      assert.strictEqual(new Headers(init?.headers).get("authorization"), "token test-token");
      const body: unknown = JSON.parse(z.string().parse(init?.body));
      assert.deepEqual(body, {
        event: "COMMENT",
        body: "One concrete defect.",
        comments: [finding],
        commit_id: "reviewed-head",
      });

      const { commit_id } = z.object({ commit_id: z.string().optional() }).parse(body);

      return Promise.resolve(
        publication?.() ??
          Response.json({ id: 100, state: "COMMENTED", commit_id: commit_id ?? head.sha }),
      );
    }

    assert.strictEqual(url.pathname, "/repos/review-policy/app/pulls/42");
    assert.strictEqual(init?.method ?? "GET", "GET");

    const response = Response.json({ ...freshPr, ...pr, head }, { status });

    if (pushAfterRead) {
      head = { sha: "new-head" };
      vi.spyOn(mergeAssessment, "get").mockReturnValue({
        ...recorded,
        assessment: { ...recorded.assessment, headSha: head.sha },
      });
    }

    return Promise.resolve(response);
  });

  return calls;
}

test.each([{ draft: true }, { head: { sha: "reviewed-head" }, state: "closed", merged: false }])(
  "a draft or closed PR cannot publish the review",
  async (pr) => {
    fixture(pr);
    assert.deepInclude(await approveReview(ctx), { type: "denied" });
  },
);

test.each([null, { ...recorded, turnId: "previous-turn" }])(
  "missing or stale assessments cannot publish",
  async (assessment) => {
    vi.spyOn(mergeAssessment, "get").mockReturnValue(assessment);
    const fetch = vi.spyOn(globalThis, "fetch");
    assert.deepInclude(await approveReview(ctx), { type: "denied" });
    assert.strictEqual(fetch.mock.calls.length, 0);
  },
);

test("a request for a different PR is denied before network access", async () => {
  const fetch = vi.spyOn(globalThis, "fetch");
  assert.deepInclude(await approveReview({ ...ctx, toolInput: { ...target, pullNumber: 43 } }), {
    type: "denied",
  });
  assert.strictEqual(fetch.mock.calls.length, 0);
});

test("a review with findings cannot publish a formal approval", async () => {
  const calls = fixture();
  assert.deepInclude(await approveReview({ ...ctx, toolInput: { ...target, event: "APPROVE" } }), {
    type: "denied",
  });
  assert.ok(calls.every((call) => !call.startsWith("POST /repos/")));
});

test("a failed readiness read denies publication", async () => {
  fixture({ head: { sha: "reviewed-head" }, state: "open", merged: false }, 404);
  assert.deepInclude(await approveReview(ctx), { type: "denied" });
});

test("unsigned and cancelled invocations cannot publish", async () => {
  const fetch = vi.spyOn(globalThis, "fetch");
  assert.deepInclude(
    await approveReview({
      ...ctx,
      session: { ...ctx.session, auth: { current: null, initiator: null } },
    }),
    { type: "denied" },
  );
  assert.deepInclude(await approveReview({ ...ctx, abortSignal: AbortSignal.abort() }), {
    type: "denied",
  });
  assert.strictEqual(fetch.mock.calls.length, 0);
});

function publish() {
  return publishReview.execute(
    { ...target, event: "COMMENT", body: "One concrete defect.", comments: [finding] },
    {
      ...ctx,
      messages: [],
      getToken() {
        throw new Error("Unexpected token access");
      },
      requireAuth() {
        throw new Error("Unexpected auth access");
      },
    },
  );
}

test("a push before freshness verification prevents review publication", async () => {
  const calls = fixture({ head: { sha: "new-head" } });
  assert.deepInclude(await publish(), { type: "denied" });
  assert.include(calls, "GET /repos/review-policy/app/pulls/42");
  assert.notInclude(calls, "POST /repos/review-policy/app/pulls/42/reviews");
});

test("a push after the freshness read cannot redirect inline findings to the new commit", async () => {
  const calls = fixture(freshPr, 200, true);
  assert.deepInclude(await publish(), { id: 100, commit_id: "reviewed-head" });
  assert.include(calls, "GET /repos/review-policy/app/pulls/42");
  assert.strictEqual(
    calls.filter((call) => call === "POST /repos/review-policy/app/pulls/42/reviews").length,
    1,
  );
});

test.each([
  ["a mismatched commit", () => Response.json({ id: 100, state: "COMMENTED", commit_id: "other" })],
  ["an ambiguous gateway failure", () => new Response(null, { status: 502 })],
] as const)("a review with %s is not confirmed or submitted twice", async (_, reply) => {
  const calls = fixture(freshPr, 200, false, reply);
  await expect(publish()).rejects.toThrow("Check review history");
  assert.lengthOf(
    calls.filter((call) => call === "POST /repos/review-policy/app/pulls/42/reviews"),
    1,
  );
});
