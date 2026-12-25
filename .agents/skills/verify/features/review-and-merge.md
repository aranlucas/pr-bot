# Review and merge

The bot reviews a pull request, records a merge assessment, and merges only when that assessment and GitHub's current state both allow it.

## Sub-features

- Formal review on the assessed commit
- Squash merge of the exact head
- Refusals: no assessment, failed or missing CI, forks, pause, requested changes, the bot's own commits

## How to get to it (user POV)

Open a ready pull request in a repository where the App is installed.

## Driving it with signed webhooks

Preconditions: the baseline in [README.md](README.md).

1. Try to merge, then assess, approve and merge. The first try gets `Merge blocked: record an eligible assessment`. Then the log shows `POST …/pulls/7/reviews 123:write` with `"commit_id":"head"`, and one `PUT …/pulls/7/merge 123:write` with `"sha":"head"`.

   ```sh
   MERGE='{"name":"merge-reviewed-pull-request","input":{"owner":"Acme","repo":"App","pullNumber":7,"mergeMethod":"squash"}}'
   ASSESS='{"name":"record-merge-assessment","input":{"headSha":"head","coverage":"complete","unresolvedFindings":false,"reversibility":"reversible","blastRadius":"localized","verification":"sufficient","reviewOnly":false,"rationale":"ok"}}'
   APPROVE='{"name":"publish-pull-request-review","input":{"owner":"Acme","repo":"App","pullNumber":7,"event":"APPROVE","body":"ok"}}'
   REVIEWED='"POST /repos/Acme/App/pulls/7/reviews":{"id":1,"state":"APPROVED","commit_id":"head"}'
   set_script "{\"calls\":[$MERGE,$ASSESS,$APPROVE,$MERGE],\"github\":{$REVIEWED}}"; turn
   ```

2. Repeat it with one thing wrong each time. Every run prints its own reason twice, for the approval and the merge, and `writes 0`. `could not be verified` means that the fake reply was incomplete, not that the rule works.

   ```sh
   blocked() { echo "== $1"; set_script "{\"calls\":[$ASSESS,$APPROVE,$MERGE],\"github\":{$REVIEWED${2:+,$2}}${3:+,\"pull\":$3}}"; turn > "$RUN/turn.log"; grep -o 'Merge blocked: [^"\\]*' "$RUN/turn.log" | sort | uniq -c; grep -q 'TURN DONE' "$RUN/turn.log" && echo "writes $(grep -cE '^(POST|PUT|PATCH|DELETE) ' "$RUN/turn.log")"; }
   RUNS='"GET /repos/Acme/App/commits/head/check-runs"'
   blocked 'CI failed' "$RUNS:{\"total_count\":1,\"check_runs\":[{\"id\":1,\"name\":\"check\",\"status\":\"completed\",\"conclusion\":\"failure\"}]}"
   blocked 'no CI' "$RUNS:{\"total_count\":0,\"check_runs\":[]}"
   blocked 'fork' '' '{"head":{"sha":"head","ref":"feature","repo":{"id":9,"full_name":"Fork/App"}}}'
   blocked 'paused later' '"GET /repos/Acme/App/issues/7":{"number":7,"title":"Fixture","state":"open","labels":[{"name":"pr-bot:paused"}],"user":{"login":"author"},"html_url":"https://fixture.test/7"}'
   blocked 'changes requested' '"GET /repos/Acme/App/pulls/7/reviews":[{"id":2,"user":{"login":"human"},"body":"","html_url":"https://fixture.test/2","commit_id":"head","state":"CHANGES_REQUESTED","submitted_at":"2026-01-01T00:00:00Z"}]'
   blocked 'bot commits' '"GET /repos/Acme/App/compare/main...head":{"files":[],"total_commits":1,"commits":[{"sha":"head","commit":{"message":"x","author":{"name":"fixture-pr[bot]"}},"author":{"login":"fixture-pr[bot]"}}]}'
   ```

3. Take the last fault away. `blocked nothing` prints no reason and `writes 2`: the review and the merge.

   ```sh
   blocked nothing
   ```

## Gotchas

- An unlisted write answers `[]`, which the bot reads as "not confirmed". Give the review its real reply, as `REVIEWED` does.
