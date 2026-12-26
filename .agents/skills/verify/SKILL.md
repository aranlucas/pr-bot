---
name: verify
description: Verify pr-bot by running the compiled agent against a fake GitHub and a scripted model, then sending it signed webhooks. Use before shipping a change to the webhook filter, tools, write gates, merge policy or model wiring; skip for docs-only or test-only changes.
---

# Verify pr-bot

`pnpm check` covers the suites. This runs the compiled agent and lets you play both outside parties: `e2e/verify/fixture.ts` is GitHub and the model. You script the exact tool calls the model makes, so you can act as a model that ignores its instructions.

No credentials are needed. `e2e/support/offline-fetch.ts` sends GitHub calls to the fixture, refuses every other host and turns Sentry off, so nothing reaches a real service.

## Launch

Run from the repository root, in one zsh or bash shell with Python 3 and lsof. The run builds a copy of your working tree, without ignored files such as `.env.local`, and installs it with a temporary home folder. The checkout, your pnpm store and your settings stay untouched, and two runs can go side by side.

```sh
REPO=$PWD RUN= COPY= SUMS= CHECKED= START= SEAL= OWNED= OPENED= FIXTURE= EVE= FAKE= BOT=
identity() { printf '%s\n' "$REPO" "$RUN" "$COPY" "$EVIDENCE" "$$" "$OWNED" "$OPENED" "$FIXTURE" "$EVE" "$FAKE" "$BOT"; }
prepare_run() {
  EVIDENCE=${VERIFY_EVIDENCE:-$(mktemp -d)} && [ -n "$EVIDENCE" ] && [ ! -L "$EVIDENCE" ] && mkdir -p "$EVIDENCE" &&
    EVIDENCE=$(cd "$EVIDENCE" && pwd -P) && RUN=$(mktemp -d) && [ -n "$RUN" ] && RUN=$(cd "$RUN" && pwd -P) || { RUN=; return 1; }
  COPY=$RUN/app; START=$(identity) && SEAL=$START && printf '%s\n' "$SEAL" > "$RUN/.verify-run"
}
valid_run() {
  [ -n "$RUN" ] && [ -n "$SEAL" ] && [ "$COPY" = "$RUN/app" ] && [ -d "$EVIDENCE" ] && [ ! -L "$EVIDENCE" ] &&
    [ "$(cd "$RUN" && pwd -P)" = "$RUN" ] && [ "$(cd "$EVIDENCE" && pwd -P)" = "$EVIDENCE" ] &&
    [ -f "$RUN/.verify-run" ] && [ ! -L "$RUN/.verify-run" ] && [ "$(identity)" = "$SEAL" ] &&
    printf '%s\n' "$START" | cmp - "$RUN/.verify-run"
}
prepare_run
iso() { env -u PNPM_HOME -u XDG_CONFIG_HOME -u XDG_CACHE_HOME -u XDG_DATA_HOME -u XDG_STATE_HOME HOME="${RUN:?}/home" "$@" < /dev/null; }
files() { (cd "$REPO" && comm -23 <(git ls-files -co --exclude-standard | sort -u) <(git ls-files -d | sort -u)); }
sums() { files | (cd "$REPO" && tr '\n' '\0' | xargs -0 shasum 2> /dev/null); }
port() { node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
remember() {
  local row
  row=$(LC_ALL=C ps -p "$1" -o pid=,ppid=,lstart=) && [ "$(printf '%s\n' "$row" | awk '{print $2}')" = "$$" ] || return 1
  OWNED="${OWNED}
$row"; SEAL=$(identity)
}
inspect_run() {
  valid_run && [ -n "$START" ] || return 1
  case "$(command -v ps):$(command -v lsof):$(command -v python3)" in /*:/*:/*) ;; *) return 1 ;; esac
  LC_ALL=C python3 -I - "$$" "$RUN" "$EVIDENCE" "$OWNED" "$1" "$FAKE" "$BOT" <<'PYTHON'
import os, signal, socket, subprocess, sys
shell, run, evidence, saved, action, *ports = sys.argv[1:]
def lines(*args):
    return subprocess.check_output(args, text=True, errors="replace").splitlines()
rows = [line.split(None, 7) for line in lines("ps","-axww","-o","pid=,ppid=,lstart=,command=")]
ps = {r[0]:r for r in rows if len(r)>=7}
cwd, logs, listeners = {}, set(), {}
for line in lines("lsof","-nP","-d","cwd,1,2","-iTCP","-sTCP:LISTEN","-Fpn"):
    if line.startswith("p"): pid = line[1:]
    if line.startswith("f"): fd = line[1:]
    if line.startswith("n"):
        if fd=="cwd": cwd[pid] = line[1:]
        elif line[1:].startswith((run+"/", evidence+"/")): logs.add(pid)
        elif ":" in line: listeners.setdefault(line.rsplit(":",1)[1],set()).add(pid)
for pid in (shell, str(os.getpid())): assert pid in ps and pid in cwd
owned = set()
for row in saved.splitlines():
    if not row: continue
    pid, parent, *start = row.split()
    assert len(start)==5 and int(pid)>1
    if pid in ps:
        assert ps[pid][2:7]==start
        owned.add(pid)
    else:
        try: os.kill(int(pid),0)
        except ProcessLookupError: continue
        sys.exit("Incomplete ps")
while True:
    children = {p for p,r in ps.items() if r[1] in owned} - owned
    if not children: break
    owned.update(children)
for pid in owned: assert (cwd[pid]+"/").startswith(run+"/")
assert logs <= owned and all(p in owned for p,c in cwd.items() if (c+"/").startswith(run+"/"))
assert all(p in owned or all(x not in r[-1] for x in (run+"/log",run+"/app/")) for p,r in ps.items())
for port in filter(None, ports):
    assert listeners.get(port,set()) <= owned
    if port not in listeners:
        with socket.socket() as sock:
            sock.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
            sock.bind(("127.0.0.1",int(port)))
if action=="stop":
    for pid in owned:
        if ps[pid][1] in owned: continue
        current = lines("ps","-ww","-p",pid,"-o","lstart=,command=")
        assert current[0].split(None,5)==ps[pid][2:]
        os.kill(int(pid),signal.SIGTERM)
for pid in owned: print(*ps[pid][:7])
print("complete")
PYTHON
}
snapshot_run() {
  local rows
  rows=$(inspect_run check) && [ "${rows##*complete}" = "" ] && [ -n "$rows" ] && OWNED=${rows%complete} && SEAL=$(identity)
}
fixture() { cd "$COPY" && HOME=$RUN/home exec node e2e/verify/fixture.ts $FAKE "$RUN/script.json"; }
bot() { cd "$COPY" && HOME=$RUN/home NODE_OPTIONS="--import $COPY/e2e/support/offline-fetch.ts" exec node "$COPY/node_modules/eve/bin/eve.js" start --host 127.0.0.1 --port $BOT; }
launch() {
  valid_run && mkdir -p "$EVIDENCE" "$RUN/home" "$COPY" && echo '{}' > "$RUN/script.json" || return 1
  SUMS=$(sums); files | tar -C "$REPO" -cf - -T - | tar -xf - -C "$COPY" || return 1
  export SANDBOX_ENABLED=false EVE_TELEMETRY_DISABLED=1 SENTRY_DSN= CONTEXT7_API_KEY= FREELLM_API_KEY=verify-model
  export GITHUB_APP_ID=123 GITHUB_WEBHOOK_SECRET=verify-secret GITHUB_APP_PRIVATE_KEY="$(openssl genrsa -traditional 2048 2> /dev/null)"
  (cd "$COPY" && iso pnpm install --frozen-lockfile && iso node_modules/.bin/eve build --skip-sandbox-prewarm) > "$EVIDENCE/build.log" 2>&1 || return 1
  FAKE=$(port); BOT=$(port); export GITHUB_FIXTURE_URL=http://127.0.0.1:$FAKE FREELLM_API_BASE_URL=http://127.0.0.1:$FAKE/v1
  SEAL=$(identity)
  fixture > "$EVIDENCE/github.log" 2>&1 < /dev/null & FIXTURE=$!
  remember "$FIXTURE" || return 1
  bot > "$EVIDENCE/eve.log" 2>&1 < /dev/null & EVE=$!
  remember "$EVE" || return 1
  curl -sf --retry 60 --retry-delay 1 --retry-all-errors http://127.0.0.1:$BOT/eve/v1/health; local answer=$?
  snapshot_run && return "$answer"
}
launch && echo "launch 0"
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
  local child
  child=$(pgrep -P "$EVE") && [ -n "$child" ] && [ "$(lsof -nP -t -iTCP:$FAKE -sTCP:LISTEN)" = "$FIXTURE" ] && echo "fake GitHub is ours" &&
    [ "$(lsof -nP -t -iTCP:$BOT -sTCP:LISTEN)" = "$child" ] && echo "bot is ours" &&
    [ -n "$SUMS" ] && [ "$SUMS" = "$(sums)" ] && echo "build is current" &&
    [ "$(NODE_OPTIONS="--import $COPY/e2e/support/offline-fetch.ts" node -e 'fetch("https://example.com").catch((e) => console.log(e.message, JSON.stringify(process.env.SENTRY_DSN)))')" = 'Blocked outside request to example.com ""' ] && echo "outside calls are refused, Sentry is off"
}
doctor() { CHECKED=; snapshot_run || return 1; checks > "$EVIDENCE/doctor.txt" 2>&1 && CHECKED=1; cat "$EVIDENCE/doctor.txt"; [ -n "$CHECKED" ] || { echo "STOP: Doctor failed"; return 1; }; }
doctor
```

Expect all four lines. The checks stop at the first that fails, and `set_script` and `send` refuse to run until all have passed.

## Drive

[features/README.md](features/README.md) lists each feature. Run the files your change touches, or all three for a change to `agent/lib`, the channel or the Eve version. Then script the tool or state your change adds.

## Evidence

`$EVIDENCE/github.log` holds every call to GitHub and every tool result. It is the proof: a refused write must be missing there, not only reported as blocked.

## Clean up

```sh
cleanup() {
  local live i
  snapshot_run || return 1
  for i in {1..10}; do
    live=$(inspect_run stop) || return 1
    [ "$live" = complete ] && break
    sleep 0.5
  done
  [ "$live" = complete ] && valid_run && rm -rf "${RUN:?}" && [ -d "$EVIDENCE" ] && echo "all processes stopped; evidence kept: $EVIDENCE" && git status --short
}
cleanup
```

Use the same shell. Launch saves child PIDs and start times. Cleanup checks their working directories and descendants. An unrelated log writer blocks cleanup. If ownership or inspection fails, keep the run and logs for inspection. Never retry with a guessed PID.

## Report

Give each script, the log lines that prove the result, and any write that should not have happened. State that GitHub and the model were fakes: review quality, a real GitHub App and the Vercel Sandbox stay unverified. Mentioning the live bot on a real PR needs the user's go-ahead.
