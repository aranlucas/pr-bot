import { createAppAuth, type InstallationAuthOptions } from "@octokit/auth-app";
import { createOctokit, GITHUB_WRITE_TOOLS, type GithubTokenCall } from "@github-tools/sdk";
import type { SessionContext } from "eve/context";
import { z } from "zod";
import { env } from "@/env";
import { signedRepository, type SignedRepository } from "@/github-context";

const auth = createAppAuth({
  appId: env.GITHUB_APP_ID,
  privateKey: env.GITHUB_APP_PRIVATE_KEY,
});

const installationResponse = z.object({ id: z.number() });

const appIdentity = z.object({ slug: z.string().regex(/^[a-z0-9-]+$/iu) });

let botLogin: string | undefined;

// SDK 1.18's extension has no authenticated-App metadata tool. Use its public
// Octokit client with App auth, independently of the channel's mention alias.
export async function githubBotLogin(): Promise<string> {
  if (botLogin !== undefined) {
    return botLogin;
  }

  const { token } = await auth({ type: "app" });
  const { data } = await createOctokit(token).rest.apps.getAuthenticated();
  const { slug } = appIdentity.parse(data);
  botLogin = `${slug.toLowerCase()}[bot]`;

  return botLogin;
}

interface RepositoryCall extends Pick<GithubTokenCall, "owner" | "repo"> {
  toolName: string;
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

// The repository's installation, not the webhook's, so a call to any repo the
// App is installed on gets a token for that repo.
async function installationFor(owner: string, repo: string): Promise<number> {
  const { token } = await auth({ type: "app" });

  const response = await fetch(`https://api.github.com/repos/${owner}/${repo}/installation`, {
    headers: { accept: "application/vnd.github+json", authorization: `bearer ${token}` },
  });

  if (!response.ok) {
    throw new Error(`The GitHub App is not installed on ${owner}/${repo} (${response.status})`);
  }

  const { id } = installationResponse.parse(await response.json());

  return id;
}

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

  const { token } = await auth({
    type: "installation",
    installationId: repository.installationId,
    repositoryIds: [repository.repositoryId],
    permissions: permissions[access],
  });

  return token;
}

/** `signedToken` for the webhook that started the current turn. */
export function sessionToken(ctx: SessionContext, access: TokenAccess): Promise<string> {
  return signedToken(signedRepository(ctx), access);
}

/**
 * A token for only the repository an extension call targets, with write
 * permissions for the SDK's write tools alone.
 */
export async function githubToken(call?: RepositoryCall): Promise<string> {
  if (!call?.owner || !call.repo) {
    throw new Error(
      `${call?.toolName ?? "This call"} needs an owner and repo to pick an installation`,
    );
  }

  const installationId = await installationFor(call.owner, call.repo);
  const level = Object.hasOwn(GITHUB_WRITE_TOOLS, call.toolName) ? "write" : "read";

  const { token } = await auth({
    type: "installation",
    installationId,
    repositoryNames: [call.repo],
    permissions: permissions[level],
  });

  return token;
}
