import { assert, beforeEach, expect, test, vi } from "vitest";
import type { ApprovalContext } from "eve/tools/approval";
import { approveReview } from "../agent/lib/review-policy.js";
import { mergeAssessment, mergePolicyVersion } from "../agent/lib/merge-assessment.js";
import publishReview from "../agent/tools/publish-pull-request-review.js";
import { z } from "zod";
import { signedAuth, tokenReply, unexpected, unusedToolContext } from "./fixtures.js";

const target = { owner: "review-policy", repo: "app", pullNumber: 42 };

const ctx: ApprovalContext = {
  session: {
    id: "session",
    turn: { id: "turn", sequence: 1 },
    auth: {
      initiator: null,
      current: signedAuth({ repository: "review-policy/app", installationId: "199" }),
    },
  },
  abortSignal: new AbortController().signal,
  toolInput: { ...target, event: "COMMENT", body: "review" },
  toolName: "publish-pull-request-review",
  callId: "call",
  getSandbox: unexpected,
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
  event = "COMMENT",
) {
  const calls: string[] = [];
  let head = pr.head ?? freshPr.head;

  vi.spyOn(globalThis, "fetch").mockImplementation((request, init) => {
    const url = new URL(request instanceof Request ? request.url : request.toString());
    calls.push(`${init?.method ?? "GET"} ${url.pathname}`);

    if (url.pathname === "/app/installations/199/access_tokens") {
      return Promise.resolve(tokenReply("test-token"));
    }

    if (url.pathname === "/repos/review-policy/app/pulls/42/reviews") {
      assert.strictEqual(init?.method, "POST");

      assert.strictEqual(new Headers(init?.headers).get("authorization"), "token test-token");
      const body: unknown = JSON.parse(z.string().parse(init?.body));
      assert.deepEqual(body, {
        event,
        body: "One concrete defect.",
        comments: [finding],
        commit_id: "reviewed-head",
      });

      return Promise.resolve(
        publication?.() ??
          Response.json({ id: 100, state: "COMMENTED", commit_id: "reviewed-head" }),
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

function publish(event: "COMMENT" | "REQUEST_CHANGES" = "COMMENT") {
  return publishReview.execute(
    { ...target, event, body: "One concrete defect.", comments: [finding] },
    {
      ...unusedToolContext,
      ...ctx,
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

test("a change request is confirmed by CHANGES_REQUESTED on the reviewed commit", async () => {
  const review = { id: 100, state: "CHANGES_REQUESTED", commit_id: "reviewed-head" };
  fixture(freshPr, 200, false, () => Response.json(review), "REQUEST_CHANGES");
  assert.deepEqual(await publish("REQUEST_CHANGES"), review);
});

test.each([
  [
    "a pending state",
    () => Response.json({ id: 100, state: "PENDING", commit_id: "reviewed-head" }),
  ],
  [
    "a dismissed state",
    () => Response.json({ id: 100, state: "DISMISSED", commit_id: "reviewed-head" }),
  ],
  [
    "an unexpected approval",
    () => Response.json({ id: 100, state: "APPROVED", commit_id: "reviewed-head" }),
  ],
  ["a mismatched commit", () => Response.json({ id: 100, state: "COMMENTED", commit_id: "other" })],
  ["an ambiguous gateway failure", () => new Response(null, { status: 502 })],
] as const)("the tool neither confirms nor retries a comment after %s", async (_, reply) => {
  const calls = fixture(freshPr, 200, false, reply);
  await expect(publish()).rejects.toThrow("Check review history");
  assert.lengthOf(
    calls.filter((call) => call === "POST /repos/review-policy/app/pulls/42/reviews"),
    1,
  );
});
