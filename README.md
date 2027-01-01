<img src="assets/icon.svg" width="64" height="64" alt="">

# PR Bot

An [Eve](https://eve.dev/docs) agent that reviews GitHub pull requests, posts findings, commits localized fixes, and merges eligible changes. It runs as a GitHub App on Vercel. Repository metadata and patches go to the configured model service; public documentation searches must exclude private code and PR text.

![A small inspection arm examines changes where two branches meet.](docs/images/cover.jpg)

## Development

Use the Node.js version in `.node-version` and the pnpm version in `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm dev                    # https://pr-bot.localhost proxies Eve on port 2000
                            # without Infisical access: NO_INFISICAL=true and put values in .env.local
pnpm check                  # no secrets needed
```

Varlock reads the `/pr-bot` folder in Infisical using [the environment schema](.env.schema).
Use `PORTLESS=0 pnpm dev` when a local webhook tunnel connects to Eve directly.

## Use

- An open, non-draft PR from the repository owner, an organization member or a collaborator is reviewed when opened, reopened, marked ready or updated. Dependabot counts for its own branches.
- The same people can mention `@aranlucas-pr-bot` on an issue or PR to explain a finding, verify or apply a fix, "review only", "pause reviews" or "resume reviews". GitHub can report a private organization membership as `CONTRIBUTOR`, which is not trusted; make it public or add the person as a collaborator.
- Applying the `pr-bot:paused` label directly **does not cancel an existing GitHub auto-merge request**; disable that on GitHub as well.
- The bot never merges fork PRs, PRs with its own commits, or heads without a successful check. A human must.
- Auto-merge queueing requires **Allow auto-merge**, a branch protection rule (not only a ruleset) with at least one approval and **Dismiss stale pull request approvals when new commits are pushed**, and the App excluded from bypass lists.

## Configuration

[.env.schema](.env.schema) lists the variables and [agent/lib/env.ts](agent/lib/env.ts) defines the required ones. Set them for both Production and Preview; builds validate them too.

- **FreeLLMAPI:** set **Min context window** to **128k** to match the agent's 131,072-token window, and change both together. For web search, enable **MCP server** under **Keys → Agent compatibility**, add a search provider key, and enable its engine under **Models → Search**.
- **Sandbox:** `SANDBOX_ENABLED=true` gives reviews a checkout and shell/file tools in a Vercel Sandbox. Use the same value at build and runtime, and redeploy after changing it. The flag does not control build snapshot preparation or billing.
- Restart the process after changing the App slug.

## Set up the GitHub App

1. Grant repository **Contents**, **Issues**, and **Pull requests** read/write; **Checks** and **Commit statuses** read.
2. Subscribe to **Issue comment**, **Pull request review comment**, **Issues**, and **Pull request** events.
3. Set the webhook URL to `https://YOUR-DEPLOYMENT/eve/v1/github`. Keep signature verification enabled and allow GitHub webhooks through any Deployment Protection.
4. Install the App on the repositories it manages. After adding permissions or events, accept them under [your installations](https://github.com/settings/installations) → **Configure**.

## Deploy and debug

```sh
pnpm exec eve link --project pr-bot --non-interactive
pnpm exec eve deploy
```

Check `/eve/v1/health` for `{"ok":true}`, then mention the bot on a disposable issue and confirm the reply. A webhook 200 confirms delivery, not a completed turn.

```sh
vercel agent-runs list --project pr-bot --scope aranlucas-projects --since 1h --json
vercel logs --project pr-bot --scope aranlucas-projects --since 30m --query '<session-id>' --json
```

- Search logs for `pr-bot.runtime` or `pr-bot.model-stream`. Confirm publication on GitHub rather than inferring it from a completed trace.
- Before redelivering a webhook, check the session and GitHub for accepted work or published output; redelivery can duplicate a write.
- `429 Concurrency limit exceeded` during a build: stop only sandboxes whose sessions are confirmed idle, then retry.
- `Session checkpoint sandbox provider state is incompatible`: test in a new issue or PR.
