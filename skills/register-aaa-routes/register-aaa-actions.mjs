#!/usr/bin/env node
/**
 * Registers the AAA actions this branch's tRPC routes need (UNP-8096).
 *
 * An AAA "action" is a single row `{ name, path, method, serviceName }` that does two jobs:
 *   - the authorization middleware validates each request by (serviceName, path, method);
 *   - the UI gates buttons by `name` via <PermissionControl>.
 * So one row per endpoint covers both. The action must then be attached to a policy that the
 * operator's role already carries, otherwise it exists but nobody has it.
 *
 * This talks to the ADMIN BACKEND's own tRPC (authorization.*), not to AAA directly — those
 * routes are already registered and already require a valid operator token, so the script
 * cannot grant anything the caller could not grant by hand in the Administration screen.
 *
 * SAFETY
 *   - Dry run unless you pass --apply. It prints exactly what it would create first.
 *   - Refuses hosts that look like production unless you pass --i-know-this-is-prod.
 *   - Idempotent: existing actions (same path+method) are skipped, never duplicated.
 *   - Never deletes or modifies anything; it only creates and attaches.
 *
 * USAGE
 *   ADMIN_TOKEN=<bearer> node skills/register-aaa-routes/register-aaa-actions.mjs \
 *       --base https://<dev-host> --service <SERVICE_NAME> --only <routers> \
 *       [--policy "<policy name>"] [--apply]
 *
 * Scope with --only. Unscoped derivation finds every router in the app, and combined with
 * --policy that would attach all of them — granting far more than intended.
 *
 * The admin repo is located automatically (see resolveRepo); --repo only overrides it.
 *
 * Get the bearer from your browser: DevTools > Application > Session Storage > the persisted
 * redux `user` entry, or copy the Authorization header off any /api/ request.
 *
 * The operator procedure around this script — which inputs to gather, what to check in the dry
 * run, how to verify afterwards — lives in SKILL.md next to this file.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name, fallback) => {
    const i = args.indexOf(name);
    return i !== -1 && args[i + 1] ? args[i + 1] : fallback;
};

const BASE = (value("--base", "") || "").replace(/\/+$/, "");
const SERVICE = value("--service", "");
const POLICY_NAME = value("--policy", "");
const APPLY = flag("--apply");
/** Skip the API entirely and just print what the source declares. */
const LIST_ONLY = flag("--list");
/** Opt out of derivation and use the frozen fallback list. */
const STATIC = flag("--static");
/**
 * Talk to AAA's REST API directly rather than through the admin backend's tRPC — for when AAA
 * has been port-forwarded (e.g. from Lens) and there is no admin backend in front of it.
 */
const DIRECT = flag("--direct");
const TOKEN = process.env.ADMIN_TOKEN;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROUTES_REL = "apps/admin_backend/src/trpc/routes";

/** Does this directory look like the admin repo (or a worktree of it)? */
const isAdminRepo = (dir) =>
    Boolean(dir) && fs.existsSync(path.join(dir, ROUTES_REL, "httpAppRouter.ts"));

/** `dir` and every directory above it, nearest first. */
const selfAndAncestors = (from) => {
    const out = [];
    let dir = path.resolve(from);
    for (;;) {
        out.push(dir);
        const parent = path.dirname(dir);
        if (parent === dir) return out;
        dir = parent;
    }
};

/**
 * The admin target's path, if this is running from a uphub-agents checkout.
 * Absent (and irrelevant) once the skill has been synced into a target's `.claude/`.
 */
const repoFromTargetsConfig = () => {
    for (const dir of selfAndAncestors(SCRIPT_DIR)) {
        const cfg = path.join(dir, "config", "targets.json");
        if (!fs.existsSync(cfg)) continue;
        try {
            return JSON.parse(fs.readFileSync(cfg, "utf8"))?.targets?.admin?.path || null;
        } catch {
            // A malformed config is not worth dying over — later candidates still apply.
            return null;
        }
    }
    return null;
};

/**
 * Locate the admin repo whose routes we derive from.
 *
 * This script no longer lives in that repo: it ships beside its SKILL.md in uphub-agents and is
 * mirrored into a target's `.claude/skills/`, so the old "my parent directory" assumption is
 * wrong in both of those locations. Try candidates from most to least explicit and take the
 * first that actually contains the routes directory, rather than trusting any single guess.
 */
const resolveRepo = () => {
    const explicit = value("--repo", "");
    // Deliberately not validated here — deriveActions reports a bad --repo far more clearly
    // than silently falling through to some other checkout would.
    if (explicit) return path.resolve(explicit);

    const candidates = [
        // Anywhere inside the repo, including a worktree. First because an operator standing in
        // a worktree means that worktree, even if a synced copy of this script says otherwise.
        ...selfAndAncestors(process.cwd()),
        // The script sitting inside the repo it serves: <repo>/.claude/skills/<skill>/ once
        // synced, or the legacy <repo>/scripts/.
        ...selfAndAncestors(SCRIPT_DIR),
        // Running from a uphub-agents checkout, which is outside any target.
        repoFromTargetsConfig(),
    ];
    return candidates.find(isAdminRepo) || process.cwd();
};

const REPO = resolveRepo();

/**
 * Reads every tRPC route out of the source, so the list cannot go stale.
 *
 * Two things make this worth deriving rather than maintaining by hand:
 *
 *  1. A route added later is registered automatically. A hardcoded table silently omits it,
 *     and a missing action does not fail loudly — the screen just quietly does nothing.
 *  2. The method comes from the PROCEDURE KIND, not the openapi `meta`. tRPC serves `.query()`
 *     as GET and `.mutation()` as POST, the middleware authorises on `req.method`, and several
 *     routes in this repo carry a `meta` that disagrees with what is actually sent. Registering
 *     a row with the meta's verb produces an action that looks right and still gets denied.
 */
const deriveActions = () => {
    const routesDir = path.join(REPO, "apps/admin_backend/src/trpc/routes");
    const mountsFile = path.join(routesDir, "httpAppRouter.ts");

    if (!fs.existsSync(mountsFile)) {
        die(`Cannot find ${mountsFile} — run this from the admin repo root, or pass --repo <path>.`);
    }

    // `coupon: couponRoute,` → mount "coupon" is served by couponRoute.ts
    const mountSrc = fs.readFileSync(mountsFile, "utf8");
    const mounts = [...mountSrc.matchAll(/^\s*(\w+)\s*:\s*(\w+)\s*,/gm)].map(([, mount, ident]) => ({
        mount,
        ident,
    }));

    const actions = [];

    for (const { mount, ident } of mounts) {
        // The import tells us the file; fall back to the identifier itself.
        const importMatch = mountSrc.match(
            new RegExp(`import\\s+${ident}\\s+from\\s+"\\./([^"]+)"`)
        );
        const file = path.join(routesDir, `${importMatch ? importMatch[1] : ident}.ts`);
        if (!fs.existsSync(file)) continue;

        const src = fs.readFileSync(file, "utf8");

        // `name: publicProcedure` … then the first .query( or .mutation( that follows it.
        const procs = [...src.matchAll(/^\s{4}(\w+)\s*:\s*\w*[Pp]rocedure\b/gm)];
        procs.forEach((match, i) => {
            const start = match.index ?? 0;
            const end = i + 1 < procs.length ? procs[i + 1].index : src.length;
            const body = src.slice(start, end);

            const isQuery = /\.query\s*\(/.test(body);
            const isMutation = /\.mutation\s*\(/.test(body);
            if (!isQuery && !isMutation) return;

            actions.push({
                name: actionName(mount, match[1]),
                path: `/api/${mount}.${match[1]}`,
                method: isQuery ? "GET" : "POST",
            });
        });
    }

    return actions;
};

/** "coupon", "checkBulkName" → "Coupon Check Bulk Name - Admin", matching the rows already in AAA. */
const actionName = (mount, procedure) => {
    const words = procedure
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/^./, (c) => c.toUpperCase());
    const scope = mount.replace(/^./, (c) => c.toUpperCase());
    return `${scope} ${words} - Admin`;
};

/**
 * Fallback list, used only with --static. Kept so the script still works from outside the
 * repo, but the derived list is authoritative — this one WILL drift.
 */
const STATIC_ACTIONS = [
    { name: "Product List - Admin", path: "/api/product.list", method: "GET" },
    { name: "Product Create - Admin", path: "/api/product.create", method: "POST" },
    { name: "Product Update - Admin", path: "/api/product.update", method: "POST" },
    { name: "Product Delete - Admin", path: "/api/product.delete", method: "POST" },

    { name: "Price Create - Admin", path: "/api/price.create", method: "POST" },
    { name: "Price Update - Admin", path: "/api/price.update", method: "POST" },
    { name: "Price Archive - Admin", path: "/api/price.archive", method: "POST" },
    // price.delete is intentionally omitted: the UI has no delete control, because the
    // upstream hard delete removes the row and then always throws 400.

    { name: "Coupon Create - Admin", path: "/api/coupon.create", method: "POST" },
    { name: "Coupon Create CSV - Admin", path: "/api/coupon.createCsv", method: "POST" },
    { name: "Coupon Update - Admin", path: "/api/coupon.update", method: "POST" },
    { name: "Coupon Delete - Admin", path: "/api/coupon.delete", method: "POST" },
    { name: "Coupon Archive - Admin", path: "/api/coupon.archive", method: "POST" },
    { name: "Coupon Bulk Name - Admin", path: "/api/coupon.checkBulkName", method: "GET" },
    { name: "Coupon Count - Admin", path: "/api/coupon.count", method: "GET" },
    { name: "Coupon Report - Admin", path: "/api/coupon.report", method: "GET" },
    // Prices a coupon applies to. Read from the report tier because the admin tier's
    // PromotionCodeResShortDto carries no priceIds; fetched per coupon, not per row.
    { name: "Coupon Prices - Admin", path: "/api/coupon.prices", method: "GET" },
];

const PROD_HINTS = ["prod", "production", "backoffice.unplugged.com"];

/**
 * Excluded from registration even though the route exists: the UI has no delete control for a
 * price, because the upstream hard delete removes the row and then always throws 400. Granting
 * it would hand out a permission for an action nobody can safely take.
 */
const EXCLUDED_PATHS = new Set(["/api/price.delete"]);

const die = (msg) => {
    console.error(`\n  ✗ ${msg}\n`);
    process.exit(1);
};

/**
 * The routes to register, derived from source unless --static was asked for.
 *
 * `--only` matters more than it looks. Derivation finds EVERY router in the app — around 70
 * routes, most of them long since registered. Left unscoped with `--policy`, the run would
 * attach all of them to that policy in one go, granting far more than intended. So scope to
 * the routers you are actually working on: `--only coupon,product,price`.
 */
const resolveActions = () => {
    const only = value("--only", "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

    return (STATIC ? STATIC_ACTIONS : deriveActions())
        .filter((a) => !EXCLUDED_PATHS.has(a.path))
        .filter((a) => !only.length || only.some((prefix) => a.path.startsWith(`/api/${prefix}.`)));
};

// --list needs no server and no credentials: it only reports what the source declares.
if (LIST_ONLY) {
    const actions = resolveActions();
    console.log(`\n  ${actions.length} route(s) declared by ${STATIC ? "the static list" : REPO}\n`);
    actions.forEach((a) => console.log(`  ${a.method.padEnd(4)} ${a.path.padEnd(32)} "${a.name}"`));
    [...EXCLUDED_PATHS].forEach((p) => console.log(`  ---- ${p.padEnd(32)} (excluded on purpose)`));
    console.log("");
    process.exit(0);
}

if (!BASE) die("Missing --base <url> (e.g. --base https://dev-host)");
if (!SERVICE) die("Missing --service <SERVICE_NAME> (must match the backend's SERVICE_NAME env)");
if (!TOKEN) die("Missing ADMIN_TOKEN env var (a bearer token for an operator who may manage AAA)");

if (PROD_HINTS.some((h) => BASE.toLowerCase().includes(h)) && !flag("--i-know-this-is-prod")) {
    die(`"${BASE}" looks like production. Re-run with --i-know-this-is-prod if that is deliberate.`);
}

const request = async (label, url, { method = "GET", body } = {}) => {
    const res = await fetch(url, {
        method,
        headers: {
            Authorization: `Bearer ${TOKEN}`,
            ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
    });

    const text = await res.text();
    let parsed;
    try {
        parsed = text ? JSON.parse(text) : null;
    } catch {
        throw new Error(`${label}: HTTP ${res.status} — non-JSON response: ${text.slice(0, 200)}`);
    }
    if (!res.ok || parsed?.error) {
        throw new Error(`${label}: HTTP ${res.status} — ${parsed?.error?.message ?? text.slice(0, 200)}`);
    }
    return parsed;
};

/**
 * Two ways to reach AAA, because there are two realistic setups.
 *
 * DEFAULT — through the admin backend's own `authorization.*` tRPC procedures. Those paths are
 * already registered and already require an operator token, so the script cannot grant anything
 * the caller could not grant by hand in the Administration screen.
 *
 * `--direct` — straight at AAA's REST API, for when it has been port-forwarded (e.g. from Lens)
 * and there is no admin backend in front of it. This bypasses the check above, so it is opt-in
 * and only sensible against a forwarded dev service.
 */
const api = DIRECT
    ? {
        listActions: () => request("GET /api/actions", `${BASE}/api/actions`),
        listPolicies: () => request("GET /api/policies", `${BASE}/api/policies`),
        actionById: (id) => request("GET /api/actions/byId", `${BASE}/api/actions/byId?id=${id}`),
        addAction: (action) =>
            request("POST /api/actions", `${BASE}/api/actions`, { method: "POST", body: action })
                // The tRPC layer wraps this as { message, action }; AAA may return either shape.
                .then((r) => r?.action ?? r),
        attach: (policyId, actionId) =>
            request("POST /api/policyPermission", `${BASE}/api/policyPermission`, {
                method: "POST",
                body: { policyId, actionId },
            }),
    }
    : {
        listActions: () => trpcQuery("authorization.getAllActions"),
        listPolicies: () => trpcQuery("authorization.getAllPolicies"),
        actionById: (id) => trpcQuery("authorization.getActionById", { id: String(id) }),
        addAction: (action) =>
            trpcMutation("authorization.addAction", action).then((r) => r?.action ?? r),
        attach: (policyId, actionId) =>
            trpcMutation("authorization.attachPolicyActionPermission", {
                policyId: Number(policyId),
                actionId: Number(actionId),
                serviceName: SERVICE,
            }),
    };

/** tRPC over HTTP: queries are GET with ?input=<json>, mutations are POST with a json body. */
const trpcQuery = async (procedure, input) => {
    const qs = input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`;
    const body = await request(procedure, `${BASE}/api/${procedure}${qs}`);
    return body?.result?.data;
};

const trpcMutation = async (procedure, input) => {
    const body = await request(procedure, `${BASE}/api/${procedure}`, {
        method: "POST",
        body: input ?? {},
    });
    return body?.result?.data;
};

const main = async () => {
    console.log(`\n  target   ${BASE}`);
    console.log(`  service  ${SERVICE}`);
    console.log(`  mode     ${APPLY ? "APPLY (will write)" : "dry run (no changes)"}\n`);

    const existing = (await api.listActions()) ?? [];
    const key = (a) => `${a.method?.toUpperCase()} ${a.path}`;
    const have = new Set(existing.map(key));

    const actions = resolveActions();
    const missing = actions.filter((a) => !have.has(key(a)));
    const present = actions.filter((a) => have.has(key(a)));

    present.forEach((a) => console.log(`  = exists   ${a.method.padEnd(4)} ${a.path}`));
    missing.forEach((a) => console.log(`  + create   ${a.method.padEnd(4)} ${a.path}   "${a.name}"`));

    if (!missing.length) {
        console.log("\n  Nothing to create — every action is already registered.\n");
    }

    // Resolve the policy up front so a bad name fails before anything is written.
    let policy;
    if (POLICY_NAME) {
        const policies = (await api.listPolicies()) ?? [];
        policy = policies.find((p) => p.name === POLICY_NAME);
        if (!policy) {
            die(
                `No policy named "${POLICY_NAME}". Available: ${policies.map((p) => p.name).join(", ") || "(none)"}`
            );
        }
        console.log(`\n  will attach each new action to policy "${policy.name}" (id ${policy.id})`);
    } else {
        console.log(
            "\n  no --policy given: actions will be CREATED but not attached to any policy,\n" +
            "  so nobody will hold them yet. Attach them in the Administration screen, or\n" +
            "  re-run with --policy \"<name>\"."
        );
    }

    /**
     * Preview the attach-existing pass too.
     *
     * Reconciliation can touch actions that already exist — an earlier run may have created one
     * and failed before attaching, or a read action may live on a Viewer policy only. Those are
     * real privilege changes, so the dry run has to name them. A preview that under-reports what
     * apply will do is worse than no preview at all.
     */
    if (policy) {
        const alsoAttach = [];
        for (const action of present) {
            const existingId = existing.find((e) => key(e) === key(action))?.id;
            if (!existingId) continue;
            const detail = await api.actionById(existingId).catch(() => null);
            const on = (detail?.policies ?? []).map((p) => p.name);
            if (!on.some((n) => n === policy.name)) {
                alsoAttach.push({ action, on });
            }
        }
        alsoAttach.forEach(({ action, on }) =>
            console.log(
                `  ~ attach   ${action.method.padEnd(4)} ${action.path}` +
                    `   (exists${on.length ? `, currently on: ${on.join(", ")}` : ", unattached"})`
            )
        );
        if (alsoAttach.length) {
            console.log(
                `\n  ${alsoAttach.length} existing action(s) will ALSO be attached to "${policy.name}".` +
                    "\n  That widens who can call them — review the list above before applying."
            );
        }
    }

    if (!APPLY) {
        console.log("\n  Dry run — nothing was written. Re-run with --apply to make these changes.\n");
        return;
    }

    let createdCount = 0;
    let attachedCount = 0;
    const failures = [];

    /**
     * Attach unless it is already attached.
     *
     * Creating an action and attaching it are two calls, so they can end up out of step — an
     * earlier run that created the row and then failed before attaching leaves an action nobody
     * holds, and re-running would skip it as "exists". Checking the current policies makes the
     * script converge on the intended state rather than only handling the first-time path.
     */
    const ensureAttached = async (actionId, label) => {
        if (!policy || !actionId) return;

        const detail = await api.actionById(actionId).catch(() => null);
        const already = (detail?.policies ?? []).some((p) => String(p.id) === String(policy.id));
        if (already) return;

        await api.attach(policy.id, actionId);
        attachedCount += 1;
        console.log(`    ↳ attached ${label} to "${policy.name}"`);
    };

    for (const action of missing) {
        try {
            const result = await api.addAction({ ...action, serviceName: SERVICE });
            createdCount += 1;
            console.log(`  ✓ created  ${action.method.padEnd(4)} ${action.path}`);
            await ensureAttached(result?.id, action.path);
        } catch (err) {
            failures.push(`${action.path}: ${err.message}`);
            console.error(`  ✗ failed   ${action.method.padEnd(4)} ${action.path} — ${err.message}`);
        }
    }

    // Actions that already existed may still be unattached — from a part-completed earlier run,
    // or because they were created by hand. Bring them into line too.
    if (policy) {
        for (const action of present) {
            const existingId = existing.find((e) => key(e) === key(action))?.id;
            try {
                await ensureAttached(existingId, action.path);
            } catch (err) {
                failures.push(`${action.path} (attach): ${err.message}`);
                console.error(`  ✗ attach   ${action.path} — ${err.message}`);
            }
        }
    }

    console.log(`\n  created ${createdCount}, attached ${attachedCount}, failed ${failures.length}`);
    if (failures.length) {
        console.error("\n  Failures:");
        failures.forEach((f) => console.error(`    - ${f}`));
        process.exit(1);
    }
    console.log("  Log out and back in to pick up the new permissions.\n");
};

main().catch((err) => die(err.message));
