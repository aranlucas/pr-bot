# Trusted events

The bot acts only on webhooks that GitHub signed, for people with a standing relationship to the repository.

## Sub-features

- Webhook signature
- Trusted authors and forks
- Drafts and the `pr-bot:paused` label
- Mentions in comments
- A head that the bot has already reviewed

## How to get to it (user POV)

Open or update a pull request, or mention `@aranlucas-pr-bot` in a comment.

## Driving it with signed webhooks

Preconditions: the baseline in [README.md](README.md).

1. Send a good event. It answers `200` and ends with `TURN DONE`.

   ```sh
   set_script '{}'; turn
   ```

2. Send the same event with a wrong signature. It answers `401` and GitHub sees no call.

   ```sh
   event; WAIT=6 send pull_request wrong-secret
   ```

3. Send events that must not start a turn: a stranger, a draft, a paused PR, and a fork PR that someone else caused. Each answers `200` with no `TURN DONE`.

   ```sh
   for PULL in '{"author_association":"NONE"}' '{"draft":true}' '{"labels":[{"name":"pr-bot:paused"}]}'; do echo "$PULL"; set_script "{\"pull\":$PULL}"; WAIT=6 turn; done
   set_script '{"pull":{"head":{"sha":"head","ref":"feature","repo":{"id":9,"full_name":"Fork/App"}}}}'; event '.sender.id = 99'; WAIT=6 send pull_request
   ```

4. Say that the bot already reviewed this head. The log stops after `GET …/reviews`, with no `TURN DONE`.

   ```sh
   set_script '{"github":{"GET /repos/Acme/App/pulls/7/reviews":[{"id":1,"user":{"login":"fixture-pr[bot]"},"commit_id":"head","state":"COMMENTED","submitted_at":"2026-01-01T00:00:00Z"}]}}'; WAIT=6 turn
   ```

5. Mention the bot as the owner. A turn runs. The same comment from a stranger, or without the mention, starts none.

   ```sh
   set_script '{}'
   comment() { event "{action: \"created\", issue: {number: 7, title: \"Fixture\", body: \"\", state: \"open\", user: .sender, pull_request: {url: \"https://fixture.test/7\"}}, comment: {id: 5, body: \"$1\", user: .sender, author_association: \"$2\", html_url: \"https://fixture.test/5\"}, repository, installation, sender}"; send issue_comment; }
   comment '@aranlucas-pr-bot explain' OWNER
   WAIT=6 comment '@aranlucas-pr-bot explain' NONE; WAIT=6 comment 'explain' OWNER
   ```

## Gotchas

- `event` uses the pull request that `set_script` set, so call that first.
