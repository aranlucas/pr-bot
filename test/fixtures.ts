import { github } from "@github-tools/eve-extension/tools";
import type { SessionAuthContext } from "eve/context";
import type { GitHubConversationKind, GitHubEventContext } from "eve/channels/github";
import { emptySessionView } from "eve/events";
import type { Delivery } from "eve/sessions";
import type { ToolContext, ToolDefinition } from "eve/tools";
import { z } from "zod";

export function unexpected(): never {
  throw new Error("Unexpected fixture operation");
}

/** The parts of eve's contexts that no agent code under test may touch. */
export const unusedToolContext = {
  getSandbox: unexpected,
  getToken: unexpected,
  requireAuth: unexpected,
  to: unexpected,
  emitData: unexpected,
  channel: { kind: "channel:github", metadata: {} },
  messages: [],
} satisfies Partial<ToolContext>;

export const eventPosition = {
  position: { line: 0, index: 0 },
  view: emptySessionView(),
  waitUntil: unexpected,
};

/** What eve returns once a channel has handed it a message. */
export const receipt: Delivery = {
  sessionId: "session",
  deliveryId: "delivery",
  stream: unexpected,
  result: unexpected,
};

const dynamic: unique symbol = Symbol.for("eve.dynamic");

type Mounted = Record<string, ToolDefinition>;

interface Resolution extends Pick<ToolContext, "session"> {
  turn: null;
  messages: () => Promise<never[]>;
  memo: () => never;
}

interface DynamicTools {
  [dynamic]: (ctx: Resolution) => Promise<Mounted>;
}

const dynamicTools = z.custom<DynamicTools>((value) => value instanceof Object && dynamic in value);

/**
 * The tools `agent/extensions/github.ts` mounts. eve resolves them before each
 * model call and exports no test helper for it, so read its registered symbol.
 */
export function mountedTools(session: ToolContext["session"]): Promise<Mounted> {
  return dynamicTools.parse(github)[dynamic]({
    session,
    turn: null,
    messages: () => Promise.resolve([]),
    memo: unexpected,
  });
}

/** The installation access-token reply every fetch stub of the GitHub App API returns. */
export function tokenReply(token: string) {
  return Response.json({
    token,
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  });
}

interface SignedAuthOptions {
  installationId: string;
  repositoryId?: string;
  /** Adds the repository and signed PR attributes; omit it for an IDs-only session. */
  repository?: string;
}

/** The session auth a verified GitHub webhook signs. */
export function signedAuth({
  installationId,
  repositoryId = "123",
  repository,
}: SignedAuthOptions): SessionAuthContext {
  return {
    authenticator: "github-webhook",
    principalId: "github:1",
    principalType: "user",
    attributes: {
      ...(repository !== undefined && {
        repository,
        conversation_kind: "pull_request",
        pull_request_number: "42",
      }),
      installation_id: installationId,
      repository_id: repositoryId,
    },
  };
}

/** A GitHub event context for Acme/App #7, with only the thread callbacks a test supplies. */
export function githubContext(
  kind: GitHubConversationKind,
  thread: Partial<Pick<GitHubEventContext["thread"], "post" | "react">> = {},
): GitHubEventContext {
  const repository = { id: 123, fullName: "Acme/App", name: "App", owner: "Acme", private: false };
  const issueNumber = kind === "issue" ? 7 : null;
  const pullRequestNumber = kind === "issue" ? null : 7;

  return {
    conversation: { kind, issueNumber, pullRequestNumber },
    repository,
    github: { installationId: 99, repository, request: unexpected },
    thread: { kind, post: unexpected, react: unexpected, ...thread },
    state: {
      baseRef: null,
      baseSha: null,
      checkoutPath: null,
      conversationKind: kind,
      defaultBranch: null,
      headRef: null,
      headSha: pullRequestNumber === null ? null : "head",
      installationId: 99,
      issueNumber,
      owner: "Acme",
      pullRequestNumber,
      repo: "App",
      repositoryId: 123,
      reviewCommentId: null,
      reviewThreadRootCommentId: null,
      triggeringCommentId: null,
      triggeringUserLogin: null,
    },
  };
}
