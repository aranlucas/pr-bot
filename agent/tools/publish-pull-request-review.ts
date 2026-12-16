import { createOctokit } from "@github-tools/sdk";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { githubToken } from "@/github";
import { approveReview, reviewTarget } from "@/review-policy";

const reviewResponse = z.object({
  id: z.number(),
  state: z.string(),
  commit_id: z.string(),
  html_url: z.string().optional(),
});

export default defineTool({
  description:
    "Publish a formal review with optional inline findings on the assessed commit of the current PR. Only an eligible assessment can approve.",
  inputSchema: reviewTarget.extend({
    body: z.string().optional(),
    comments: z
      .array(
        z.object({
          path: z.string(),
          line: z.number().optional(),
          side: z.enum(["LEFT", "RIGHT"]).optional(),
          body: z.string(),
        }),
      )
      .optional(),
  }),
  async execute(input, ctx) {
    const decision = await approveReview({
      ...ctx,
      toolInput: input,
      approvedTools: new Set<string>(),
    });

    if (decision.type === "denied") {
      return decision;
    }

    try {
      // SDK 1.18's review tool omits commit_id. Use its Octokit client to
      // bind this write to the checked head even if a push wins the race.
      const { owner, repo, pullNumber, event, body, comments } = input;

      const octokit = createOctokit(
        await githubToken({ toolName: ctx.toolName, owner, repo }, "write"),
      );

      ctx.abortSignal.throwIfAborted();

      const { data } = await octokit.rest.pulls.createReview({
        owner,
        repo,
        pull_number: pullNumber,
        commit_id: decision.headSha,
        event,
        body,
        comments,
        request: { signal: ctx.abortSignal, retries: 0 },
      });

      const review = reviewResponse.parse(data);

      if (review.commit_id !== decision.headSha) {
        throw new Error("Review confirmation names a different commit.");
      }

      return review;
    } catch {
      ctx.abortSignal.throwIfAborted();
      throw new Error(
        "GitHub could not confirm publication. Check review history and reassess before retrying.",
      );
    }
  },
});
