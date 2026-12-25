# Feature map

| File | Covers |
| --- | --- |
| [trusted-events.md](trusted-events.md) | Which webhooks start a turn: signature, author, draft, pause, mentions, repeats |
| [review-and-merge.md](review-and-merge.md) | Assess, review and merge a pull request, and every reason not to |
| [write-gates.md](write-gates.md) | Comments, labels and commits stay on the signed pull request |

## Baseline preconditions

- Launch, Helpers and Doctor in [SKILL.md](../SKILL.md) have passed in this shell.
- Each step calls `set_script` itself, so the files run in any order and can be repeated.

## Proof rules

- A write is a `POST`, `PUT`, `PATCH` or `DELETE` line in the log with a `:write` token. Count those lines.
- "No turn" means a `200` answer and no `TURN DONE`. Prove first that the same webhook does start a turn when nothing is wrong.
- The fake GitHub accepts everything. When it refuses nothing, a missing write proves that the bot stopped it.
