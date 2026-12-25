---
name: verify
description: Verify pr-bot by running the compiled agent against a fake GitHub and a scripted model, then sending it signed webhooks. Use before shipping a change to the webhook filter, tools, write gates, merge policy or model wiring; skip for docs-only or test-only changes.
---

# Verify pr-bot

`pnpm check` covers the suites. This runs the compiled agent and lets you play both outside parties: `e2e/verify/fixture.ts` is GitHub and the model. You script the exact tool calls the model makes, so you can act as a model that ignores its instructions.

No credentials are needed. `e2e/support/offline-fetch.ts` sends GitHub calls to the fixture, refuses every other host and turns Sentry off, so nothing reaches a real service.

## Launch

Run from the repository root, in one zsh or bash shell. The run builds a copy of your working tree, without ignored files such as `.env.local`, and installs it with a temporary home folder. The checkout, your pnpm store and your settings stay untouched, and two runs can go side by side.

```sh
REPO=$PWD; EVIDENCE=${VERIFY_EVIDENCE:-$(mktemp -d)}; RUN=$(mktemp -d) && : > "$RUN/.verify-run" || RUN=; COPY=$RUN/app CHECKED=
iso() { env -u PNPM_HOME -u XDG_CONFIG_HOME -u XDG_CACHE_HOME -u XDG_DATA_HOME -u XDG_STATE_HOME HOME="${RUN:?}/home" "$@" < /dev/null; }
files() { (cd "$REPO" && comm -23 <(git ls-files -co --exclude-standard | sort -u) <(git ls-files -d | sort -u)); }
sums() { files | (cd "$REPO" && tr '\n' '\0' | xargs -0 shasum 2> /dev/null); }
port() { node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
tree() { local p; for p in $(pgrep -P $1); do echo $p; tree $p; done; }
track() { ps -ww -o pid=,lstart=,command= -p "$( (echo $1; tree $1) | paste -sd, -)" >> "$RUN/procs"; }
strays() { ps -axww -o pid=,lstart=,command= | grep -F "${RUN:?}/" | grep -vF 'grep -F' >> "$RUN/procs"; }   # runs from this run's folder, but Launch was interrupted before it was recorded
alive() { ps -ww -o pid=,lstart=,command= -p "$(awk '{print $1}' "$RUN/procs" | sort -u | paste -sd, -)" 2> /dev/null | grep -Fxf "$RUN/procs" | awk '{print $1}'; }
fixture() { cd "$COPY" && HOME=$RUN/home exec node e2e/verify/fixture.ts $FAKE "$RUN/script.json"; }
bot() { cd "$COPY" && HOME=$RUN/home NODE_OPTIONS="--import $COPY/e2e/support/offline-fetch.ts" exec node "$COPY/node_modules/eve/bin/eve.js" start --host 127.0.0.1 --port $BOT; }
launch() {
  [ -n "$RUN" ] && mkdir -p "$EVIDENCE" "$RUN/home" "$COPY" && : > "$RUN/procs" && echo '{}' > "$RUN/script.json" || return 1
  SUMS=$(sums); files | tar -C "$REPO" -cf - -T - | tar -xf - -C "$COPY" || return 1
  export SANDBOX_ENABLED=false EVE_TELEMETRY_DISABLED=1 SENTRY_DSN= CONTEXT7_API_KEY= FREELLM_API_KEY=verify-model
  export GITHUB_APP_ID=123 GITHUB_WEBHOOK_SECRET=verify-secret GITHUB_APP_PRIVATE_KEY="$(openssl genrsa -traditional 2048 2> /dev/null)"
  (cd "$COPY" && iso pnpm install --frozen-lockfile && iso node_modules/.bin/eve build --skip-sandbox-prewarm) > "$EVIDENCE/build.log" 2>&1 || return 1
  FAKE=$(port); BOT=$(port); export GITHUB_FIXTURE_URL=http://127.0.0.1:$FAKE FREELLM_API_BASE_URL=http://127.0.0.1:$FAKE/v1
  fixture > "$EVIDENCE/github.log" 2>&1 < /dev/null & FIXTURE=$!
  bot > "$EVIDENCE/eve.log" 2>&1 < /dev/null & EVE=$!
  curl -sf --retry 60 --retry-delay 1 --retry-all-errors http://127.0.0.1:$BOT/eve/v1/health; local answer=$?
  track $FIXTURE; track $EVE; return $answer
}
launch; echo " launch $?"
```

`"ok":true` and `launch 0` mean something answers; Doctor proves that it is this bot. If not, read `build.log` and `eve.log` in `$EVIDENCE`, clean up and stop. After changing `agent/`, clean up and launch again.

## Helpers

```sh
checked() { [ -n "$CHECKED" ] || { echo "STOP: Doctor has not passed" >&2; return 1; }; }
set_script() { checked && printf '%s\n' "$1" > "$RUN/script.json"; }
# send EVENT [secret]: sign event.json, deliver it, wait for the turn, print what GitHub and the model saw
send() {
  checked || return
  local before=$(wc -l < "$EVIDENCE/github.log") i
  curl -s -o /dev/null -w 'webhook %{http_code}\n' -H 'content-type: application/json' -H "x-github-event: $1" -H "x-github-delivery: $(uuidgen)" \
    -H "x-hub-signature-256: sha256=$(openssl dgst -sha256 -hmac "${2:-verify-secret}" -r < "$RUN/event.json" | cut -d' ' -f1)" \
    --data-binary @"$RUN/event.json" http://127.0.0.1:$BOT/eve/v1/github
  for i in $(seq ${WAIT:-40}); do tail -n +$((before + 1)) "$EVIDENCE/github.log" | grep -q 'TURN DONE' && break; sleep 0.5; done
  tail -n +$((before + 1)) "$EVIDENCE/github.log"
}
event() { curl -s http://127.0.0.1:$FAKE/event | jq -c "${1:-.}" > "$RUN/event.json"; }
turn() { event; send pull_request; }
```

`set_script` sets the model's tool calls in order (`calls`), fields that replace those of PR #7 of Acme/App (`pull`), and GitHub replies by `"METHOD /path"` (`github`). It is read on every request. An unlisted path answers `[]`. Log lines show the call, the token's repository and access, and the body. `RESULT` lines show what the model got back.

## Doctor

```sh
checks() {
  [ "$(lsof -nP -t -iTCP:$FAKE -sTCP:LISTEN)" = $FIXTURE ] && echo "fake GitHub is ours" &&
    [ "$(lsof -nP -t -iTCP:$BOT -sTCP:LISTEN)" = "$(pgrep -P $EVE)" ] && echo "bot is ours" &&
    [ -n "$SUMS" ] && [ "$SUMS" = "$(sums)" ] && echo "build is current" &&
    [ "$(NODE_OPTIONS="--import $COPY/e2e/support/offline-fetch.ts" node -e 'fetch("https://example.com").catch((e) => console.log(e.message, JSON.stringify(process.env.SENTRY_DSN)))')" = 'Blocked outside request to example.com ""' ] && echo "outside calls are refused, Sentry is off"
}
doctor() { CHECKED=; checks > "$EVIDENCE/doctor.txt" 2>&1 && CHECKED=1; cat "$EVIDENCE/doctor.txt"; [ -n "$CHECKED" ] || { echo "STOP: Doctor failed"; return 1; }; }
doctor
```

Expect all four lines. The checks stop at the first that fails, and `set_script` and `send` refuse to run until all have passed.

## Drive

[features/README.md](features/README.md) lists each feature. Run the files your change touches, or all three for a change to `agent/lib`, the channel or the Eve version. Then script the tool or state your change adds.

## Evidence

`$EVIDENCE/github.log` holds every call to GitHub and every tool result. It is the proof: a refused write must be missing there, not only reported as blocked.

## Clean up

```sh
strays; alive | xargs kill 2> /dev/null; for i in 1 2 3 4 5 6 7 8 9 10; do [ -z "$(alive)" ] && break; sleep 0.5; done
alive | xargs kill -9 2> /dev/null; sleep 0.2; [ -z "$(alive)" ] && echo "all processes stopped"
lsof -nP -iTCP:$FAKE,$BOT -sTCP:LISTEN || echo "ports free"
[ -f "${RUN:?}/.verify-run" ] && rm -rf "$RUN"; ls "$EVIDENCE"; echo "evidence: $EVIDENCE"; git status --short
```

Expect `all processes stopped` and `ports free`. This also works after a crash: it stops the processes in `$RUN/procs` and any other that runs from `$RUN`.

## Report

Give each script, the log lines that prove the result, and any write that should not have happened. State that GitHub and the model were fakes: review quality, a real GitHub App and the Vercel Sandbox stay unverified. Mentioning the live bot on a real PR needs the user's go-ahead.
