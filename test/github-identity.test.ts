import { assert, beforeEach, expect, test, vi } from "vitest";
import { z } from "zod";

beforeEach(() => {
  vi.resetModules();
});

test.each([
  { status: 404, body: { message: "Not found" } },
  { status: 200, body: { slug: "untrusted/account" } },
])("App identity failures are retried on the next call: %j", async ({ status, body }) => {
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

  assert.strictEqual(await githubBotLogin(), "patchling-pr[bot]");
  assert.strictEqual(await githubBotLogin(), "patchling-pr[bot]");
  assert.lengthOf(fetch.mock.calls, 2);
});

test("repository token selection follows a changed App installation in a warm process", async () => {
  const { githubToken } = await import("../agent/lib/github.js");
  let installationId = 99;
  const tokenRequests: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());

    if (url.pathname === "/repos/Acme/App/installation") {
      return Promise.resolve(Response.json({ id: installationId }));
    }

    tokenRequests.push(url.pathname);

    return Promise.resolve(
      Response.json({
        token: `token-${installationId}`,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
  });
  const call = { toolName: "getIssue", owner: "Acme", repo: "App" };
  assert.strictEqual(await githubToken(call), "token-99");
  installationId = 100;
  assert.strictEqual(await githubToken(call), "token-100");
  assert.deepEqual(tokenRequests, [
    "/app/installations/99/access_tokens",
    "/app/installations/100/access_tokens",
  ]);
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

test.each([
  { name: "an extension read", toolName: "getIssue", want: readPermissions },
  { name: "an extension write", toolName: "addPullRequestComment", want: writePermissions },
  { name: "an unknown tool name", toolName: "merge-reviewed-pull-request", want: readPermissions },
])(
  "$name gets a token for the target repository alone, with only the permissions it needs",
  async ({ toolName, want }) => {
    const { githubToken } = await import("../agent/lib/github.js");
    const bodies: unknown[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());

      if (url.pathname === "/repos/Acme/App/installation") {
        return Promise.resolve(Response.json({ id: 99 }));
      }

      assert.strictEqual(url.pathname, "/app/installations/99/access_tokens");
      bodies.push(JSON.parse(z.string().parse(init?.body)));

      return Promise.resolve(
        Response.json({
          token: "scoped-token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      );
    });

    assert.strictEqual(await githubToken({ toolName, owner: "Acme", repo: "App" }), "scoped-token");
    assert.deepEqual(bodies, [{ repositories: ["App"], permissions: want }]);
  },
);

test.each([
  { access: "read" as const, want: readPermissions },
  { access: "write" as const, want: writePermissions },
])(
  "a signed $access token covers only the webhook's repository, without a lookup",
  async ({ access, want }) => {
    const { signedToken } = await import("../agent/lib/github.js");
    const requests: unknown[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const { pathname } = new URL(input instanceof Request ? input.url : input.toString());
      requests.push([pathname, JSON.parse(z.string().parse(init?.body))]);

      return Promise.resolve(
        Response.json({
          token: "signed-token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      );
    });

    assert.strictEqual(
      await signedToken({ installationId: 99, repositoryId: 123 }, access),
      "signed-token",
    );
    assert.deepEqual(requests, [
      ["/app/installations/99/access_tokens", { repository_ids: [123], permissions: want }],
    ]);
  },
);
