import { createAppAuth, type InstallationAuthOptions } from "@octokit/auth-app";
import { createOctokit, GITHUB_WRITE_TOOLS, type GithubTokenCall } from "@github-tools/sdk";
import { getCurrentAuth, type SessionContext } from "eve/context";
import { z } from "zod";
import { env } from "@/env";
import { signedRepository, type SignedRepository } from "@/github-context";

// Built on first use so that importing this module works when SKIP_ENV_VALIDATION leaves the App credentials unset.
let appAuth: ReturnType<typeof createAppAuth> | undefined;

function getAppAuth() {
  appAuth ??= createAppAuth({
    appId: env.GITHUB_APP_ID,
    privateKey: env.GITHUB_APP_PRIVATE_KEY,
  });

  return appAuth;
}

const appIdentity = z.object({ slug: z.string().regex(/^[a-z0-9-]+$/iu) });

let botLogin: Promise<string> | undefined;

// SDK 1.25 identifies an App only from a user token. Use its public
// Octokit client with App auth, independently of the channel's mention alias.
async function fetchBotLogin(): Promise<string> {
  const { token } = await getAppAuth()({ type: "app" });
  const { data } = await createOctokit(token).rest.apps.getAuthenticated();
  const { slug } = appIdentity.parse(data);

  return `${slug.toLowerCase()}[bot]`;
}

export function githubBotLogin(): Promise<string> {
  // Share the App lookup across concurrent turns, but never cache a failure.
  botLogin ??= fetchBotLogin().catch((error) => {
    botLogin = undefined;
    throw error;
  });

  return botLogin;
}

/** Whether a token may only read, or also make the bot's writes. */
export type TokenAccess = "read" | "write";

type Permissions = NonNullable<InstallationAuthOptions["permissions"]>;

// Subsets of the App's grant (README, "Set up the GitHub App"); GitHub refuses a
// token that asks for more. Reads never carry write permissions.
const permissions: Record<TokenAccess, Permissions> = {
  read: {
    metadata: "read",
    contents: "read",
    issues: "read",
    pull_requests: "read",
    checks: "read",
    statuses: "read",
  },
  write: {
    metadata: "read",
    contents: "write",
    issues: "write",
    pull_requests: "write",
    checks: "read",
    statuses: "read",
  },
};

/**
 * A token for only the signed webhook's repository. The webhook names its
 * installation, so this needs no lookup, and a reinstalled App sends the new one.
 */
export async function signedToken(
  repository: SignedRepository | undefined,
  access: TokenAccess,
): Promise<string> {
  if (!repository) {
    throw new Error("A signed GitHub invocation is required.");
  }

  const { token } = await getAppAuth()({
    type: "installation",
    installationId: repository.installationId,
    repositoryIds: [repository.repositoryId],
    permissions: permissions[access],
  });

  return token;
}

/** `signedToken` for the webhook that started the current turn. */
export function sessionToken(ctx: SessionContext, access: TokenAccess): Promise<string> {
  return signedToken(signedRepository(ctx.session.auth.current), access);
}

/**
 * The extension's token for each call. Its callback receives no session, so read
 * the one eve is running. The token covers only the signed repository whatever
 * `owner` and `repo` the model passes, and only the SDK's write tools can write.
 */
export function githubToken(call?: Pick<GithubTokenCall, "toolName">): Promise<string> {
  const access = call && Object.hasOwn(GITHUB_WRITE_TOOLS, call.toolName) ? "write" : "read";

  return signedToken(signedRepository(getCurrentAuth()), access);
}
