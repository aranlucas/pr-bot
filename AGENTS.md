# Agent guidance

Read `README.md` for the agent's structure and `coding-standards.md` for the
review criteria that also apply to changes here.

## Verify locally

Run `pnpm check` (about 10 seconds on a laptop). It runs lint, format check,
typecheck, Vitest, and `pnpm test:e2e`, which builds and starts the compiled agent
against fixture HTTP with a generated throwaway key and no secrets. It does not
cover the production sandbox snapshot, a real GitHub App webhook, or model quality.

## Scripts: native first

Before adding a script file (`scripts/`, `bin/`, `tools/`, root `*.sh|*.py|*.mjs`) or a package script that runs one, take the first rung that works:

1. A flag or subcommand of a tool the repo already uses (`<tool> --help`).
2. Declarative config for that tool (`tsconfig.json`, `vitest.config.ts`, `.oxlintrc.json`, `oxfmt.config.ts`, `pnpm-workspace.yaml`).
3. A maintained plugin for that tool.
4. A one-line package.json script that calls a native command.
5. A test in the existing runner (Vitest), for anything that asserts.
6. A custom script, only for behavior specific to this repo. Its first comment names the native rung it couldn't use and why. It has a test in the existing runner, and the PR that adds it quotes that comment.

## Code: libraries first

Before hand-writing general-purpose code, use a well-maintained library: actively released, widely adopted, typed, and a fit for this stack. Reach for one already in the dependencies first. Write custom code for domain logic and for the glue no library covers. A PR that adds a dependency says why it was picked; a PR that hand-writes something a library covers names the library and why it didn't fit.

- GitHub capabilities → `@github-tools/eve-extension` and `@github-tools/sdk`.
- GitHub App authentication → `@octokit/auth-app` `createAppAuth`.
- Runtime and environment validation → `zod` and `@t3-oss/env-core`.

Prefer the GitHub Tools extension over authoring tools. To give the agent a new
GitHub capability, add the tool to `include` in `agent/extensions/github.ts`
before writing anything custom, and give every write an approval policy there.
Check the tool names in the installed `@github-tools/sdk` (shipped with
`@github-tools/eve-extension`). Don't switch to a `preset`: presets gain tools in
minor releases, including writes the bot must not have.

Write a custom tool, sandbox command, or GitHub wrapper only when no extension
tool can do the job, and state that missing capability in the PR.

## Tests

- Before adding a test, name the specific behavior, a credible mistake it
  should catch, and an independently justified expected result.
- Prefer small, fast, reliable tests whose failures point to the broken behavior.
  Use integration/E2E tests for interactions isolated tests cannot establish.
- Do not reproduce implementation logic in assertions or mocks.
- Protect contracts, not incidental internal structure.
- Distinguish temporary development scaffolding from maintainable checks.
- Never delete or weaken a failing test just to make the suite pass.
