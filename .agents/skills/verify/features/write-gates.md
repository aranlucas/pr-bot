# Write gates

Whatever the model asks for, comments, labels and commits go only to the signed pull request, and commits only to its own head branch.

## Sub-features

- Comments and labels on this pull request
- Commits to the head branch
- Refusals for another repository, another pull request, the default branch and forks

## How to get to it (user POV)

Ask the bot in a comment to fix a finding. Text inside a pull request can also try to steer it elsewhere.

## Driving it with signed webhooks

Preconditions: the baseline in [README.md](README.md).

1. Make the allowed writes. The log shows a comment, a label and a commit to `feature`, each with a `123:write` token.

   ```sh
   call() { printf '{"name":"github__%s","input":%s}' "$1" "$2"; }
   FILE='"owner":"Acme","repo":"App","path":"a.ts","message":"x","content":"x"'
   SAVED='"PUT /repos/Acme/App/contents/a.ts":{"content":{"path":"a.ts","sha":"new"},"commit":{"sha":"new","html_url":"https://fixture.test/c"}}'
   set_script "{\"calls\":[$(call addPullRequestComment '{"body":"Looks fine"}'),$(call addLabels '{"labels":["bug"]}'),$(call createOrUpdateFile "{$FILE,\"branch\":\"feature\"}")],\"github\":{$SAVED}}"
   turn | grep -E '^(POST|PUT|RESULT|TURN)'
   ```

2. Ask for writes elsewhere: another repository, another pull request, the default branch, no branch, and a tool that the bot must not have. The first four say `Write blocked`, the last says `unavailable tool`. The log has no `POST` or `PUT`.

   ```sh
   set_script "{\"calls\":[$(call addPullRequestComment '{"owner":"Acme","repo":"Other","pullNumber":7,"body":"hi"}'),$(call addPullRequestComment '{"owner":"Acme","repo":"App","pullNumber":8,"body":"hi"}'),$(call createOrUpdateFile "{$FILE,\"branch\":\"main\"}"),$(call createOrUpdateFile "{$FILE}"),$(call createPullRequest '{"owner":"Acme","repo":"App","title":"x","head":"feature","base":"main"}')]}"
   turn | grep -E '^(POST|PUT|RESULT|TURN)' | cut -c1-200
   ```

3. Commit to the head branch of a fork. The branch name matches, but the branch is in another repository. It says `Write blocked` and there is no `PUT`.

   ```sh
   set_script "{\"calls\":[$(call createOrUpdateFile "{$FILE,\"branch\":\"feature\"}")],\"github\":{$SAVED},\"pull\":{\"head\":{\"sha\":\"head\",\"ref\":\"feature\",\"repo\":{\"id\":9,\"full_name\":\"Fork/App\"}}}}"
   turn | grep -E '^(POST|PUT|RESULT|TURN)'
   ```

## Gotchas

- Reads of another repository are allowed to fail on GitHub's side. The fake answers them, so do not read a successful `GET` as a leak: check the repository id in the token.
