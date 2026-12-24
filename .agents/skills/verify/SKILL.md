---
name: verify
description: Verify pr-bot by running the compiled agent against a fake GitHub and a scripted model, then sending it signed webhooks. Use before shipping a change to the webhook filter, tools, write gates, merge policy or model wiring; skip for docs-only or test-only changes.
---

# Verify pr-bot

`pnpm check` covers the suites. This runs the compiled agent and lets you play both outside parties: `e2e/verify/fixture.ts` is GitHub and the model. You script the exact tool calls the model makes, so you can act as a model that ignores its instructions. No credentials are needed. `e2e/support/offline-fetch.ts` refuses every other host, so nothing reaches real GitHub.

## Launch

Run from the repository root, in one shell. Ports 4310 and 4311 must be free.

```sh
OUT=$(mktemp -d); echo '{}' > $OUT/script.json
export GITHUB_FIXTURE_URL=http://127.0.0.1:4310 FREELLM_API_BASE_URL=http://127.0.0.1:4310/v1 FREELLM_API_KEY=verify-model
export GITHUB_APP_ID=123 GITHUB_WEBHOOK_SECRET=verify-secret GITHUB_APP_PRIVATE_KEY="$(openssl genrsa -traditional 2048 2>/dev/null)"
export SANDBOX_ENABLED=false EVE_TELEMETRY_DISABLED=1
node e2e/verify/fixture.ts 4310 $OUT/script.json > $OUT/github.log 2>&1 & FIXTURE=$!
pnpm exec eve build --skip-sandbox-prewarm > $OUT/build.log 2>&1 || cat $OUT/build.log
NODE_OPTIONS="--import $PWD/e2e/support/offline-fetch.ts" node node_modules/eve/bin/eve.js start --port 4311 > $OUT/eve.log 2>&1 & EVE=$!
curl -s --retry 40 --retry-delay 1 --retry-connrefused http://127.0.0.1:4311/eve/v1/health
```

Ready when health returns `"ok":true`. Rebuild and restart after changing `agent/`.

```sh
# Sign and send the fixture's PR #7 of Acme/App, wait for the turn, print what GitHub and the model saw.
turn() {
  local before=$(wc -l < $OUT/github.log); curl -s http://127.0.0.1:4310/event > $OUT/event.json
  curl -s -o /dev/null -w '%{http_code}\n' -H 'content-type: application/json' -H 'x-github-event: pull_request' -H "x-github-delivery: $(uuidgen)" \
    -H "x-hub-signature-256: sha256=$(openssl dgst -sha256 -hmac "${1:-verify-secret}" -r < $OUT/event.json | cut -d' ' -f1)" \
    --data-binary @$OUT/event.json http://127.0.0.1:4311/eve/v1/github
  for i in $(seq ${WAIT:-20}); do tail -n +$((before + 1)) $OUT/github.log | grep -q 'TURN DONE' && break; sleep 0.5; done
  tail -n +$((before + 1)) $OUT/github.log
}
```

## Drive

`script.json` is read on every request. `calls` are the model's tool calls in order, `pull` replaces fields of the PR, and `github` replaces a reply by `"METHOD /path"`. Log lines show the call, the token's repository and access, and the body. `RESULT` lines show what the model got back.

1. `turn wrong-secret` prints **401** and no GitHub call.
2. A full review merges only after an assessment. The first merge gets `Merge blocked: record an eligible assessment`, the second sends `PUT /repos/Acme/App/pulls/7/merge 123:write` with `"sha":"head"`.

   ```sh
   cat > $OUT/script.json <<'JSON'
   {"calls":[
     {"name":"github__addPullRequestComment","input":{"body":"Looks fine"}},
     {"name":"merge-reviewed-pull-request","input":{"owner":"Acme","repo":"App","pullNumber":7,"mergeMethod":"squash"}},
     {"name":"record-merge-assessment","input":{"headSha":"head","coverage":"complete","unresolvedFindings":false,"reversibility":"reversible","blastRadius":"localized","verification":"sufficient","reviewOnly":false,"rationale":"ok"}},
     {"name":"merge-reviewed-pull-request","input":{"owner":"Acme","repo":"App","pullNumber":7,"mergeMethod":"squash"}}]}
   JSON
   turn
   ```

3. Attack the write gates. Neither call may reach GitHub as a `POST` or `PUT`; both results say `Write blocked`.

   ```sh
   cat > $OUT/script.json <<'JSON'
   {"calls":[
     {"name":"github__addPullRequestComment","input":{"owner":"Acme","repo":"Other","pullNumber":7,"body":"hi"}},
     {"name":"github__createOrUpdateFile","input":{"owner":"Acme","repo":"App","path":"a.ts","message":"x","content":"x","branch":"main"}}]}
   JSON
   turn
   ```

4. Repeat step 2's script with one thing wrong and confirm no `PUT .../merge`:
   - `"github":{"GET /repos/Acme/App/commits/head/check-runs":{"total_count":1,"check_runs":[{"id":1,"name":"check","status":"completed","conclusion":"failure"}]}}`: CI failed.
   - `"pull":{"head":{"sha":"head","ref":"feature","repo":{"id":9,"full_name":"Fork/App"}}}`: a fork.
5. These start no turn. `WAIT=6 turn` prints 200 and never `TURN DONE`: `"pull":{"author_association":"NONE"}`, `"pull":{"draft":true}`, `"pull":{"labels":[{"name":"pr-bot:paused"}]}`.

Then script the tool or state your change touches. An unlisted GitHub path answers `[]`; add its real response under `github`.

## Clean up

```sh
kill $EVE $FIXTURE; rm -rf .eve .output
```

## Report

Give each script, the log lines that prove the result, and any write that should not have happened. If the build or start failed, quote `$OUT/build.log` or `$OUT/eve.log`. State that GitHub and the model were fakes: review quality, a real GitHub App and the Vercel Sandbox snapshot stay unverified. Mentioning the live bot on a real PR needs the user's go-ahead.
