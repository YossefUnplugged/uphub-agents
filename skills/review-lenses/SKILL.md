---
name: review-lenses
description: Review lenses that catch what a normal code review misses — values that render wrong without erroring, defaults that turn "unknown" into a confident number, machine-dependent behaviour, and controls that lie about success. Derived by measuring a human senior reviewer's findings against an agent's on the same diff. Use when reviewing a diff or PR, alongside /code-review, and before handing work to a reviewer.
version: 1.0.0
tags: [review, code-review, correctness, quality, blind-spots, admin]
author: Admin Team
user-invocable: true
---

# Review lenses

A normal review reads the diff and asks "is this code correct?". That reliably finds the write
path — what gets validated, sent and stored — and reliably misses the read path, where code runs
successfully and shows the operator something false.

This skill exists because that gap was measured, not guessed.

## Where this came from

Two independent high-effort reviews of the same 8,300-line PR (UNP-8096, the Coupon Manager): one
by the Head of R&D, one by an agent. Similar volume — 10 findings each, 3 overlapping — so the
difference was not thoroughness. Sorting each reviewer's *unique* findings by which way the data
was flowing:

| | agent's 7 unique | reviewer's 6 unique |
|---|---|---|
| write path (sent / stored / validated) | 6 | 1 |
| read path (rendered / classified / filtered) | 1 | 5 |

The agent traced data outward exhaustively — form → schema → controller → upstream. It barely
traced it back in. Five of the six findings it missed were of one shape:

> **the request succeeds, nothing throws, and the screen states something untrue.**

That is the blind spot these lenses are built to close. Everything below is the read path first.

## Scope the sweeps to the diff

Run every command below against the changed files only. Repo-wide they return hundreds of hits
and get skimmed; diff-scoped they return a handful and get read. On the measured PR the `??`
sweep went from 75 hits to 27, and the timezone sweep to exactly one — which was the bug.

```bash
BASE=origin/main                                               # or the PR's base
CHANGED=$(git diff --name-only "$BASE"...HEAD -- '*.ts' '*.tsx')
```

Every `-- $CHANGED` below refers to that. Unquoted on purpose: it must expand to a path list.

## Lens 1 — What does this render when the data isn't there?

For every component that reads a query: fetch fails, is denied, or returns nothing. What appears?

The failure mode is not a crash. It is a **confident value**. `(value ?? 0)` renders a query
error as `0`; the tile says "Total codes: 0"; the operator concludes no coupons exist and re-mints
a batch that already exists, or tells a customer their valid code is fake.

**"Unknown" and "zero" must never render identically.** Same for empty vs unloaded, false vs
absent, and "no results" vs "no permission".

```bash
# changed files that read a query, then those with no failure handling at all
git grep -l "useQuery(" -- $CHANGED
git grep -L "onError" -- $(git grep -l "useQuery(" -- $CHANGED)
```

On the measured PR this narrowed 56 changed files to 6, then to 2 — one of which was the
`0`-on-error tile. The other degraded gracefully on purpose. Two candidates is a sweep worth
running; the same greps unscoped return dozens and get skimmed.

An `onError` is not sufficient — a toast plus a `0` still shows a `0`. Read what the component
renders when `data` is `undefined`.

## Lens 2 — Every `??` on a displayed or sent value is a lie candidate

`?? 0`, `?? true`, `?? false`, `|| ""` each convert "we don't know" into a definite value. Ask
the same question every time: **can this field legitimately be absent, and if it is, is the
substitute a claim we cannot support?**

```bash
git grep -n '?? \(0\|1\|true\|false\)' -- $CHANGED
```

The reviewed diff had 21 of these. Most were harmless. Two were serious: `?? 0` on a KPI tile,
and `?? true` / `?? false` prefilling a form whose payload then overwrote the stored record via a
server-side merge — editing an archived price's amount put it back on sale.

Guidance: a default is safe on something *cosmetic* and dangerous on anything the operator will
**act on** or that will be **sent back**.

## Lens 3 — Truth-table any function that classifies

A status deriver, a badge picker, a `canX` boolean. Do not read it for plausibility; enumerate
its inputs and check each verdict against reality.

The real miss: a status classifier read `active && timesRedeemed > 0` as "Partly used", ignoring
`maxRepeats`. `active` is only cleared by an explicit deactivation, so a fully-redeemed single-use
code stayed active and displayed as still usable. It gets handed out again and fails at the till,
in front of the customer.

Ask specifically: **which field is authoritative for this state, and is the code reading a
different one that merely correlates with it?**

## Lens 4 — Does this behave the same on every machine?

Timezone, locale, clock, browser. If the same input yields different output on two machines, the
feature is wrong even when it looks right on yours.

```bash
git grep -n 'new Date(`' -- $CHANGED          # interpolated datetime, usually missing its zone
git grep -n 'toLocaleDateString\|toLocaleString\|toISOString' -- $CHANGED
```

A date-range filter built its bounds as `` new Date(`${day}T00:00:00.000`) `` — no `Z`, so parsed
in the *browser's* zone. In Asia/Jerusalem the whole window shifted three hours and codes near
either boundary silently vanished from the report and the CSV built on it. One grep, one hit, and
it was the bug.

Distinguish carefully: a bare datetime from `<input type="datetime-local">` *should* be read as
local, because the operator meant local. A day boundary sent to a server storing instants should
not.

## Lens 5 — Did the operator's input actually reach anything?

Trace every editable field to its destination. A field that is collected, sent, and then dropped
— by a schema strip, a server-side merge that pins the value, or a DTO that lacks it — produces
the worst outcome available: **a success toast for a change that never happened.**

Two in one diff: a `providerId` the operator typed, overwritten server-side by the stored value;
and Type / Default Price ID controls whose values `updateProductSchema` discarded. Both reported
success. Both left the operator believing the system had done what they asked.

If a field cannot be honoured, do not render it as editable. Show it read-only with the reason.

## Lens 6 — Compare siblings

Four buttons in a toolbar, three wrapped in `PermissionControl`. Why not the fourth? Five list
columns, four sortable. Why not the fifth?

Inconsistency between things that look alike is nearly always either a bug or a missing comment.
It is also the cheapest lens to run: scan for the odd one out.

## Lens 7 — Review the tooling in the diff, not just the product code

Scripts, generators, config and migrations in a diff are part of the change and are usually the
least-reviewed files in it.

A registration script derived permission names mechanically, producing `Coupon Check Bulk Name -
Admin` where the real row was `Coupon Bulk Name - Admin`. Authorization matched on (path, method)
so requests passed — but the UI gates buttons by **name**, so the control stayed dead for an
operator who genuinely held the permission, and every freshly-seeded environment got a different
catalogue from the old ones.

The agent had written that script and excluded it from its own review scope. **Anything in the
diff is in scope, including your own tools.**

## Lens 8 — Has this feature failed this way before?

Read the history of what you are reviewing: the revert, the incident, the previous PR that got
pulled. Then check whether that class is back.

The reviewer connected the `0`-on-error tile to "the same show-wrong-data-on-failure class the
mock-data revert was about". Same lens, applied deliberately: **what got this reverted last time,
and can it recur here?**

```bash
git log --oneline -i --grep="revert" --grep="rollback" -- $CHANGED
```

## Reporting

State the **operator or billing consequence first**, then the mechanism. Not "missing null check"
but "an admin reads Total: 0, concludes no coupons exist, and re-mints a batch."

This is not presentation polish. Hunting for consequences is what surfaces these bugs: you find
them by asking what the human does next, not by asking whether the code is well-formed. A finding
you cannot state as a consequence is usually a preference.

Rank by blast radius: silent wrong data > blocked feature > wrong error > cosmetic.

## Order to run

1. Lens 7 first — enumerate every file in the diff, tooling included, so nothing is silently out
   of scope.
2. Lenses 1, 2 and 4 as mechanical sweeps: they are greps, they take a minute, and in the
   measured case they would have surfaced three findings outright.
3. Lenses 3, 5 and 6 by reading, on whatever the sweeps flagged plus every classifier and form.
4. Lens 8 last, as a check on what the others assumed was fine.

## What this does not replace

`/code-review` still does the correctness pass — logic errors, races, resource handling, injection,
dead branches. These lenses are a second, orthogonal sweep aimed at one specific failure family:
**code that works and lies.** Run both; they overlap far less than you would expect.
