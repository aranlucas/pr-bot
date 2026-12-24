# Agent guidance

`coding-standards.md` holds the review criteria that also apply to changes here.

## Verification

Run `pnpm check` (about 10 seconds, no secrets). It does not cover the production sandbox snapshot, a real GitHub App webhook, or model quality.

## GitHub capabilities

- Prefer the GitHub Tools extension over custom tools: add the tool to `include` in `agent/extensions/github.ts` and give every write an approval policy there. Check names in the installed `@github-tools/sdk`.
- Don't switch to a `preset`: presets gain tools in minor releases, including writes the bot must not have.
- Keep `requireApproval` explicit. `'auto'` needs an AI Gateway evaluator unavailable to free-tier Vercel teams, and webhook turns have nobody to answer an approval prompt.
- Write a custom tool, sandbox command, or GitHub wrapper only when no extension tool can do the job, and state that missing capability in the PR.
- Keep branch creation, PR creation and thread resolution out of `include`. The bot once opened and merged its own PR despite instructions, and a thread ID cannot be tied to the signed PR.
- The local review, merge and auto-merge tools exist because the extension's versions omit the reviewed SHA (`commit_id`, `sha`, `expectedHeadOid`). Don't swap them back until upstream supports it.
- Every write must stay bound to the signed webhook's repository and PR. File fixes go only to that PR's same-repository head branch, never the default branch or a fork.
- Keep prompts, review text, tool arguments/results, raw errors and credentials out of the bot's logs and Sentry.

## Dependencies

- Keep `@vercel/connect` a direct dependency: `@github-tools/sdk/connect` imports it but lists it only as an optional peer, so pnpm would drop it.
- When upgrading `@aranlucas/kit-skills`, update its exact permission version in `pnpm-workspace.yaml`.

## Conventions

- **Scripts:** before adding a script file, or a package script that runs one, try in order: an existing tool's flag, its declarative config, a maintained plugin, a one-line package.json command, a Vitest test. A custom script is only for repo-specific behavior: its first comment names the native option it couldn't use and why, it has a test, and the PR quotes that comment.
- **Libraries:** prefer a maintained, typed library over hand-written general-purpose code, starting with existing dependencies. A PR that adds one says why it was picked; a PR that hand-writes what a library covers names the library and why it didn't fit. Use `@octokit/auth-app` for App authentication, and `zod` with `@t3-oss/env-core` for validation.
- **Tests:** before adding one, name the behavior, a credible mistake it catches, and an independently justified expected result. Assert on observable contracts, and do not mirror implementation logic in assertions or mocks. Use integration/E2E tests only for interactions isolated tests cannot establish. Remove temporary scaffolding.
- Never delete or weaken a failing test just to make the suite pass.
