/**
 * The coordinator of the team-invitation scenario on Cloudflare's runtime: the Worker that
 * `wrangler deploy` would upload, with its own sign-in settings, on a D1 database with every
 * migration. Only its request limits are higher. Google is made up. It signs real tokens, and the
 * Worker verifies them.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { rootCertificates } from "node:tls";
// Only the CLI has this package. Resolving it from here would need a dependency of the repo root.
import { serve } from "../../packages/cli/node_modules/@hono/node-server/dist/index.mjs";
import { oidcFixture, PROVIDER } from "../../packages/core/src/coordinator-oidc-test-fixtures.ts";
import { answerOrLose, PUBLIC_HOST, publicUrl, REQUEST_LIMITS, serveTestPort } from "./made-up-google.ts";

const ORIGIN = `https://${PUBLIC_HOST}`;
const DB_PATH = "/data/coordinator.sqlite";
const GOOGLE = "https://accounts.google.com";
const WORKER = resolve("packages/cloudflare-coordinator-worker");
const requireFromWorker = createRequire(join(WORKER, "package.json"));
const { Miniflare, convertV4MiniflareOptions } = createRequire(requireFromWorker.resolve("wrangler/package.json"))("miniflare");
const { unstable_splitSqlQuery: statementsOf } = requireFromWorker("wrangler");

/** The Worker has no setting for its request limits, so this changes them in the finished bundle. */
function raiseRequestLimits(scriptPath: string): void {
	let script = readFileSync(scriptPath, "utf8");
	for (const [kind, limit] of Object.entries(REQUEST_LIMITS)) {
		const line = new RegExp(`^(var DEFAULT_COORDINATOR_${kind.toUpperCase()}_LIMIT = )\\d+;$`, "gmu");
		if (script.match(line)?.length !== 1) throw new Error(`The Worker's ${kind} limit is missing`);
		script = script.replace(line, `$1${limit};`);
	}
	writeFileSync(scriptPath, script);
}

/** The Worker bundles the built core package. */
function bundle() {
	const outdir = mkdtempSync(join(tmpdir(), "team-invitation-worker-"));
	const run = (args: string[]) =>
		execFileSync("pnpm", args, {
			cwd: WORKER,
			stdio: "inherit",
			env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
		});
	run(["--filter", "@codemem/core...", "build"]);
	run(["exec", "wrangler", "deploy", "--dry-run", "--config", "wrangler.jsonc", "--outdir", outdir]);
	const entry = readdirSync(outdir).find((name) => name.endsWith(".js"));
	if (!entry) throw new Error("Worker bundle missing");
	const scriptPath = join(outdir, entry);
	raiseRequestLimits(scriptPath);
	return { scriptPath, modulesRoot: outdir };
}

const redirectUri = `${ORIGIN}/auth/callback`;
const oidc = oidcFixture({ issuer: GOOGLE, redirectUri });

/** Everything that the Worker asks the internet for. Only Google answers. */
async function outside(request: Request): Promise<Response> {
	const body = request.method === "POST" ? new URLSearchParams(await request.text()) : undefined;
	return oidc.fetch(request.url, { method: request.method, headers: request.headers, body } as never);
}

// Cloudflare's runtime doesn't start without root certificates, and the image has none.
const certificates = join(mkdtempSync(join(tmpdir(), "certificates-")), "roots.pem");
writeFileSync(certificates, rootCertificates.join("\n"));
process.env.SSL_CERT_FILE = certificates;

const worker = new Miniflare(
	convertV4MiniflareOptions({
		modules: true,
		...bundle(),
		compatibilityDate: "2026-03-28",
		compatibilityFlags: ["nodejs_compat"],
		d1Databases: { COORDINATOR_DB: "team-invitation" },
		durableObjects: {
			RELAY_REALM: { className: "RelayRealm", useSQLite: true },
			RELAY_HEALTH: { className: "RelayHealth", useSQLite: true },
		},
		bindings: {
			CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET: process.env.CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET,
			CODEMEM_INVITE_TOKEN_KEY: randomBytes(32).toString("hex"),
			CODEMEM_TEAM_INVITATIONS_ENABLED: "true",
			CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG: JSON.stringify({
				enabled: true,
				// The admin's device writes this address on the Spaces that it creates.
				coordinatorId: ORIGIN,
				issuer: GOOGLE,
				clientId: PROVIDER.clientId,
				redirectUri,
				revision: "a".repeat(64),
			}),
			CODEMEM_COORDINATOR_OIDC_CLIENT_SECRET: PROVIDER.clientSecret,
			CODEMEM_COORDINATOR_BROWSER_CSRF_KEY: randomBytes(32).toString("hex"),
		},
		cf: false,
		outboundService: outside,
	}),
);
await worker.ready;
const db = await worker.getD1Database("COORDINATOR_DB");
const migrations = join(WORKER, "migrations");
for (const name of readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort()) {
	const sql = readFileSync(join(migrations, name), "utf8");
	await db.batch(statementsOf(sql).map((statement: string) => db.prepare(statement)));
}

/**
 * The scenario makes the group and the admin's device with CLI commands that write to a SQLite file.
 * On a Worker the operator does that with SQL, as in the deployment guide.
 */
let hasFirstDevice = false;
async function addFirstDevice(): Promise<void> {
	if (hasFirstDevice || !existsSync(DB_PATH)) return;
	const file = new DatabaseSync(DB_PATH, { readOnly: true });
	try {
		const device = file
			.prepare("SELECT group_id, device_id, public_key, fingerprint, display_name FROM enrolled_devices")
			.get();
		if (!device) return;
		hasFirstDevice = true;
		await db.batch([
			db
				.prepare("INSERT INTO groups(group_id, display_name, created_at) VALUES (?, ?, CURRENT_TIMESTAMP)")
				.bind(device.group_id, device.group_id),
			db
				.prepare(
					`INSERT INTO enrolled_devices(group_id, device_id, public_key, fingerprint, display_name,
					 created_at) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
				)
				.bind(...Object.values(device)),
		]);
	} finally {
		file.close();
	}
}

async function askWorker(request: Request): Promise<Response> {
	await addFirstDevice();
	const headers = new Headers(request.headers);
	// Cloudflare sets this at its edge. All of this fleet comes through one proxy.
	headers.set("CF-Connecting-IP", "192.0.2.1");
	const { method } = request;
	const body = method === "GET" || method === "HEAD" ? undefined : await request.arrayBuffer();
	const answer = await worker.dispatchFetch(publicUrl(request).href, { method, headers, body, redirect: "manual" });
	return new Response(answer.status === 204 ? null : await answer.arrayBuffer(), {
		status: answer.status,
		headers: [...answer.headers],
	});
}

serve({
	hostname: "0.0.0.0",
	port: 7347,
	fetch: (request: Request, connection) =>
		answerOrLose(request, connection, () => askWorker(request)),
});
serveTestPort(oidc, async (sql, deviceId) => {
	const row = await db.prepare(sql).bind(deviceId).first();
	return row.n;
});
