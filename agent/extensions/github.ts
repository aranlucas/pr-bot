import githubExtension from "@github-tools/eve-extension";
import { formatGithubEveToolOutput } from "@github-tools/sdk/eve-runtime";
import { z } from "zod";
import { githubToken } from "@/github";
import {
  approveFileWrite,
  approveOwnCommentWrite,
  approvePullRequestWrite,
  approveRepositoryWrite,
} from "@/repository-write-policy";

const postedComment = z.object({ id: z.number(), url: z.string() });

export default githubExtension({
  token: githubToken,
  // List tools instead of taking the `code-review` preset. A preset gains tools
  // in minor releases (1.25 added the write `createCommitStatus`), and its
  // prompt tells the model to publish reviews, resolve threads, and edit PRs
  // with tools this bot withholds or gates itself.
  include: [
    "getPullRequest",
    "getPullRequestContext",
    "listPullRequests",
    "listPullRequestFiles",
    "listPullRequestReviews",
    "listPullRequestReviewThreads",
    "listCheckRuns",
    "getCombinedStatus",
    "getRepository",
    "getFileContent",
    "getBlame",
    "getCommit",
    "compareCommits",
    "listCommits",
    "listBranches",
    "searchCode",
    "getIssue",
    "listIssueComments",
    "listLabels",
    "createOrUpdateFile",
    "addPullRequestComment",
    "updatePullRequestComment",
    "deletePullRequestComment",
    "replyToReviewComment",
    "requestReviewers",
    "createLabel",
    "addLabels",
    "removeLabel",
  ],
  requireApproval: false,
  overrides: {
    createOrUpdateFile: { approval: approveFileWrite },
    addLabels: { approval: approvePullRequestWrite },
    removeLabel: { approval: approvePullRequestWrite },
    createLabel: { approval: approveRepositoryWrite },
    updatePullRequestComment: { approval: approveOwnCommentWrite },
    deletePullRequestComment: { approval: approveOwnCommentWrite },
    replyToReviewComment: { approval: approvePullRequestWrite },
    requestReviewers: { approval: approvePullRequestWrite },

    // A model repeated a successful call and posted the same summary twice, so
    // the result points every later summary change at the posted comment.
    addPullRequestComment: {
      approval: approvePullRequestWrite,
      description:
        "Create the bot's single timeline summary on a pull request. Call it at most once per PR; when a bot summary already exists, use updatePullRequestComment instead.",
      toModelOutput(output) {
        const comment = postedComment.safeParse(output);

        if (!comment.success) {
          return formatGithubEveToolOutput("addPullRequestComment", output);
        }

        const { id, url } = comment.data;

        return {
          type: "text",
          value: `Posted the PR summary as comment ${id} (${url}). Do not call addPullRequestComment again for this PR; change the summary with updatePullRequestComment using commentId ${id}.`,
        };
      },
    },
  },
});
