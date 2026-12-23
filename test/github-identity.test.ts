import { assert, beforeEach, expect, test, vi } from "vitest";
import { getCurrentAuth, type SessionAuthContext } from "eve/context";
import type * as EveContext from "eve/context";
import { z } from "zod";

// oxlint-disable-next-line anti-slop/no-module-mocking -- eve sets the running session internally and exports no test helper; e2e/compiled-turn covers the real one.
vi.mock("eve/context", async (importOriginal) => ({
  ...(await importOriginal<typeof EveContext>()),
  getCurrentAuth: vi.fn(),
}));

beforeEach(() => {
  vi.resetModules();
});

test.each([
  { status: 404, body: { message: "Not found" } },
  { status: 200, body: { slug: "untrusted/account" } },
])("App identity callers share a retry after failure: %j", async ({ status, body }) => {
  const { githubBotLogin } = await import("../agent/lib/github.js");

  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(() => Promise.resolve(Response.json(body, { status })));

  await expect(githubBotLogin()).rejects.toThrow(
    status === 404 ? "GitHub resource not found" : /slug|Invalid/u,
  );

  fetch.mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    assert.strictEqual(url.href, "https://api.github.com/app");
    assert.strictEqual(init?.method, "GET");
    const authorization = z.string().parse(new Headers(init?.headers).get("authorization"));
    assert.ok(authorization.startsWith("bearer ey"));
    const payload = authorization.split(".")[1];
    assert.ok(payload);

    const jwt = z
      .object({ iss: z.string() })
      .parse(JSON.parse(Buffer.from(payload, "base64url").toString()));

    assert.strictEqual(jwt.iss, process.env.GITHUB_APP_ID);

    return Promise.resolve(Response.json({ id: 5335315, slug: "Patchling-PR" }));
  });

  assert.deepEqual(await Promise.all([githubBotLogin(), githubBotLogin()]), [
    "patchling-pr[bot]",
    "patchling-pr[bot]",
  ]);
  assert.strictEqual(await githubBotLogin(), "patchling-pr[bot]");
  assert.lengthOf(fetch.mock.calls, 2);
});

const readPermissions = {
  metadata: "read",
  contents: "read",
  issues: "read",
  pull_requests: "read",
  checks: "read",
  statuses: "read",
};

const writePermissions = {
  ...readPermissions,
  contents: "write",
  issues: "write",
  pull_requests: "write",
};

function signedAuth(installationId: string, repositoryId: string): SessionAuthContext {
  return {
    authenticator: "github-webhook",
    principalId: "github:10",
    principalType: "user",
    attributes: { installation_id: installationId, repository_id: repositoryId },
  };
}

function tokenRequests() {
  const requests: unknown[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input.toString());
    requests.push([pathname, JSON.parse(z.string().parse(init?.body))]);

    return Promise.resolve(
      Response.json({
        token: "scoped-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
  });

  return requests;
}

test.each([
  { name: "a read", call: { toolName: "getIssue" as const }, want: readPermissions },
  { name: "a write", call: { toolName: "addLabels" as const }, want: writePermissions },
  { name: "a call without a name", call: undefined, want: readPermissions },
])(
  "$name by the extension gets a token for the signed repository alone",
  async ({ call, want }) => {
    const { githubToken } = await import("../agent/lib/github.js");
    const requests = tokenRequests();

    vi.mocked(getCurrentAuth).mockReturnValue(signedAuth("99", "123"));
    assert.strictEqual(await githubToken(call), "scoped-token");
    // A reinstalled App signs a new installation, which a warm process must follow.
    vi.mocked(getCurrentAuth).mockReturnValue(signedAuth("100", "123"));
    await githubToken(call);

    assert.deepEqual(requests, [
      ["/app/installations/99/access_tokens", { repository_ids: [123], permissions: want }],
      ["/app/installations/100/access_tokens", { repository_ids: [123], permissions: want }],
    ]);
  },
);

test.each([
  { name: "no running session", auth: undefined },
  { name: "an anonymous session", auth: null },
  {
    name: "a session no GitHub webhook signed",
    auth: { ...signedAuth("99", "123"), authenticator: "http-basic" },
  },
])("an extension call gets no token with $name", async ({ auth }) => {
  const { githubToken } = await import("../agent/lib/github.js");
  const requests = tokenRequests();
  vi.mocked(getCurrentAuth).mockReturnValue(auth);

  await expect(githubToken({ toolName: "getIssue" })).rejects.toThrow("signed GitHub invocation");
  assert.deepEqual(requests, []);
});

test.each([
  { access: "read" as const, want: readPermissions },
  { access: "write" as const, want: writePermissions },
])(
  "a signed $access token covers only the webhook's repository, without a lookup",
  async ({ access, want }) => {
    const { signedToken } = await import("../agent/lib/github.js");
    const requests = tokenRequests();

    assert.strictEqual(
      await signedToken({ installationId: 99, repositoryId: 123 }, access),
      "scoped-token",
    );
    assert.deepEqual(requests, [
      ["/app/installations/99/access_tokens", { repository_ids: [123], permissions: want }],
    ]);
  },
);
