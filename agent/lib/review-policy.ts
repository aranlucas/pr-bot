import { executeGithubEveTool } from "@github-tools/sdk/eve-runtime";
import type { ApprovalContext } from "eve/tools/approval";
import { z } from "zod";
import { sessionToken } from "@/github";
import { approveMerge } from "@/merge-policy";
import { currentPullRequest, samePullRequest } from "@/github-context";
import { currentMergeAssessment } from "@/merge-assessment";

export const reviewTarget = z.object({
  owner: z.string(),
  repo: z.string(),
  pullNumber: z.number(),
  event: z.enum(["APPROVE", "COMMENT", "REQUEST_CHANGES"]),
});

const currentHead = z.object({
  headSha: z.string(),
  state: z.string(),
  merged: z.boolean(),
  draft: z.boolean(),
});

type ReviewDecision = { type: "allowed"; headSha: string } | { type: "denied"; reason: string };

export async function approveReview(ctx: ApprovalContext): Promise<ReviewDecision> {
  const target = currentPullRequest(ctx);
  const input = reviewTarget.safeParse(ctx.toolInput);

  if (!target || !input.success || !samePullRequest(target, input.data)) {
    return { type: "denied", reason: "Review blocked: target the current signed webhook's PR." };
  }

  const recorded = currentMergeAssessment(ctx);

  if (!recorded) {
    return {
      type: "denied",
      reason: "Review blocked: record an assessment in this turn before publishing.",
    };
  }

  try {
    ctx.abortSignal.throwIfAborted();

    const fresh = currentHead.parse(
      await executeGithubEveTool(
        "getPullRequest",
        { ...target },
        { token: () => sessionToken(ctx, "read") },
      ),
    );

    ctx.abortSignal.throwIfAborted();

    if (
      fresh.state !== "open" ||
      fresh.merged ||
      fresh.draft ||
      fresh.headSha !== recorded.assessment.headSha
    ) {
      return {
        type: "denied",
        reason:
          "Review blocked: the PR closed, merged, became draft, or changed head; refresh and reassess.",
      };
    }

    if (input.data.event === "APPROVE") {
      const decision = await approveMerge(
        { ...ctx, toolInput: { ...target, mergeMethod: "squash" } },
        true,
      );

      if (decision.type === "denied") {
        return decision;
      }

      if (decision.headSha !== fresh.headSha) {
        return {
          type: "denied",
          reason:
            "Review blocked: the PR head changed during readiness checks; refresh and reassess.",
        };
      }
    }

    return { type: "allowed", headSha: fresh.headSha };
  } catch {
    return {
      type: "denied",
      reason: "Review blocked: current PR freshness could not be verified.",
    };
  }
}
