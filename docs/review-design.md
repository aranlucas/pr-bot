# Review design

## Review judgment

The review criteria adapt Matt Pocock's
[Fixing the PR Bottleneck](https://www.youtube.com/watch?v=LlgiOCmFG_w)
(AI Engineer, September 26, 2026): tests should disprove plausible broken
behavior, reviewers need repository-specific standards, and human attention
should follow reversibility and blast radius. Reverting code cannot undo an
external message, charge, or data loss. Green CI therefore cannot authorize
merging an irreversible, broad, or materially uncertain change.

Michael Thiessen's
[PR review agent thread](https://x.com/MichaelThiessen/status/2113346979757523382)
(October 2026) motivated reducing duplicated prompt process rather than adding
review stages. Its reported cost/quality improvement is not a measurement of
this bot. [Standing policy](../agent/instructions.md) owns target, publication,
fix, and merge authority; [review-changes](../agent/skills/review-changes/SKILL.md)
owns review judgment. Prefer a deterministic gate for enforceable invariants;
add prompt rules for demonstrated judgment failures.

The [RADAR paper](https://arxiv.org/pdf/2605.30208), Sections 2.6–2.8, motivates
separating semantic assessment from readiness. An assessment records judgment
at a reviewed SHA; fresh GitHub evidence independently controls the write.
Neither layer replaces branch protection. Mandatory human approval belongs in
GitHub policy, with the App excluded from bypass lists.

## Capability boundaries

Prefer the GitHub Tools extension. Local operations fill specific gaps in the
installed SDK 1.25 / extension 0.16 surface:

| Operation               | Missing native capability                                                                                      |
| ----------------------- | -------------------------------------------------------------------------------------------------------------- |
| Record merge assessment | Structured local review judgment bound to policy version, turn, and signed webhook target.                     |
| Direct squash merge     | The extension merge tool omits GitHub's `sha` precondition; its overrides cannot replace schemas or execution. |
| Enable auto-merge       | The extension tool omits `expectedHeadOid`, so a push could redirect the queue to unreviewed code.             |
| Disable auto-merge      | The extension tool reports success without confirming that the queue entry is gone.                            |
| Resolve App identity    | The extension resolves identity only from a user token; the public Octokit client exposes `GET /app`.          |

GitHub operations reuse the SDK's public client. Extension calls take their token
from eve's `getCurrentAuth`, so it covers the signed repository whatever the model
names; `e2e/compiled-turn.e2e.ts` checks that in the compiled agent, where
concurrent sessions share a process.
Review publication is local too, because the extension's review tool omits
`commit_id`. Revisit these exceptions when upstream supplies the missing
capabilities. Thread resolution stays excluded: its input is only a thread ID, so
no gate can tie it to the signed PR, and authors resolve their own conversations.

The bot once opened and merged its own PR #23 despite instructions forbidding
self-merges. Branch and PR creation are now excluded, and the merge gate checks
commit authorship independently. `requireApproval: false` avoids parking
unattended webhook turns; deterministic predicates deny disallowed reviews and
merges without asking a person. Capability exclusions and GitHub permissions
limit authority even if the model misjudges repository content.

Every CI condition used to pass vacuously in a repository with no CI, or with
only neutral and skipped checks, so a model assessment alone could merge. The
merge gate now needs at least one completed successful check run or commit
status before a direct merge. Approval and queueing also accept a check that is
still running: queueing hands the merge to GitHub only while branch protection
still blocks it, and the bot's own merge needs a completed success. Fork heads
are never approved, queued, or merged, because anyone can open one and PR text
is the main prompt-injection channel. Automatic reviews start only for trusted
authors, with Dependabot identified by its account ID because it has no standing
association. The merge gate itself
does not repeat that check: after a trusted mention, its other conditions apply.

One clean merge used to run the readiness check four times. GitHub reporting a
`CLEAN` merge state now goes straight to the merge tool, whose check runs
immediately before the pinned write and is the one that counts. The approval
gate keeps its own check because a published approval can satisfy branch
protection by itself.

File fixes use `createOrUpdateFile`, one commit per call, and are checked by CI
after committing. The tool commits to the default branch when `branch` is
omitted, so its approval gate requires the current PR's head branch, read fresh
from GitHub, and denies fork heads. The file SHA guards content, but nothing
binds the commit to the reviewed head SHA. Refresh-before-write remains an
instruction-level race mitigation. Bot-authored commits always need human review and merge.

## Conversation and publication

A final assistant reply appeared on
[Shipshape PR #111 after it merged](https://github.com/aranlucas/shipshape-mcp/pull/111#issuecomment-6236400129).
Eve's default reply delivery caused it. The channel suppresses
that automatic delivery for PR conversations while retaining issue replies;
explicit tool writes still need their own freshness controls.

Native threads and one updated timeline summary keep review history in GitHub.
A model repeated a successful summary-create call, so its tool result now points
to the existing comment ID. This discourages repeats but cannot enforce exactly
one summary across concurrent events or ambiguous write outcomes.

Short, evidence-linked findings and explicit reconsider/verify paths were
informed by observational studies:
[Cynthia et al.](https://arxiv.org/abs/2607.21997v2) found code suggestions strongly
associated with resolution; [Lin et al.](https://arxiv.org/abs/2607.03316v2) found
invalid, redundant, out-of-scope, and intent-misaligned feedback often rejected.
These findings motivate interaction design, not a claimed success rate for PR Bot.

## Portfolio boundary

[Shipshape](https://github.com/aranlucas/shipshape-mcp) owns portfolio adoption
and shared prevention; PR Bot owns one PR's review and merge decision. A root
`coding-standards.md` is an adoption signal, not proof of review quality. A
confirmed process gap can motivate a separate reviewed standards/catalog change
with its triggering case and intended check. Changing this repository does not
publish Shipshape's catalog, and current adoption results do not prove recurrence.
