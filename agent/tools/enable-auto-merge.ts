import { createOctokit } from "@github-tools/sdk";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { githubBotLogin, sessionToken } from "@/github";
import { currentPullRequest } from "@/github-context";
import { currentMergeAssessment } from "@/merge-assessment";
import { approveMerge } from "@/merge-policy";

const autoMergeState = z.object({
  repository: z.object({
    autoMergeAllowed: z.boolean(),
    pullRequest: z.object({
      id: z.string(),
      headRefOid: z.string(),
      state: z.literal("OPEN"),
      isDraft: z.literal(false),
      mergeStateStatus: z.string(),
      baseRefName: z.string(),
      reviews: z.object({
        nodes: z.array(
          z.object({
            state: z.string(),
            body: z.string(),
            commit: z.object({ oid: z.string() }),
            comments: z.object({
              nodes: z.array(z.object({ replyTo: z.object({ id: z.string() }).nullable() })),
            }),
          }),
        ),
      }),
      baseRef: z
        .object({
          branchProtectionRule: z
            .object({
              requiresApprovingReviews: z.boolean(),
              dismissesStaleReviews: z.boolean(),
              requiredApprovingReviewCount: z.number(),
            })
            .nullable(),
        })
        .nullable(),
    }),
  }),
});

const enabledAutoMerge = z.object({
  enablePullRequestAutoMerge: z.object({
    pullRequest: z.object({
      merged: z.boolean(),
      autoMergeRequest: z.object({ mergeMethod: z.literal("SQUASH") }).nullable(),
    }),
  }),
});

type AutoMergeState = z.infer<typeof autoMergeState>["repository"];

/** Why the reviewed head cannot be queued or merged, or undefined when it can. */
function staleReview({ pullRequest: pr }: AutoMergeState, headSha: string): string | undefined {
  if (pr.headRefOid !== headSha) {
    return "The PR head changed; review the new changes.";
  }

  // GitHub wraps each thread reply in a COMMENTED review without a body, which
  // does not replace an earlier approval.
  const review = pr.reviews.nodes.findLast(
    ({ state, body, comments }) =>
      state !== "COMMENTED" || body !== "" || comments.nodes.some(({ replyTo }) => !replyTo),
  );

  return review?.state === "APPROVED" && review.commit.oid === headSha
    ? undefined
    : "Publish a clean approval for the current head before merging.";
}

function allowsQueueing({ autoMergeAllowed, pullRequest: pr }: AutoMergeState): boolean {
  const protection = pr.baseRef?.branchProtectionRule;

  return (
    autoMergeAllowed &&
    pr.mergeStateStatus === "BLOCKED" &&
    protection?.requiresApprovingReviews === true &&
    protection.dismissesStaleReviews &&
    protection.requiredApprovingReviewCount >= 1
  );
}

const ready = {
  status: "ready",
  reason: "Use merge-reviewed-pull-request; it checks readiness and pins the reviewed head.",
} as const;

function blocked(reason: string) {
  return { status: "blocked", reason } as const;
}

const queueRequirements =
  "Queueing requires repository auto-merge, a blocked PR, and branch protection requiring approvals and dismissing stale reviews.";

/** Once this request is sent, a failure no longer proves that nothing happened. */
async function enable(
  octokit: ReturnType<typeof createOctokit>,
  pullRequestId: string,
  headSha: string,
  signal: AbortSignal,
) {
  try {
    const { pullRequest } = enabledAutoMerge.parse(
      await octokit.graphql(
        `
        mutation EnableAutoMerge($input: EnablePullRequestAutoMergeInput!) {
          enablePullRequestAutoMerge(input: $input) {
            pullRequest { merged autoMergeRequest { mergeMethod } }
          }
        }
      `,
        {
          input: { pullRequestId, expectedHeadOid: headSha, mergeMethod: "SQUASH" },
          request: { signal },
        },
      ),
    ).enablePullRequestAutoMerge;

    if (pullRequest.merged) {
      return { status: "merged" } as const;
    }

    return pullRequest.autoMergeRequest
      ? ({ status: "queued", mergeMethod: pullRequest.autoMergeRequest.mergeMethod } as const)
      : blocked("GitHub returned no active auto-merge request.");
  } catch {
    return {
      status: "unconfirmed",
      reason: "GitHub may have queued or merged this PR; refresh it before reporting the outcome.",
    } as const;
  }
}

export default defineTool({
  description:
    "Check merge readiness after publishing a clean approval. Queue GitHub squash auto-merge while required approvals or checks are pending; requires repository auto-merge and branch protection that dismisses stale approvals. For queued results, update the existing summary to confirm GitHub owns the wait, then finish. A ready result permits trying merge-reviewed-pull-request, which runs the full readiness check. For blocked results, update the summary with the reason and finish. An unconfirmed result means GitHub may already have queued or merged the PR: refresh it before reporting anything. A merged result ends the turn immediately.",
  inputSchema: z.object({}),
  async execute(_input, ctx) {
    // SDK 1.25's enablePullRequestAutoMerge omits `expectedHeadOid`, so a push
    // could queue an unreviewed head. Its public Octokit client covers the gap.
    const target = currentPullRequest(ctx);

    if (!target) {
      return blocked("A signed GitHub PR invocation is required.");
    }

    // Bind every later check to the head assessed when this call began. A
    // concurrent reassessment can replace session state during the reads below.
    const recorded = currentMergeAssessment(ctx);

    if (recorded?.status !== "eligible") {
      return blocked("Merge blocked: record an eligible assessment in this turn before merging.");
    }

    const { headSha } = recorded.assessment;

    try {
      ctx.abortSignal.throwIfAborted();

      const octokit = createOctokit(await sessionToken(ctx, "write"));
      const botLogin = await githubBotLogin();

      const readState = async () =>
        autoMergeState.parse(
          await octokit.graphql(
            `
        query AutoMergeReadiness($owner: String!, $repo: String!, $pullNumber: Int!, $botLogin: String!) {
          repository(owner: $owner, name: $repo) {
            autoMergeAllowed
            pullRequest(number: $pullNumber) {
              id headRefOid state isDraft mergeStateStatus baseRefName
              reviews(last: 50, author: $botLogin) { nodes {
                state body commit { oid } comments(first: 1) { nodes { replyTo { id } } }
              } }
              baseRef { branchProtectionRule {
                requiresApprovingReviews dismissesStaleReviews requiredApprovingReviewCount
              } }
            }
          }
        }
      `,
            { ...target, botLogin, request: { signal: ctx.abortSignal } },
          ),
        ).repository;

      const first = await readState();
      const firstStale = staleReview(first, headSha);

      if (firstStale !== undefined) {
        return blocked(firstStale);
      }

      // Nothing is left to queue. The merge tool runs the full readiness check
      // immediately before its pinned write, so an earlier copy proves nothing.
      if (first.pullRequest.mergeStateStatus === "CLEAN") {
        return ready;
      }

      // The settings rarely change, so this saves a readiness run that cannot
      // lead to a queue. The read below is the one that authorizes the write.
      if (!allowsQueueing(first)) {
        return blocked(queueRequirements);
      }

      const decision = await approveMerge(
        {
          ...ctx,
          toolInput: { ...target, mergeMethod: "squash" },
        },
        true,
      );

      if (decision.type === "denied") {
        return blocked(decision.reason);
      }

      if (decision.headSha !== headSha) {
        return blocked("The PR head changed; review the new changes.");
      }

      // `expectedHeadOid` pins the head but not the base, whose protection is
      // what makes queueing safe. Read both again after the slower checks.
      const current = await readState();
      const stale = staleReview(current, headSha);

      if (stale !== undefined) {
        return blocked(stale);
      }

      if (current.pullRequest.baseRefName !== decision.base) {
        return blocked("The PR's base branch changed; review it against the new base.");
      }

      if (current.pullRequest.mergeStateStatus === "CLEAN") {
        return ready;
      }

      if (!allowsQueueing(current)) {
        return blocked(queueRequirements);
      }

      ctx.abortSignal.throwIfAborted();

      return await enable(octokit, current.pullRequest.id, headSha, ctx.abortSignal);
    } catch {
      return blocked("Current GitHub merge readiness could not be verified.");
    }
  },
  endsTurn: (output) => output.status === "merged",
});
