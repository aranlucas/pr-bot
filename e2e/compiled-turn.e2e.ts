import { execFile, spawn } from "node:child_process";
import { createHmac, generateKeyPairSync, randomInt } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { json, text } from "node:stream/consumers";
import { expect, test } from "e2e";
import { z } from "zod";

// Unit tests stub eve's session, and the TypeScript build cannot see how eve
// bundles an extension. Only the compiled server shows that each tool call gets
// its own session's token while another repository's turn runs beside it.

const eve = "node_modules/eve/bin/eve.js";

const secret = "fixture-secret";

// A local server keeps sessions between runs, so never reuse a repository.
const first = randomInt(1_000_000, 900_000_000);

const repositories = [first, first + 1];

// One installation for both, so only the repository can tell their tokens apart.
const installation = 42;

interface GithubRequest {
  call: string;
  token: string;
}

const mintBody = z.object({
  repository_ids: z.array(z.number()).optional(),
  permissions: z.object({ contents: z.string() }).optional(),
});

const chat = z.object({
  messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
});

function pullRequest(id: number) {
  const repo = { id, full_name: `Acme/Repo${id}`, default_branch: "main" };

  return {
    number: 7,
    title: "Fixture",
    body: "",
    author_association: "OWNER",
    user: { id: 10, login: "author", type: "User" },
    state: "open",
    merged: false,
    draft: false,
    mergeable: true,
    labels: [],
    head: { sha: "head", ref: "feature", repo },
    base: { sha: "base", ref: "main", repo },
  };
}

type JsonBody = z.infer<ReturnType<typeof z.json>>;

function reply(response: ServerResponse, body: JsonBody, status = 200) {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

interface ToolInput {
  owner?: string;
  repo?: string;
  pullNumber?: number;
  body?: string;
  labels?: string[];
}

interface Delta {
  role?: "assistant";
  content?: string;
  tool_calls?: ReturnType<typeof toolCall>[];
}

/** A promise two fixture requests settle together. */
function signal() {
  const target = new EventTarget();
  const settled = once(target, "settled");

  return { settled, settle: () => target.dispatchEvent(new Event("settled")) };
}

function toolCall(index: number, name: string, input: ToolInput) {
  return {
    index,
    id: `call-${index}`,
    type: "function",
    function: { name: `github__${name}`, arguments: JSON.stringify(input) },
  };
}

function stream(response: ServerResponse, delta: Delta, finish: string) {
  const chunk = (value: Delta, finishReason: string | null) =>
    `data: ${JSON.stringify({
      id: "fixture",
      object: "chat.completion.chunk",
      created: 1,
      model: "auto",
      choices: [{ index: 0, delta: value, finish_reason: finishReason }],
    })}\n\n`;

  response
    .writeHead(200, { "content-type": "text/event-stream" })
    .end(`${chunk(delta, null)}${chunk({}, finish)}data: [DONE]\n\n`);
}

function fixtureServer() {
  const requests: GithubRequest[] = [];
  const results = new Map<number, string[]>();
  const bothStarted = signal();
  const started = new Set<number>();

  async function github(request: IncomingMessage, response: ServerResponse, path: string) {
    const call = `${request.method ?? "GET"} ${path}`;
    const mint = /^\/app\/installations\/(\d+)\/access_tokens$/u.exec(path);

    if (path === "/app") {
      reply(response, { slug: "fixture-pr" });

      return;
    }

    if (mint) {
      const { repository_ids: ids, permissions } = mintBody.parse(
        // eve's channel asks for the whole installation by sending no body.
        JSON.parse((await text(request)) || "{}"),
      );

      reply(response, {
        token: `${ids?.join("+") ?? `installation-${mint[1]}`}:${permissions?.contents ?? "all"}`,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

      return;
    }

    const id = Number(/Repo(\d+)/iu.exec(path)?.[1]);
    const token = request.headers.authorization?.replace(/^\S+ /u, "") ?? "";
    requests.push({ call, token });

    // GitHub hides a repository its token does not cover.
    if (!token.startsWith(`${id}:`) && !token.startsWith(`installation-${installation}:`)) {
      reply(response, { message: "Not Found" }, 404);
    } else if (path.endsWith("/pulls/7")) {
      reply(response, pullRequest(id));
    } else if (path.endsWith("/issues/7/comments") && request.method === "POST") {
      reply(response, { id: 1, html_url: "https://fixture.test/1", body: "hi" }, 201);
    } else if (path.endsWith("/issues/7/labels")) {
      reply(response, [{ name: "bug" }]);
    } else if (path.includes("/compare/")) {
      reply(response, { files: [], total_commits: 0, commits: [] });
    } else {
      reply(response, []);
    }
  }

  async function model(request: IncomingMessage, response: ServerResponse) {
    const { messages } = chat.parse(await json(request));
    const id = Number(/Acme\/Repo(\d+)/iu.exec(JSON.stringify(messages))?.[1]);
    const tools = messages.filter((message) => message.role === "tool");

    if (tools.length > 0) {
      results.set(
        id,
        tools.map((message) => JSON.stringify(message.content)),
      );
      stream(response, { role: "assistant", content: "done" }, "stop");

      return;
    }

    // Hold the first turn until the second reaches the model, so their tool
    // calls run at the same time.
    started.add(id);

    if (started.size === repositories.length) {
      bothStarted.settle();
    }

    await bothStarted.settled;

    const other = {
      owner: "Acme",
      repo: `Repo${id === repositories[0] ? repositories[1] : repositories[0]}`,
      pullNumber: 7,
    };

    stream(
      response,
      {
        role: "assistant",
        tool_calls: [
          toolCall(0, "addPullRequestComment", { body: "hi" }),
          toolCall(1, "addLabels", { labels: ["bug"] }),
          toolCall(2, "getPullRequest", other),
          toolCall(3, "addPullRequestComment", { ...other, body: "hi" }),
        ],
      },
      "tool_calls",
    );
  }

  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://fixture.test").pathname;

    const handled = path.endsWith("/chat/completions")
      ? model(request, response)
      : github(request, response, path);

    handled.catch(() => {
      reply(response, { message: `Fixture failed on ${path}` }, 500);
    });
  });

  return { server, requests, results };
}

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  return z.custom<AddressInfo>((value) => value instanceof Object).parse(server.address()).port;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await listen(probe);
  probe.close();
  await once(probe, "close");

  return port;
}

async function deliver(origin: string, id: number): Promise<number> {
  const body = JSON.stringify({
    action: "opened",
    pull_request: pullRequest(id),
    repository: {
      id,
      full_name: `Acme/Repo${id}`,
      name: `Repo${id}`,
      private: true,
      default_branch: "main",
      owner: { login: "Acme" },
    },
    installation: { id: installation },
    sender: { id: 10, login: "author", type: "User" },
  });

  const response = await fetch(`${origin}/eve/v1/github`, {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "x-github-event": "pull_request",
      "x-github-delivery": `delivery-${id}`,
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
  });

  return response.status;
}

async function until(
  check: () => boolean | Promise<boolean>,
  failure: () => string,
  deadline = Date.now() + 30_000,
): Promise<void> {
  if (await check()) {
    return;
  }

  if (Date.now() > deadline) {
    throw new Error(failure());
  }

  await sleep(100);
  await until(check, failure, deadline);
}

async function healthy(origin: string): Promise<boolean> {
  const response = await fetch(`${origin}/eve/v1/health`).catch(() => null);

  return response?.ok ?? false;
}

function start(port: number, env: NodeJS.ProcessEnv) {
  const preload = new URL("support/offline-fetch.ts", import.meta.url).href;

  return spawn(process.execPath, [eve, "start", "--port", String(port)], {
    env: { ...env, NODE_OPTIONS: `--import ${preload}` },
    stdio: ["ignore", "ignore", "inherit"],
    // Its own group, because eve starts the server as a child process.
    detached: true,
  });
}

test("concurrent compiled turns each act only on their own signed repository", async () => {
  const fixture = fixtureServer();
  let server: ReturnType<typeof start> | undefined;

  try {
    const fixtureUrl = `http://127.0.0.1:${await listen(fixture.server)}`;
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GITHUB_APP_ID: "123",
      GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }),
      GITHUB_WEBHOOK_SECRET: secret,
      FREELLM_API_KEY: "fixture-model-key",
      FREELLM_API_BASE_URL: `${fixtureUrl}/v1`,
      GITHUB_FIXTURE_URL: fixtureUrl,
      // A developer's .env.local can set this too. Sentry's transport bypasses fetch.
      SENTRY_DSN: fixtureUrl.replace("//", "//public@").concat("/1"),
      SANDBOX_ENABLED: "false",
      EVE_TELEMETRY_DISABLED: "1",
    };

    await promisify(execFile)(process.execPath, [eve, "build", "--skip-sandbox-prewarm"], {
      env,
      maxBuffer: 16 * 1024 * 1024,
    });

    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    server = start(port, env);

    await until(
      () => healthy(origin),
      () => "The compiled server did not become healthy",
    );
    expect(await Promise.all(repositories.map((id) => deliver(origin, id)))).toEqual([200, 200]);
    await until(
      () => fixture.results.size === repositories.length,
      () => `Turns did not finish: ${JSON.stringify(fixture.requests)}`,
    );

    // The model omitted owner, repo, and number; the signed PR supplied them.
    const writes = fixture.requests.filter(({ call }) =>
      /^POST .*(?:comments|labels)$/u.test(call),
    );

    expect(writes.map(({ call, token }) => `${call} ${token}`).toSorted()).toEqual(
      repositories
        .flatMap((id) => [
          `POST /repos/Acme/Repo${id}/issues/7/comments ${id}:write`,
          `POST /repos/Acme/Repo${id}/issues/7/labels ${id}:write`,
        ])
        .toSorted(),
    );

    for (const id of repositories) {
      const [comment, labels, otherRead, otherWrite] = fixture.results.get(id) ?? [];
      expect(comment).toContain("fixture.test/1");
      expect(labels).toContain("bug");
      expect(otherRead).toContain("github_tools.NOT_FOUND");
      expect(otherWrite).toContain("signed");
    }

    // The refused read above is a failure the bot reports when it has a Sentry address.
    expect(fixture.requests.filter(({ call }) => call.includes("/envelope/"))).toEqual([]);
  } finally {
    if (server?.pid && server.exitCode === null) {
      process.kill(-server.pid);
    }

    fixture.server.closeAllConnections();
    fixture.server.close();
  }
});
