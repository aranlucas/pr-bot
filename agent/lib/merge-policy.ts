import { createOctokit } from "@github-tools/sdk";
import { executeGithubEveTool } from "@github-tools/sdk/eve-runtime";
import type { ApprovalContext } from "eve/tools/approval";
import { z } from "zod";
import { githubBotLogin, sessionToken } from "@/github";
import { currentPullRequest, pausedLabel, samePullRequest } from "@/github-context";
import { currentMergeAssessment } from "@/merge-assessment";

export const mergeInput = z.object({
  owner: z.string().min(1),
  repo: z.string().min(1),
  pullNumber: z.number().int().positive(),
  mergeMethod: z.literal("squash"),
});

const pullRequest = z.object({
  headSha: z.string(),
  base: z.string(),
  state: z.string(),
  merged: z.boolean(),
  draft: z.boolean(),
  mergeable: z.boolean().nullable(),
});

// GitHub's REST shape, which unlike the SDK's carries the head repository.
const finalPullRequest = z.object({
  state: z.string(),
  merged: z.boolean(),
  draft: z.boolean(),
  mergeable: z.boolean().nullable(),
  head: z.object({ sha: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
  base: z.object({ ref: z.string() }),
});

const review = z.object({
  id: z.number(),
  author: z.string().min(1),
  state: z.enum(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED", "PENDING"]),
});

const context = z.object({
  pullRequest,
  reviews: z.array(review),
  reviewsHasMore: z.boolean(),
  checks: z.object({
    checkRuns: z.object({
      totalCount: z.number(),
      hasMore: z.boolean(),
      checkRuns: z.array(z.object({ status: z.string(), conclusion: z.string().nullable() })),
    }),
    combinedStatus: z.object({
      state: z.string(),
      totalCount: z.number(),
      statuses: z.array(z.object({ state: z.string() })),
    }),
  }),
});

const issue = z.object({ labels: z.array(z.string()) });

const comparison = z.object({
  totalCommits: z.number().int().positive(),
  commits: z.array(z.object({ author: z.string().optional(), authorLogin: z.string().optional() })),
});

interface DeniedMerge {
  type: "denied";
  reason: string;
}

type MergeDecision = { type: "allowed"; headSha: string; base: string } | DeniedMerge;

function denied(reason: string): DeniedMerge {
  return { type: "denied", reason: `Merge blocked: ${reason}` };
}

export async function approveMerge(
  ctx: ApprovalContext,
  allowPendingChecks = false,
): Promise<MergeDecision> {
  const target = currentPullRequest(ctx);
  const input = mergeInput.safeParse(ctx.toolInput);

  if (!target || !input.success || !samePullRequest(target, input.data)) {
    return denied("only a squash merge of the current signed webhook's PR is allowed.");
  }

  const recorded = currentMergeAssessment(ctx);

  if (recorded?.status !== "eligible") {
    return denied("record an eligible assessment in this turn before merging.");
  }

  try {
    ctx.abortSignal.throwIfAborted();
    const options = { token: () => sessionToken(ctx, "read") };

    const [fresh, labels] = await Promise.all([
      executeGithubEveTool(
        "getPullRequestContext",
        { ...target, includeFiles: false, includeReviews: true, includeChecks: true },
        options,
      ).then((result) => context.parse(result)),
      executeGithubEveTool(
        "getIssue",
        { owner: target.owner, repo: target.repo, issueNumber: target.pullNumber },
        options,
      ).then((result) => issue.parse(result)),
    ]);

    const pr = fresh.pullRequest;

    if (pr.headSha !== recorded.assessment.headSha) {
      return denied("the head changed; review and assess the new head.");
    }

    if (pr.state !== "open" || pr.merged || pr.draft || pr.mergeable !== true) {
      return denied("the PR is closed, merged, draft, conflicting, or mergeability is unknown.");
    }

    if (labels.labels.some((label) => label.toLowerCase() === pausedLabel)) {
      return denied("automatic merging is paused for this PR.");
    }

    if (fresh.reviewsHasMore) {
      return denied("review history is incomplete; leave merging to a human.");
    }

    const latest = new Map<string, z.infer<typeof review>>();

    for (const entry of fresh.reviews.toSorted((a, b) => a.id - b.id)) {
      if (["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(entry.state)) {
        latest.set(entry.author.toLowerCase(), entry);
      }
    }

    if ([...latest.values()].some((entry) => entry.state === "CHANGES_REQUESTED")) {
      return denied("an outstanding review requests changes.");
    }

    const { checkRuns, combinedStatus } = fresh.checks;
    const allowedStatuses = allowPendingChecks ? ["success", "pending"] : ["success"];

    if (
      checkRuns.hasMore ||
      checkRuns.checkRuns.length !== checkRuns.totalCount ||
      combinedStatus.statuses.length !== combinedStatus.totalCount
    ) {
      return denied("CI evidence is incomplete; leave merging to a human.");
    }

    if (
      checkRuns.checkRuns.some((run) =>
        run.status === "completed"
          ? !["success", "neutral", "skipped"].includes(run.conclusion ?? "")
          : !allowPendingChecks ||
            !["queued", "in_progress", "pending", "waiting", "requested"].includes(run.status),
      ) ||
      (combinedStatus.totalCount > 0 &&
        (!allowedStatuses.includes(combinedStatus.state) ||
          combinedStatus.statuses.some((status) => !allowedStatuses.includes(status.state))))
    ) {
      return denied("CI is pending or unsuccessful.");
    }

    // With no CI, or only neutral and skipped checks, every check above passes
    // vacuously. Approval and queueing may count a running check; the bot's own
    // merge needs one that completed successfully.
    const outcomes = [
      ...checkRuns.checkRuns.map((run) =>
        run.status === "completed" ? run.conclusion : "pending",
      ),
      ...combinedStatus.statuses.map((status) => status.state),
    ];

    if (
      !outcomes.some(
        (outcome) => outcome === "success" || (allowPendingChecks && outcome === "pending"),
      )
    ) {
      return denied("CI has no passing check; leave merging to a human.");
    }

    const commits = comparison.parse(
      await executeGithubEveTool(
        "compareCommits",
        { owner: target.owner, repo: target.repo, base: pr.base, head: pr.headSha },
        options,
      ),
    );

    if (
      commits.commits.length !== commits.totalCommits ||
      commits.commits.some((commit) => !commit.author && !commit.authorLogin)
    ) {
      return denied("commit authorship evidence is incomplete; leave merging to a human.");
    }

    const botLogin = await githubBotLogin();

    if (
      commits.commits.some((commit) =>
        [commit.author, commit.authorLogin].some((author) => author?.toLowerCase() === botLogin),
      )
    ) {
      return denied("this PR contains the bot's commits; a human must review and merge them.");
    }

    ctx.abortSignal.throwIfAborted();

    // SDK 1.25's getPullRequest omits the head repository; its public Octokit
    // client returns it, so this freshness read also tells fork heads apart.
    const { data } = await createOctokit(await sessionToken(ctx, "read")).rest.pulls.get({
      owner: target.owner,
      repo: target.repo,
      pull_number: target.pullNumber,
      request: { signal: ctx.abortSignal },
    });

    const final = finalPullRequest.parse(data);

    // Anyone can open a PR from a fork, so the bot never approves, queues, or
    // merges a fork head on its own judgment. A deleted fork has no head repo.
    if (
      final.head.repo?.full_name.toLowerCase() !== `${target.owner}/${target.repo}`.toLowerCase()
    ) {
      return denied("fork heads need a human merge.");
    }

    if (
      final.head.sha !== pr.headSha ||
      final.base.ref !== pr.base ||
      final.state !== "open" ||
      final.merged ||
      final.draft ||
      final.mergeable !== true
    ) {
      return denied("the PR changed during readiness checks; refresh and reassess.");
    }

    // A concurrent reassessment can replace session state during these reads.
    // Carry the checked head and base through to the write.
    return { type: "allowed", headSha: pr.headSha, base: pr.base };
  } catch {
    return denied("current GitHub readiness could not be verified; leave merging to a human.");
  }
}
