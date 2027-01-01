import { githubChannel, defaultGitHubAuth } from "eve/channels/github";
import type {
  GitHubChannelEvents,
  GitHubInboundContext,
  GitHubPullRequestEvent,
} from "eve/channels/github";
import { z } from "zod";
import { createOctokit } from "@github-tools/sdk";
import { executeGithubEveTool } from "@github-tools/sdk/eve-runtime";
import { env } from "@/env";
import { githubBotLogin, signedToken } from "@/github";
import { botName, pausedLabel } from "@/github-context";

const automaticReview = z.object({
  state: z.literal("open"),
  merged: z.literal(false),
  draft: z.literal(false),
  labels: z.array(z.object({ name: z.string() })),
});

const currentReviewCandidate = automaticReview.extend({ head: z.object({ sha: z.string() }) });

// Only people with a standing relationship to the repository can start a turn.
// The signed webhook carries the association, so this costs no API call.
const trustedAssociation = z.object({
  author_association: z.enum(["OWNER", "MEMBER", "COLLABORATOR"]),
});

const pullRequestOrigin = z.object({
  user: z.object({ id: z.number(), login: z.string(), type: z.string() }),
  head: z.object({ repo: z.object({ id: z.number() }) }),
  base: z.object({ repo: z.object({ id: z.number() }) }),
});

function isDependabot(user: z.infer<typeof pullRequestOrigin>["user"]): boolean {
  return user.id === 49699333 && user.login === "dependabot[bot]" && user.type === "Bot";
}

/**
 * Whether an automatic review may start. Pushing to a branch in the repository
 * takes write access, but a fork belongs to someone else, so its events count
 * only when the trusted author caused them.
 */
function trustedPullRequest(pr: GitHubPullRequestEvent, senderId: number): boolean {
  const origin = pullRequestOrigin.safeParse(pr.raw);

  if (!origin.success) {
    return false;
  }

  const { user, head, base } = origin.data;
  const sameRepository = head.repo.id === base.repo.id;

  // Dependabot has no association with the repositories it updates.
  if (isDependabot(user)) {
    return sameRepository;
  }

  return trustedAssociation.safeParse(pr.raw).success && (sameRepository || user.id === senderId);
}

function inboundToken({ github, repository }: GitHubInboundContext): Promise<string> {
  const { installationId } = github;

  return signedToken(
    installationId === undefined ? undefined : { installationId, repositoryId: repository.id },
    "read",
  );
}

const reviewPage = z.array(
  z.object({
    id: z.number(),
    body: z.string().nullish(),
    user: z.object({ login: z.string() }).nullable(),
    commit_id: z.string().nullable(),
    state: z.string(),
    submitted_at: z.string().nullable().optional(),
  }),
);

const reviewComments = z.array(z.object({ in_reply_to_id: z.number().nullish() }));

const mentionPattern = new RegExp(`@${botName}(?=$|[^A-Za-z0-9_-])`, "iu");

/** Whether the comment itself mentions the bot, not only text it quotes. */
function mentionsBot(body: string): boolean {
  return body.split("\n").some((line) => !/^ {0,3}>/u.test(line) && mentionPattern.test(line));
}

const replyText = z.object({
  kind: z.literal("text"),
  phase: z.literal("reply"),
  value: z.string().min(1),
});

export const githubEvents: GitHubChannelEvents = {
  async "content.completed"({ data }, { channel }) {
    // PR comments are published explicitly through the GitHub extension.
    // A final response can explain a silent exit or repeat a posted review.
    const reply = replyText.safeParse(data);

    if (channel.conversation.kind === "issue" && reply.success) {
      await channel.thread.post(reply.data.value);
    }
  },
};

if (env.SANDBOX_ENABLED !== true) {
  // Replacing this event skips Eve's automatic repository checkout.
  Object.assign(githubEvents, {
    async "turn.started"(_event, { channel }) {
      try {
        await channel.thread.react("eyes");
      } catch {
        // Progress reactions must not prevent a review from starting.
      }
    },
  } satisfies GitHubChannelEvents);
}

export default githubChannel({
  botName,
  credentials: {
    appId: env.GITHUB_APP_ID,
    privateKey: env.GITHUB_APP_PRIVATE_KEY,
    webhookSecret: env.GITHUB_WEBHOOK_SECRET,
  },
  events: githubEvents,
  async onComment(ctx, comment) {
    if (!mentionsBot(comment.body)) {
      return null;
    }

    if (!trustedAssociation.safeParse(comment.raw).success) {
      return null;
    }

    if (ctx.conversation.pullRequestNumber !== null) {
      // A failed read propagates like the automatic path's reads, so it is logged; only a PR that is
      // closed, merged or draft is dropped quietly.
      const current = automaticReview.pick({ state: true, merged: true, draft: true }).safeParse(
        await executeGithubEveTool(
          "getPullRequest",
          {
            owner: ctx.repository.owner,
            repo: ctx.repository.name,
            pullNumber: ctx.conversation.pullRequestNumber,
          },
          { token: () => inboundToken(ctx) },
        ),
      );

      if (!current.success) {
        return null;
      }
    }

    return { auth: defaultGitHubAuth(ctx) };
  },
  async onPullRequest(ctx, pr) {
    if (!["opened", "reopened", "ready_for_review", "synchronize"].includes(pr.action)) {
      return null;
    }

    if (!trustedPullRequest(pr, ctx.sender.id)) {
      return null;
    }

    const candidate = automaticReview.safeParse(pr.raw);

    if (
      !candidate.success ||
      pr.headSha === null ||
      candidate.data.labels.some((label) => label.name.toLowerCase() === pausedLabel)
    ) {
      return null;
    }

    const path = `/repos/${ctx.repository.owner}/${ctx.repository.name}/pulls/${pr.pullRequestNumber}`;

    const current = currentReviewCandidate.safeParse(
      (await ctx.github.request({ method: "GET", path })).body,
    );

    if (
      !current.success ||
      current.data.head.sha !== pr.headSha ||
      current.data.labels.some((label) => label.name.toLowerCase() === pausedLabel)
    ) {
      return null;
    }

    // SDK 1.25's listPullRequestReviews omits commit_id. Its public Octokit
    // client preserves it and supplies pagination for this duplicate check.
    const octokit = createOctokit(await inboundToken(ctx));

    const botLogin = await githubBotLogin();

    const target = {
      owner: ctx.repository.owner,
      repo: ctx.repository.name,
      pull_number: pr.pullRequestNumber,
    };

    // GitHub wraps each thread reply in a COMMENTED review of the current head,
    // without a body. Answering a question there is not a review of that head.
    const onlyReplies = async (review: z.infer<typeof reviewPage>[number]) => {
      if (review.state !== "COMMENTED" || review.body) {
        return false;
      }

      const { data } = await octokit.rest.pulls.listCommentsForReview({
        ...target,
        review_id: review.id,
      });

      return reviewComments.parse(data).every((comment) => Boolean(comment.in_reply_to_id));
    };

    for await (const page of octokit.paginate.iterator(octokit.rest.pulls.listReviews, {
      ...target,
      per_page: 100,
      page: 1,
    })) {
      const completed = reviewPage
        .parse(page.data)
        .filter(
          (review) =>
            review.user?.login.toLowerCase() === botLogin &&
            review.commit_id === pr.headSha &&
            Boolean(review.submitted_at) &&
            ["APPROVED", "COMMENTED", "CHANGES_REQUESTED"].includes(review.state),
        );

      if ((await Promise.all(completed.map(onlyReplies))).includes(false)) {
        return null;
      }
    }

    return {
      auth: defaultGitHubAuth(ctx),
      context: [
        `Automatic review: ${pr.action}, event head ${pr.headSha}. Refresh the PR before reviewing. If this event was superseded or this head already has a completed bot review, finish silently. Otherwise reconcile previous findings and review new changes.`,
      ],
    };
  },
});
