// Preloaded into the compiled server by compiled-turn.e2e.ts. GitHub Tools and
// eve's channel fix GitHub's host, so send it to the fixture server instead, and
// refuse every other host so the test never leaves this machine.
// Sentry's transport does not use fetch, and eve loads the checkout's .env.local, which
// can hold a real address. An empty value that is already set wins over that file.
process.env.SENTRY_DSN = "";

const real = globalThis.fetch;

const fixture = process.env.GITHUB_FIXTURE_URL ?? "";

globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);

  if (url.hostname === "api.github.com") {
    const target = `${fixture}${url.pathname}${url.search}`;

    return real(new Request(target, request));
  }

  if (url.hostname === "localhost" || url.hostname === "127.0.0.1") {
    return real(request);
  }

  return Promise.reject(new Error(`Blocked outside request to ${url.host}`));
};
