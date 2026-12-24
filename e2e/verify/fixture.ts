// Holds GitHub and the model still so the compiled agent can be driven by hand.
// No native rung serves scripted HTTP; the e2e tests' fixtures live only inside a test.
// Usage: node e2e/verify/fixture.ts <port> <script.json>
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { json, text } from "node:stream/consumers";
import { z } from "zod";

const [port = "", scriptPath = ""] = process.argv.slice(2);

const script = z.object({
  /** Tool calls the scripted model makes, one per step. */
  calls: z.array(z.object({ name: z.string(), input: z.json() })).default([]),
  /** Fields that replace the default pull request's. */
  pull: z.record(z.string(), z.json()).default({}),
  /** GitHub replies by "METHOD /path"; everything else gets the defaults below. */
  github: z.record(z.string(), z.json()).default({}),
});

const chat = z.object({
  messages: z.array(z.object({ role: z.string(), content: z.json().optional() })),
});

const mint = z.object({
  repository_ids: z.array(z.number()).optional(),
  permissions: z.object({ contents: z.string() }).optional(),
});

const repository = { id: 123, full_name: "Acme/App", name: "App", default_branch: "main" };

const pull = {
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
  head: { sha: "head", ref: "feature", repo: repository },
  base: { sha: "base", ref: "main", repo: repository },
};

const check = { id: 1, name: "check", status: "completed", conclusion: "success" };

const commit = {
  sha: "head",
  commit: { message: "Fixture", author: { name: "author" } },
  author: { login: "author" },
};

const defaults: z.infer<typeof script>["github"] = {
  "GET /app": { slug: "fixture-pr" },
  "GET /repos/Acme/App/issues/7": { ...pull, html_url: "https://fixture.test/7" },
  "GET /repos/Acme/App/commits/head/check-runs": { total_count: 1, check_runs: [check] },
  "GET /repos/Acme/App/commits/head/status": { state: "success", total_count: 0, statuses: [] },
  "GET /repos/Acme/App/compare/base...head": { files: [], total_commits: 1, commits: [commit] },
  "GET /repos/Acme/App/compare/main...head": { files: [], total_commits: 1, commits: [commit] },
  "POST /repos/Acme/App/issues/7/comments": { id: 1, html_url: "https://fixture.test/1", body: "" },
  "PUT /repos/Acme/App/pulls/7/merge": { merged: true, sha: "merged", message: "merged" },
};

function reply(response: ServerResponse, body: z.infer<ReturnType<typeof z.json>>) {
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
}

function log(line: string) {
  process.stdout.write(`${line}\n`);
}

async function model(request: IncomingMessage, response: ServerResponse) {
  const { calls } = script.parse(JSON.parse(await readFile(scriptPath, "utf8")));
  const { messages } = chat.parse(await json(request));
  // The session outlives a turn, so count only results since the newest prompt.
  const latest = messages.findLastIndex(({ role }) => role === "user");
  const results = messages.slice(latest).filter(({ role }) => role === "tool");
  const next = calls[results.length];

  if (results.length > 0) {
    log(
      `RESULT ${calls[results.length - 1]?.name ?? "?"} ${JSON.stringify(results.at(-1)?.content)}`,
    );
  }

  const delta = next
    ? {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: `call-${results.length}`,
            type: "function",
            function: { name: next.name, arguments: JSON.stringify(next.input) },
          },
        ],
      }
    : { role: "assistant", content: "done" };

  const chunks = [
    { index: 0, delta, finish_reason: null },
    { index: 0, delta: {}, finish_reason: next ? "tool_calls" : "stop" },
  ].map(
    (choice) =>
      `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "auto", choices: [choice] })}\n\n`,
  );

  response
    .writeHead(200, { "content-type": "text/event-stream" })
    .end(`${chunks.join("")}data: [DONE]\n\n`);

  if (!next) {
    log("TURN DONE");
  }
}

async function github(request: IncomingMessage, response: ServerResponse, path: string) {
  const call = `${request.method ?? "GET"} ${path}`;
  const body = await text(request);
  const overrides = script.parse(JSON.parse(await readFile(scriptPath, "utf8")));
  const currentPull = { ...pull, ...overrides.pull };

  if (path.endsWith("/access_tokens")) {
    const { repository_ids: ids, permissions } = mint.parse(JSON.parse(body || "{}"));

    reply(response, {
      token: `${ids?.join("+") ?? "installation"}:${permissions?.contents ?? "all"}`,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });

    return;
  }

  // The signed webhook body for this pull request, so deliveries match GitHub's state.
  if (path === "/event") {
    reply(response, {
      action: "opened",
      pull_request: currentPull,
      repository: { ...repository, private: true, owner: { login: "Acme" } },
      installation: { id: 42 },
      sender: currentPull.user,
    });

    return;
  }

  log(
    `${call} ${request.headers.authorization?.replace(/^\S+ /u, "").slice(0, 20) ?? "none"} ${body}`,
  );
  reply(
    response,
    overrides.github[call] ??
      (call === "GET /repos/Acme/App/pulls/7" ? currentPull : (defaults[call] ?? [])),
  );
}

createServer((request, response) => {
  const path = new URL(request.url ?? "/", "http://fixture.test").pathname;

  const handled = path.endsWith("/chat/completions")
    ? model(request, response)
    : github(request, response, path);

  handled.catch((error: Error) => {
    log(`FIXTURE ERROR ${path} ${error.message}`);
    response.writeHead(500).end();
  });
}).listen(Number(port), "127.0.0.1", () => {
  log("READY");
});
