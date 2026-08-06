---
name: register-aaa-routes
description: Register AAA actions for tRPC procedures in admin_backend, so the authorization middleware stops denying them and <PermissionControl> can gate the UI. Drives scripts/register-aaa-actions.mjs (colocated) — derives routes from source, dry-runs, then creates and attaches to a policy. Use after adding or renaming a tRPC procedure, or when a screen loads but a feature silently does nothing.
version: 1.0.0
tags: [aaa, authorization, permissions, trpc, admin, backend, operations, script]
author: Admin Team
user-invocable: true
---

# Register AAA routes

Every tRPC procedure in `admin_backend` needs a matching **AAA action** row, or the
authorization middleware denies the request. A missing one does not fail loudly — the screen
loads and the feature just quietly does nothing — so this is worth doing deliberately rather
than discovering later.

The work is done by **`register-aaa-actions.mjs`, which sits next to this file**. This skill
drives it: gathers the inputs it cannot guess, shows you the dry run, and only then applies.

```bash
# from a uphub-agents checkout
node skills/register-aaa-routes/register-aaa-actions.mjs --list --only coupon

# from a target that has been synced (sync-target.mjs mirrors the whole skill dir)
node .claude/skills/register-aaa-routes/register-aaa-actions.mjs --list --only coupon
```

The script finds the admin repo on its own — `--repo` is only needed to override it. It tries,
in order: `--repo`, the working directory and its ancestors (so running from anywhere inside
the repo *or a worktree* works), the `admin` target's `path` in `config/targets.json`, and
finally its own parent directory. It reports which one it used.

## What an AAA action is

One row: `{ name, path, method, serviceName }`. It does two jobs at once —

- the middleware authorises each request by `(serviceName, path, method)`;
- `<PermissionControl>` gates buttons in the UI by `name`.

So **one row per endpoint covers both**. Creating it is not enough on its own: it must also be
attached to a **policy** that the operator's **role** already carries, or it exists and nobody
holds it.

## The trap this exists to avoid

`method` is the **procedure kind**, never the openapi `meta`:

| tRPC | HTTP the middleware sees |
|---|---|
| `.query()` | **GET** |
| `.mutation()` | **POST** |

Several routes in this repo declare a `meta` that disagrees with what is actually sent
(`product.list` is the obvious one). Register a row with the meta's verb and you get an action
that looks correct in the Administration screen and still gets denied at runtime. The script
reads the procedure kind from source for exactly this reason — do not hand-write the list.

## Phase 0 — Preconditions

1. **Repo.** The script derives from `apps/admin_backend/src/trpc/routes/`. It resolves this
   automatically (see above); pass `--repo <path>` only if it picks the wrong checkout.
2. **Node.** `node --version` — any modern version; the script uses built-in `fetch`.
3. **Environment.** Ask which environment this is for, and get its base URL. Never assume.
   The script refuses production-looking hosts unless `--i-know-this-is-prod` is passed; if the
   user does want prod, confirm explicitly before adding that flag.

## Phase 1 — Show what the source declares

Run the list mode first. It needs no server and no credentials:

```bash
node <skill-dir>/register-aaa-actions.mjs --list --only <routers>
```

**Always scope with `--only`.** Unscoped, derivation finds every router in the app (~70
routes). Most are long since registered, but combined with `--policy` an unscoped run would
attach all of them to that policy — granting far more than intended. Scope to the routers the
current work touches; if the user gave routers as an argument, use those, otherwise infer them
from the branch diff and confirm.

Show the user the table. Point out anything listed as excluded and why.

## Phase 2 — Gather what the script cannot derive

Ask for these together, in one `AskUserQuestion` where possible:

| Input | How to get it |
|---|---|
| **Base URL** | The environment's admin host. |
| **`SERVICE_NAME`** | Must match the backend's `SERVICE_NAME` env var — not a guess. |
| **Policy name** | The policy the operator's role already carries. If unsure, run without `--policy`; a wrong name makes the script list the valid ones and stop before writing. |
| **Bearer token** | DevTools → Network → any `/api/` request → `Authorization` header. Passed as the `ADMIN_TOKEN` env var. |

**Never ask the user to paste the token into the chat.** Have them export it in their own
shell, or run the command themselves with the token inline. It must not end up in the
transcript.

## Phase 3 — Dry run

```bash
ADMIN_TOKEN=<bearer> node <skill-dir>/register-aaa-actions.mjs \
  --base <url> --service <SERVICE_NAME> --only <routers> --policy "<policy>"
```

Dry run is the default — nothing is written without `--apply`. The output marks each route
`= exists`, `+ create`, or `~ attach` (an action that already exists but is not on the policy).

Read it back to the user and **stop for confirmation**. Call out:
- how many will be created, how many already exist, and how many will be newly attached;
- that each one will be attached to the named policy — including pre-existing actions, which is
  how a privilege quietly widens;
- anything unexpected, e.g. a route you expected to exist showing as missing (which usually
  means the deployed backend is older than the branch).

## Phase 4 — Apply

Re-run the identical command with `--apply` appended. The script is idempotent on
`path + method`, so a re-run after a partial failure is safe and will only create what is
still missing. Attachment is reconciled on every run, so an action created by an earlier failed
run does not stay orphaned.

If any route fails, it reports per-route and exits non-zero. Do not retry blindly — read the
error first; a 401 means the token expired, a 403 means the operator cannot manage AAA.

## Phase 5 — Verify

1. Tell the user to **log out and back in**. Permissions are loaded into Redux at login;
   until they re-authenticate the new actions are not in `state.user.user.actions` and buttons
   stay disabled.
2. Exercise the feature and watch the backend log. `Permission granted for request
   /api/<router>.<procedure>` confirms it.
3. If a request is still denied, check the **method** first — that is nearly always the cause.

## Safety

The script only ever **creates and attaches**; it never deletes or modifies. By default it
talks to the admin backend's own `authorization.*` procedures rather than to AAA directly, so
it cannot grant anything the caller could not grant by hand in the Administration screen. Dry
run is the default, production hosts are refused without an explicit flag, and `--policy` is
resolved before anything is written so a bad name fails first.

`--direct` bypasses the admin backend and calls AAA's REST API — for when AAA is
port-forwarded (e.g. from Lens) and there is no admin backend in front of it. It is the same
create-and-attach surface, but without the admin backend's own authorization in front of it, so
prefer the default path whenever a backend is reachable.

If the user asks to remove or change an action, do not extend the script — send them to the
Administration screen, where the change is visible and auditable.
