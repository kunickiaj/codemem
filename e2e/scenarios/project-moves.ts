import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	createHistoricalStore,
	releases,
} from "../../packages/core/src/project-migration-history-test-fixtures.js";
import {
	PROJECT_MOVE_REQUESTS_RELEASED,
	unassignedProjectIdentity,
} from "../../packages/core/src/coordinator-project-moves.js";
import { managedProjectScopeId } from "../../packages/core/src/managed-project-scope.js";
import { assert, assertStatus } from "../lib/assert.js";
import {
	ADMIN_SECRET,
	CLI_PREFIX,
	type PeerIdentity,
	parseJson,
	readPeerIdentity,
	writePeerConfig,
} from "../lib/coordinator.js";
import { quiesceProjectMoveFixture, verifyIdleCandidateFixture } from "../lib/project-move-quiescence.js";
import type { ScenarioContext } from "../lib/scenario-context.js";
import { request, startServer, waitForServer } from "../lib/viewer.js";
import { waitFor } from "../lib/wait.js";

/*
 * Every shared Project moves from an older Team scope to its own boundary.
 *
 * Four devices, one per person: Ana's device (peer-a) is the admin device, Ben
 * (peer-b) and Ana write, Cam's device (peer-c) only receives, and Dee (peer-d)
 * is removed from the Team before the switch while the coordinator still has
 * Dee's membership row in the older scope. peer-b starts from a store in the
 * released 0.49.1 shape, holding memories it wrote before the upgrade: one in
 * the third Project and one without a Project.
 *
 * The scenario checks, in order: the report with the setting off, the version
 * gate while Cam's device is still off, the move once it turns on, Ben's device
 * catching up after being offline during the move, a Project created after the
 * move through a pattern mapping, memories without a Project, and a restore of
 * Ben's device from its backup. After each
 * step it asserts what every device can read and that no memory has two rows.
 */

const GROUP = "moves-group";
/**
 * Devices reach the coordinator over HTTPS, as in production: a device sends
 * its list of Projects, and the admin device reads the lists, only over HTTPS.
 */
const COORDINATOR = "https://coordinator:7443";
const CA_PATH = "/config/coordinator-ca.pem";
/** Each device process trusts the coordinator's self-signed certificate. */
const TLS_ENV = [`NODE_EXTRA_CA_CERTS=${CA_PATH}`];
const SOURCE = "scope-moves-team";
const DB = ["--db-path", "/data/mem.sqlite"];
const PROJECTS = {
	one: "https://example.invalid/e2e/moves-one.git",
	two: "https://example.invalid/e2e/moves-two.git",
	three: "https://example.invalid/e2e/moves-three.git",
	fresh: "https://example.invalid/e2e/new-fresh.git",
} as const;
const NEW_PROJECT_PATTERN = "https://example.invalid/e2e/new-*";
/** The Projects of the older scope, and its memories without a Project, by identity. */
const MOVED_IDENTITIES = [
	PROJECTS.one,
	PROJECTS.two,
	PROJECTS.three,
	unassignedProjectIdentity(SOURCE),
];
const PEOPLE = { "peer-a": "Ana", "peer-b": "Ben", "peer-c": "Cam", "peer-d": "Dee" } as const;
type Peer = keyof typeof PEOPLE;
const PEERS = Object.keys(PEOPLE) as Peer[];
const TEAM = ["peer-a", "peer-b", "peer-c"] as const satisfies readonly Peer[];

interface DeviceSummary {
	device_id: string;
	rows: Array<{ title: string; scope_id: string | null; origin_device_id: string | null }>;
	readable: string[];
	duplicates: string[];
	memberships: Array<{ scope_id: string; kind: string; status: string }>;
}

interface ProjectMoveIssue {
	projectIdentity: string;
	reason: string;
	devices: Array<{ deviceId: string; name: string }>;
	people?: string[];
}

function tsx(ctx: ScenarioContext, service: string, args: string[], artifact: string): string {
	const result = ctx.compose.exec(
		service,
		["env", ...TLS_ENV, "pnpm", "exec", "tsx", "--conditions", "source", ...args],
		artifact,
		120_000,
	);
	assertStatus(result.status, 0, `${service} ${args[0]} failed: ${result.stderr}`);
	return result.stdout;
}

function fixture(
	ctx: ScenarioContext,
	service: Peer,
	action: string,
	artifact: string,
	args: Record<string, string> = {},
): DeviceSummary {
	const flags = Object.entries(args).flatMap(([key, value]) => [`--${key}`, value]);
	const stdout = tsx(
		ctx,
		service,
		["e2e/scripts/project-moves-fixture.ts", "--action", action, ...flags],
		artifact,
	);
	return parseJson<DeviceSummary>(stdout.trim().split("\n").pop() ?? "", artifact);
}

function coordinator<T>(ctx: ScenarioContext, args: string[], artifact: string): T {
	const result = ctx.compose.exec(
		"coordinator",
		[...CLI_PREFIX, "coordinator", ...args, "--db-path", "/data/coordinator.sqlite", "--json"],
		artifact,
		120_000,
	);
	assertStatus(result.status, 0, `coordinator ${args.join(" ")} failed: ${result.stderr}`);
	return parseJson<T>(result.stdout, artifact);
}

/** Each boundary the coordinator has, with the devices granted to it. */
function boundaries(ctx: ScenarioContext, artifact: string): Map<string, string[]> {
	const scopes = coordinator<Array<{ scope_id: string; kind: string }>>(
		ctx,
		["domain", "list", GROUP],
		`${artifact}-scopes`,
	);
	const result = new Map<string, string[]>();
	for (const scope of scopes.filter(({ kind }) => kind === "managed_project")) {
		const members = coordinator<Array<{ device_id: string; status: string }>>(
			ctx,
			["domain", "members", GROUP, scope.scope_id],
			`${artifact}-${scope.scope_id.slice(-8)}`,
		);
		result.set(
			scope.scope_id,
			members
				.filter(({ status }) => status === "active")
				.map(({ device_id }) => device_id)
				.sort(),
		);
	}
	return result;
}

function config(
	ctx: ScenarioContext,
	service: Peer,
	migration: "off" | "on",
	artifact: string,
	{ named = false }: { named?: boolean } = {},
) {
	writePeerConfig(
		ctx,
		service,
		{
			sync_enabled: true,
			sync_host: "0.0.0.0",
			sync_port: 7337,
			sync_interval_s: 5,
			sync_advertise: `http://${service}:7337`,
			sync_coordinator_url: COORDINATOR,
			sync_coordinator_group: GROUP,
			sync_device_name: `${PEOPLE[service]}'s device`,
			sync_boundary_migration: migration,
			...(process.env.CODEMEM_E2E_PROJECT_MOVE_QUIESCENCE === "1" && { sync_relay_enabled: false }),
			...(named && { sync_test_named_source_scope: SOURCE }),
			...(service === "peer-a" ? { sync_coordinator_admin_secret: ADMIN_SECRET } : {}),
		},
		artifact,
	);
}

/** Restarts the device's container and, unless it stays offline, its sync service. */
async function restart(ctx: ScenarioContext, service: Peer, artifact: string, online = true) {
	assertStatus(ctx.compose.restart(service, `${artifact}-restart`).status, 0, `${service} restart`);
	if (!online) return;
	startServer(ctx, service, `${artifact}-start`, { env: TLS_ENV });
	await waitForServer(ctx, service, `${artifact}-ready`);
}

function summaries(ctx: ScenarioContext, artifact: string): Record<Peer, DeviceSummary> {
	return Object.fromEntries(
		PEERS.map((peer) => [peer, fixture(ctx, peer, "summary", `${artifact}-${peer}`)]),
	) as Record<Peer, DeviceSummary>;
}

/** The Project each memory the scenario writes belongs to, by title. */
const PROJECT_OF_TITLE: Readonly<Record<string, string>> = {
	"one-a": PROJECTS.one,
	"two-a": PROJECTS.two,
	"two-b": PROJECTS.two,
	"two-b-offline": PROJECTS.two,
	"three-b-0491": PROJECTS.three,
	"unassigned-b-0491": unassignedProjectIdentity(SOURCE),
	"fresh-b": PROJECTS.fresh,
	"fresh-b-after": PROJECTS.fresh,
};

/** Asserts that each memory is on its own Project's boundary. */
function assertOnBoundaries(summary: DeviceSummary, titles: readonly string[], peer: Peer) {
	for (const title of titles) {
		const project = PROJECT_OF_TITLE[title];
		assert(project, `the scenario doesn't know the Project of ${title}`);
		const expected = managedProjectScopeId(GROUP, project);
		const row = summary.rows.find((candidate) => candidate.title === title);
		assert(
			row?.scope_id === expected,
			`${peer} holds ${title} in ${row?.scope_id ?? "no row"}, expected ${expected}`,
		);
	}
}

function assertNoDuplicates(all: Record<Peer, DeviceSummary>, label: string) {
	for (const peer of PEERS)
		assert(
			all[peer].duplicates.length === 0,
			`${label}: ${peer} holds two rows of ${all[peer].duplicates.join(", ")}`,
		);
}

/** Waits until each listed device can read exactly `titles`, with no memory held twice. */
async function waitForReadable(
	ctx: ScenarioContext,
	expected: Partial<Record<Peer, readonly string[]>>,
	artifact: string,
): Promise<Record<Peer, DeviceSummary>> {
	let last: Record<Peer, DeviceSummary> | null = null;
	await waitFor(
		async () => {
			last = summaries(ctx, artifact);
			for (const [peer, titles] of Object.entries(expected) as Array<[Peer, string[]]>) {
				const readable = JSON.stringify(last[peer].readable);
				assert(
					readable === JSON.stringify([...titles].sort()),
					`${artifact}: ${peer} reads ${readable}, expected ${JSON.stringify([...titles].sort())}`,
				);
			}
			assertNoDuplicates(last, artifact);
		},
		{ description: artifact, timeoutMs: 240_000, intervalMs: 5_000 },
	);
	return last as unknown as Record<Peer, DeviceSummary>;
}

/**
 * Replaces peer-b's store with one in the released 0.49.1 shape that holds a
 * memory Ben wrote in the third Project before upgrading, under the same
 * device identity. Current code upgrades it when it first opens it.
 */
function installReleasedStore(ctx: ScenarioContext, identity: PeerIdentity) {
	const release = releases.find(([version]) => version === "0.49.1");
	assert(release, "0.49.1 is missing from the historical store list");
	const directory = mkdtempSync(join(tmpdir(), "codemem-moves-0491-"));
	try {
		const path = createHistoricalStore(directory, release);
		const db = new DatabaseSync(path);
		try {
			const now = "2026-10-01T09:00:00.000Z";
			db.prepare(
				"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?)",
			).run(identity.device_id, identity.public_key, identity.fingerprint, now);
			db.prepare(`INSERT INTO project_scope_mappings(workspace_identity, project_pattern,
				scope_id, priority, source, created_at, updated_at)
				VALUES (?, ?, ?, 500, 'e2e', ?, ?)`).run(PROJECTS.three, PROJECTS.three, SOURCE, now, now);
			const session = db
				.prepare(`INSERT INTO sessions(started_at, cwd, project, git_remote, user, tool_version)
					VALUES (?, '/workspace/moves-three.git', 'moves-three.git', ?, 'e2e', '0.49.1')`)
				.run(now, PROJECTS.three);
			// Releases before 0.50 also stamped memories without a Project with the Team scope.
			const noProject = db
				.prepare(
					"INSERT INTO sessions(started_at, user, tool_version) VALUES (?, 'e2e', '0.49.1')",
				)
				.run(now);
			// 0.49.1 recorded the writing device's clock and the import key in the metadata.
			const insert = db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text,
				confidence, active, created_at, updated_at, metadata_json, visibility, import_key,
				origin_device_id, scope_id, rev)
				VALUES (?, 'discovery', ?, 'Written before the upgrade', 0.9, 1, ?, ?, ?, 'shared', ?, ?, ?, 1)`);
			for (const [sessionId, title] of [
				[session.lastInsertRowid, "three-b-0491"],
				[noProject.lastInsertRowid, "unassigned-b-0491"],
			] as const) {
				const importKey = `e2e-moves-${title}`;
				const metadata = JSON.stringify({
					visibility: "shared",
					clock_device_id: identity.device_id,
					import_key: importKey,
				});
				insert.run(Number(sessionId), title, now, now, metadata, importKey, identity.device_id, SOURCE);
			}
		} finally {
			db.close();
		}
		for (const suffix of ["-wal", "-shm"])
			ctx.compose.exec("peer-b", ["rm", "-f", `/data/mem.sqlite${suffix}`], `03-0491-rm${suffix}`);
		ctx.compose.copyToContainer(path, "peer-b:/data/mem.sqlite", "03-0491-copy");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

/**
 * Puts TLS in front of the coordinator with a certificate for `coordinator`
 * made for this run, and gives each device the certificate to trust.
 */
async function serveCoordinatorOverHttps(ctx: ScenarioContext) {
	const directory = mkdtempSync(join(tmpdir(), "codemem-moves-tls-"));
	try {
		const key = join(directory, "key.pem");
		const cert = join(directory, "cert.pem");
		const made = spawnSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-days",
				"1",
				"-subj",
				"/CN=coordinator",
				"-addext",
				"subjectAltName=DNS:coordinator",
				"-keyout",
				key,
				"-out",
				cert,
			],
			{ encoding: "utf8" },
		);
		assertStatus(made.status, 0, `openssl couldn't make the coordinator certificate: ${made.stderr}`);
		ctx.compose.copyToContainer(key, "coordinator:/data/tls-key.pem", "03-tls-key");
		ctx.compose.copyToContainer(cert, "coordinator:/data/tls-cert.pem", "03-tls-cert");
		for (const peer of PEERS) ctx.compose.copyToContainer(cert, `${peer}:${CA_PATH}`, `03-tls-ca-${peer}`);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
	// Passes each TLS connection through to the coordinator's plain listener.
	const proxy = [
		"import { readFileSync } from 'node:fs';",
		"import { connect } from 'node:net';",
		"import { createServer } from 'node:tls';",
		"const options = { key: readFileSync('/data/tls-key.pem'), cert: readFileSync('/data/tls-cert.pem') };",
		"createServer(options, (client) => {",
		"  const upstream = connect(7347, '127.0.0.1');",
		"  client.pipe(upstream).pipe(client);",
		"  client.on('error', () => upstream.destroy());",
		"  upstream.on('error', () => client.destroy());",
		"}).listen(7443, '0.0.0.0');",
	].join("\n");
	assertStatus(
		ctx.compose.execDetached("coordinator", ["node", "--input-type=module", "-e", proxy], "03-tls-proxy")
			.status,
		0,
		"the coordinator's TLS proxy didn't start",
	);
	await waitFor(
		async () => {
			const probe = ctx.compose.exec(
				"peer-a",
				[
					"env",
					...TLS_ENV,
					"node",
					"--input-type=module",
					"-e",
					`const res = await fetch('${COORDINATOR}/v1/admin/devices?group_id=healthcheck', { headers: { 'X-Codemem-Coordinator-Admin': '${ADMIN_SECRET}' } }); process.exit(res.status === 200 || res.status === 400 ? 0 : 1);`,
				],
				"03-tls-probe",
				30_000,
				true,
			);
			assertStatus(probe.status, 0, `peer-a can't reach ${COORDINATOR}: ${probe.stderr}`);
		},
		{ description: "the coordinator answers over HTTPS", timeoutMs: 60_000, intervalMs: 2_000 },
	);
}

async function connectDevices(ctx: ScenarioContext): Promise<Record<Peer, PeerIdentity>> {
	const identities = Object.fromEntries(
		PEERS.map((peer) => [peer, readPeerIdentity(ctx, peer, `02-identity-${peer}`)]),
	) as Record<Peer, PeerIdentity>;
	installReleasedStore(ctx, identities["peer-b"]);
	await serveCoordinatorOverHttps(ctx);

	coordinator(ctx, ["group", "create", GROUP, "--name", "Moves"], "04-group");
	coordinator(
		ctx,
		[
			"domain",
			"create",
			GROUP,
			SOURCE,
			"--label",
			"Moves Team",
			"--kind",
			"team",
			"--coordinator-id",
			COORDINATOR,
		],
		"04-scope",
	);
	for (const peer of PEERS) {
		const { device_id, fingerprint, public_key } = identities[peer];
		coordinator(
			ctx,
			[
				"device",
				"enroll",
				GROUP,
				device_id,
				"--fingerprint",
				fingerprint,
				"--public-key",
				public_key,
				"--name",
				`${PEOPLE[peer]}'s device`,
			],
			`05-enroll-${peer}`,
		);
		coordinator(
			ctx,
			["domain", "grant", GROUP, SOURCE, device_id, "--effect-id", `e2e-grant-${peer}`],
			`05-grant-${peer}`,
		);
		config(ctx, peer, "off", `06-config-${peer}`);
	}
	for (const peer of PEERS) {
		startServer(ctx, peer, `07-start-${peer}`, { env: TLS_ENV });
		await waitForServer(ctx, peer, `07-ready-${peer}`);
	}
	// Every device pairs with every other, as an older Team scope's devices did.
	for (const peer of PEERS)
		for (const other of PEERS.filter((candidate) => candidate !== peer))
			await waitFor(
				async () =>
					void tsx(
						ctx,
						peer,
						[
							"e2e/scripts/accept-discovered.ts",
							"--peer-device-id",
							identities[other].device_id,
							"--fingerprint",
							identities[other].fingerprint,
						],
						`08-pair-${peer}-${other}`,
					),
				{ description: `${peer} pairs with ${other}`, timeoutMs: 120_000, intervalMs: 5_000 },
			);
	return identities;
}

/** Ana's admin device removes Dee from the Team through the Viewer, as an admin would. */
async function removeDee(ctx: ScenarioContext) {
	const path = "/api/sync/recipient-policy/v1/teams/team-moves/member-removals";
	const preview = await request<{ state: string; expectedDigest: string }>(
		ctx,
		"peer-a",
		`${path}/preview`,
		"13-remove-dee-preview",
		{ identityId: "person-dee" },
	);
	assert(preview.body.state === "ready", `Dee's removal preview: ${JSON.stringify(preview.body)}`);
	const commit = await request<{ state: string }>(
		ctx,
		"peer-a",
		`${path}/commit`,
		"13-remove-dee-commit",
		{ identityId: "person-dee", expectedDigest: preview.body.expectedDigest, revokeInvitationIds: [] },
	);
	assert(commit.body.state === "removed", `Dee's removal: ${JSON.stringify(commit.body)}`);
}

/** Ana's Projects screen: each Project's move status, and copies it can't place. */
async function migrationState(ctx: ScenarioContext, artifact: string) {
	const projects = await request<{
		migration_issues?: ProjectMoveIssue[];
		migration_unmatched_received?: Array<{ sourceScopeId: string; memoryCount: number }>;
	}>(ctx, "peer-a", "/api/sync/projects?limit=50", artifact);
	assert(projects.status === 200, `peer-a Projects failed: ${JSON.stringify(projects.body)}`);
	return {
		issues: projects.body.migration_issues ?? [],
		unmatched: projects.body.migration_unmatched_received ?? [],
	};
}

function report(ctx: ScenarioContext, artifact: string): string {
	const result = ctx.compose.exec(
		"peer-a",
		[...CLI_PREFIX, "sync", "migration", "status", ...DB],
		artifact,
		120_000,
	);
	assertStatus(result.status, 0, `peer-a migration report failed: ${result.stderr}`);
	return `${result.stdout}\n${result.stderr}`;
}

function configureRehearsalOldFilter(
	ctx: ScenarioContext,
	ids: Record<Peer, PeerIdentity>,
	{ active }: { active: boolean },
) {
	for (const peer of PEERS.filter((peer) => peer !== "peer-c"))
		fixture(ctx, peer, "fixture-peer-exclude", `old-filter-${peer}-${active ? "set" : "clear"}`, {
			peer: ids["peer-c"].device_id, ...(active && { project: PROJECTS.one.split("/").at(-1) ?? "" }),
		});
}

async function seedOlderTeamHistory(ctx: ScenarioContext, ids: Record<Peer, PeerIdentity>, named: boolean) {
	// Arrange: Ana's admin device knows the Team. Ana and Ben map the three
	// Projects to the older scope, and Ben maps new Projects there by pattern.
	fixture(ctx, "peer-a", "seed-team", "09-seed-team", {
		group: GROUP,
		people: JSON.stringify(
			Object.fromEntries(PEERS.map((peer) => [PEOPLE[peer], ids[peer].device_id])),
		),
	});
	for (const peer of ["peer-a", "peer-b"] as const)
		fixture(ctx, peer, "map", `10-map-${peer}`, {
			scope: SOURCE,
			projects: [PROJECTS.one, PROJECTS.two, PROJECTS.three].join(","),
			...(peer === "peer-b" ? { pattern: NEW_PROJECT_PATTERN } : {}),
		});
	fixture(ctx, "peer-a", "write", "11-a-one", { project: PROJECTS.one, title: "one-a" });
	fixture(ctx, "peer-a", "write", "11-a-two", { project: PROJECTS.two, title: "two-a" });
	fixture(ctx, "peer-b", "write", "11-b-two", { project: PROJECTS.two, title: "two-b" });
	const before = ["one-a", "two-a", "two-b", "three-b-0491", "unassigned-b-0491"];
	await waitForReadable(
		ctx,
		Object.fromEntries(PEERS.map((peer) => [
			peer, named && peer === "peer-c" ? before.filter((title) => title !== "one-a") : before,
		])),
		"12-older-scope-synced",
	);
	return before;
}

const CANDIDATE_ENV = [...TLS_ENV, "CODEMEM_TEST_NAMED_ATTACHMENT=1"];
const CLOSED_DESTINATION = `managed-project:${"a".repeat(64)}`;

function attachmentCommand<T>(
	ctx: ScenarioContext, service: Peer, action: string, input: unknown, evidence?: unknown,
): T {
	const result = ctx.compose.exec(service, [
		"env", ...CANDIDATE_ENV,
		...(service === "peer-a" ? [`CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET=${ADMIN_SECRET}`] : []),
		"pnpm", "exec", "tsx", "--conditions", "source", "e2e/scripts/project-move-attachment.ts",
		action, JSON.stringify(input), ...(evidence ? [JSON.stringify(evidence)] : []),
	], `13-attachment-${action}-${service}`, 30_000, { allowFailure: true });
	assertStatus(result.status, 0, `${service} ${action}: ${result.stderr}`);
	return parseJson<T>(result.stdout.trim().split("\n").at(-1) ?? "", action);
}

function provisionRehearsalDestination(ctx: ScenarioContext, ids: Record<Peer, PeerIdentity>) {
	coordinator(ctx, ["domain", "create", GROUP, CLOSED_DESTINATION, "--label", "Rehearsal destination",
		"--kind", "managed_project", "--coordinator-id", COORDINATOR], "13-attachment-destination");
	const recipients = ["peer-a", "peer-c"] as const;
	for (const peer of recipients)
		coordinator(ctx, ["domain", "grant", GROUP, CLOSED_DESTINATION, ids[peer].device_id,
			"--effect-id", `rehearsal-${peer}`], `13-attachment-grant-${peer}`);
	return recipients.map((peer) => ids[peer].device_id);
}

async function rehearseNamedAttachment(ctx: ScenarioContext, ids: Record<Peer, PeerIdentity>, before: string[]) {
	const recipients = provisionRehearsalDestination(ctx, ids);
	const stopped = quiesceProjectMoveFixture(ctx, ids, "13-legacy-senders");
	for (const peer of PEERS) {
		assertStatus(ctx.compose.start(peer, `13-candidate-container-${peer}`).status, 0, `${peer} candidate sandbox failed`);
		config(ctx, peer, "off", `13-candidate-config-${peer}`, { named: true });
	}
	configureRehearsalOldFilter(ctx, ids, { active: false });
	verifyIdleCandidateFixture(ctx, stopped, "13-candidate-idle");
	// The restarted containers run only their idle process. Prepare before any
	// candidate sync service can open a generation-zero transport window.
	const attempt = attachmentCommand<Record<string, unknown>>(ctx, "peer-a", "prepare", {
		groupId: GROUP, sourceScopeId: SOURCE, destinationScopeId: CLOSED_DESTINATION,
		projectName: PROJECTS.one.split("/").at(-1), recipients,
	}, stopped);
	for (const peer of PEERS) startServer(ctx, peer, `13-candidate-start-${peer}`, { env: CANDIDATE_ENV });
	for (const peer of PEERS) await waitForServer(ctx, peer, `13-candidate-ready-${peer}`);
	for (const peer of PEERS) await waitFor(async () => {
		const ack = attachmentCommand<{ kind: string; deviceId: string }>(ctx, peer, "ack", attempt, stopped);
		assert(ack.kind === "acknowledged" && ack.deviceId === ids[peer].device_id, `${peer} ACK mismatched`);
	}, { description: `${peer} prepared assignment ACK`, timeoutMs: 120_000, intervalMs: 2_000 });
	const committed = attachmentCommand<{ kind: string }>(ctx, "peer-a", "commit", attempt);
	assert(committed.kind === "committed", "Fixture commit did not finish");
	await waitFor(async () => {
		checkNamedResult(fixture(ctx, "peer-a", "summary", "14-author-moved"), before, "peer-a");
	}, { description: "author service to move its committed row", timeoutMs: 60_000, intervalMs: 2_000 });
	ctx.compose.exec("peer-a", ["node", "--input-type=module", "-e",
		`import { statSync } from "node:fs"; const backup = statSync("/data/mem.sqlite.before-project-moves.sqlite"); if (!backup.isFile() || !backup.size || (backup.mode & 0o777) !== 0o600) process.exit(1);`,
	], "14-author-private-backup", 15_000);
	ctx.compose.exec("peer-c", ["env", ...CANDIDATE_ENV, ...CLI_PREFIX, "sync", "once",
		...DB, "--peer", ids["peer-a"].device_id, "--json"], "14-candidate-sync-once", 30_000);
	await waitFor(async () => {
		const state = summaries(ctx, "14-named-result");
		for (const peer of PEERS) checkNamedResult(state[peer], before, peer);
	}, { description: "authored row and exact recipient copies", timeoutMs: 120_000, intervalMs: 2_000 });
	assert(
		JSON.stringify(boundaries(ctx, "14-named-boundaries").get(CLOSED_DESTINATION)) ===
		JSON.stringify(recipients.toSorted()),
		"Committed destination membership differs from the reviewed recipients",
	);
	ctx.compose.down("15-closed-cohort-down");
}

function checkNamedResult(state: DeviceSummary, before: string[], peer: Peer) {
	const moves = peer === "peer-a" || peer === "peer-c";
	const expectedScope = moves ? CLOSED_DESTINATION : SOURCE;
	assert(state.rows.filter(({ title }) => title === "one-a").length === 1 &&
		state.rows.some(({ title, scope_id }) => title === "one-a" && scope_id === expectedScope),
		`${peer} has not preserved one copy of one-a in ${expectedScope}`);
	assert(state.duplicates.length === 0 &&
		JSON.stringify(state.readable) === JSON.stringify([...before].sort()),
		`${peer} changed its readable history or duplicated a copy`);
	assert(state.rows.filter(({ title }) => title !== "one-a").every(({ scope_id }) => scope_id === SOURCE),
		`${peer} moved an unselected Project`);
}

export async function runProjectMovesScenario(ctx: ScenarioContext): Promise<void> {
	ctx.recordNote(
		"scenario.txt",
		"Project moves: one older Team scope with three Projects and memories without a Project moves to per-Project boundaries on four devices, through the report, the version gate, a device offline during the move, a removed person, a Project created after the move, and a store upgraded from 0.49.1.",
	);
	ctx.compose.down("00-compose-down-pre", true);
	ctx.compose.up(["coordinator", ...PEERS], "01-compose-up");
	const ids = await connectDevices(ctx);
	const named = process.env.CODEMEM_E2E_PROJECT_MOVE_QUIESCENCE === "1";
	// Cam starts without this Project's legacy copy. Ben and Dee retain their
	// copies, so the rehearsal distinguishes new delivery from replica adoption.
	if (named) configureRehearsalOldFilter(ctx, ids, { active: true });
	const before = await seedOlderTeamHistory(ctx, ids, named);
	if (named) {
		await rehearseNamedAttachment(ctx, ids, before);
		return;
	}
	if (!PROJECT_MOVE_REQUESTS_RELEASED) {
		await verifyUpgradeWithoutCutover(ctx, before);
		return;
	}
	const device = (peer: Peer) => ids[peer].device_id;
	// A failed check here is recorded and the run goes on, so one run reports
	// every scenario. The run still fails at the end.
	const failures: string[] = [];
	const softly = async (check: () => unknown) => {
		try {
			await check();
		} catch (error) {
			failures.push(error instanceof Error ? error.message : String(error));
		}
	};
	// What Dee's device reads, exactly. Dee was removed from the Team before the switch.
	const assertDeeReads = (
		all: Record<Peer, DeviceSummary>,
		expected: readonly string[],
		when: string,
	) => {
		const readable = JSON.stringify(all["peer-d"].readable);
		assert(
			readable === JSON.stringify([...expected].sort()),
			`${when}, Dee's device reads ${readable}, expected ${JSON.stringify([...expected].sort())}`,
		);
	};
	const deeReads = (all: Record<Peer, DeviceSummary>, expected: readonly string[], when: string) =>
		softly(() => assertDeeReads(all, expected, when));

	// Act: Ana removes Dee from the Team. The coordinator keeps Dee's row in the
	// older scope, so only the devices that applied the removal stop syncing with Dee.
	await removeDee(ctx);

	// Assert (1): with the setting off, the report prints each Project's mapping
	// and recipients, and nothing moves.
	const offReport = report(ctx, "14-report-off");
	for (const name of ["moves-one", "moves-two", "moves-three", "Unassigned"])
		assert(offReport.includes(name), `the report doesn't name ${name}:\n${offReport}`);
	assert(offReport.includes("Moves Team"), `the report doesn't name the Team:\n${offReport}`);
	assert(boundaries(ctx, "14-boundaries-off").size === 0, "a Project moved with the setting off");

	// Act (2): every device but Cam's turns the setting on.
	for (const peer of ["peer-a", "peer-b", "peer-d"] as const) {
		config(ctx, peer, "on", `15-config-on-${peer}`);
		await restart(ctx, peer, `15-restart-${peer}`);
	}

	// Assert (3): the older scope's Team link is only assumed, and Dee was removed
	// from the Team, so the Viewer holds every Project and names Dee.
	await waitFor(
		async () => {
			const { issues } = await migrationState(ctx, "16-issues-held-for-dee");
			const held = issues
				.filter(
					({ reason, people }) =>
						reason === "removed_from_assumed_team" && JSON.stringify(people) === '["Dee"]',
				)
				.map(({ projectIdentity }) => projectIdentity)
				.sort();
			assert(
				issues.length === MOVED_IDENTITIES.length &&
					JSON.stringify(held) === JSON.stringify([...MOVED_IDENTITIES].sort()),
				`expected the four Projects held for Dee: ${JSON.stringify(issues)}`,
			);
		},
		{ description: "Viewer holds the Projects for Dee", timeoutMs: 180_000, intervalMs: 5_000 },
	);
	assert(boundaries(ctx, "16-boundaries-held").size === 0, "a Project moved while held for Dee");

	// Act (3): Ana deactivates Dee, as the Viewer asks.
	const deactivated = await request<{ ok?: boolean }>(
		ctx,
		"peer-a",
		"/api/sync/actors/deactivate",
		"16-deactivate-dee",
		{ actor_id: "person-dee" },
	);
	assert(deactivated.body.ok === true, `Dee's deactivation: ${JSON.stringify(deactivated.body)}`);

	let waitingUnmatched: Array<{ sourceScopeId: string; memoryCount: number }> = [];
	// Assert (2): the Viewer lists exactly the four Projects, each waiting for
	// Cam's device alone, and counts Ben's copies on Ana's device that name no
	// Project it can identify. Nothing moves.
	await waitFor(
		async () => {
			const { issues, unmatched } = await migrationState(ctx, "16-issues-waiting");
			const waiting = issues
				.filter(
					({ reason, devices }) =>
						reason === "devices_not_updated" &&
						JSON.stringify(devices.map(({ deviceId }) => deviceId)) ===
							JSON.stringify([device("peer-c")]),
				)
				.map(({ projectIdentity }) => projectIdentity)
				.sort();
			assert(
				issues.length === MOVED_IDENTITIES.length &&
					JSON.stringify(waiting) === JSON.stringify([...MOVED_IDENTITIES].sort()),
				`expected the four Projects waiting for Cam's device: ${JSON.stringify(issues)}`,
			);
			waitingUnmatched = unmatched;
		},
		{ description: "Viewer names Cam's device", timeoutMs: 180_000, intervalMs: 5_000 },
	);
	// two-b and three-b-0491 reached Ana's device without their git remote.
	await softly(() =>
		assert(
			JSON.stringify(waitingUnmatched.map(({ sourceScopeId, memoryCount }) => [sourceScopeId, memoryCount])) ===
				JSON.stringify([[SOURCE, 2]]),
			`expected 2 unmatched copies in the older scope: ${JSON.stringify(waitingUnmatched)}`,
		),
	);
	const waitingReport = report(ctx, "16-report-waiting");
	await softly(() =>
		assert(
			waitingReport.includes("Cam's device"),
			`the report doesn't name Cam's device:\n${waitingReport}`,
		),
	);
	assert(boundaries(ctx, "16-boundaries-waiting").size === 0, "a Project moved past the gate");

	// Arrange (6): Ben's device goes offline after advertising the setting, and
	// writes in the second Project while the others move.
	await restart(ctx, "peer-b", "17-b-offline", false);
	fixture(ctx, "peer-b", "write", "17-b-offline-two", { project: PROJECTS.two, title: "two-b-offline" });

	// Act (2): Cam's device turns the setting on.
	config(ctx, "peer-c", "on", "18-config-on-peer-c");
	await restart(ctx, "peer-c", "18-restart-peer-c");

	// Assert (1, 3): every Project, and the memories without a Project, get their
	// own boundary shared with Ana, Ben and Cam. Dee's device is on none.
	const team = TEAM.map(device).sort();
	const expectedBoundaries = MOVED_IDENTITIES.map((identity) => managedProjectScopeId(GROUP, identity));
	let moved = new Map<string, string[]>();
	await waitFor(
		async () => {
			moved = boundaries(ctx, "19-boundaries");
			for (const scopeId of expectedBoundaries)
				assert(
					JSON.stringify(moved.get(scopeId)) === JSON.stringify(team),
					`${scopeId} is shared with ${JSON.stringify(moved.get(scopeId))}`,
				);
		},
		{ description: "every Project moves", timeoutMs: 240_000, intervalMs: 5_000 },
	);
	await softly(() => {
		const extra = [...moved.keys()].filter((scopeId) => !expectedBoundaries.includes(scopeId));
		assert(extra.length === 0, `boundaries for Projects that don't exist: ${JSON.stringify(extra)}`);
	});
	// Each device restamps only what it wrote, after it reads the move log, so
	// Ana's memories move on their own and Ben's wait for Ben's device.
	let afterMove = summaries(ctx, "20-moved-first");
	await waitFor(
		async () => {
			afterMove = await waitForReadable(
				ctx,
				{ "peer-a": before, "peer-c": before, "peer-d": before },
				"20-moved",
			);
			for (const peer of ["peer-a", "peer-c"] as const)
				assertOnBoundaries(afterMove[peer], ["one-a", "two-a"], peer);
		},
		{ description: "Ana's memories move", timeoutMs: 240_000, intervalMs: 5_000 },
	);
	assert(
		!afterMove["peer-d"].memberships.some(({ kind }) => kind === "managed_project"),
		`Dee's device is on a boundary: ${JSON.stringify(afterMove["peer-d"].memberships)}`,
	);

	// Act + Assert (6): Ben's device comes back. Its memories, including the one
	// written offline and the ones from before the upgrade, arrive once and move.
	await restart(ctx, "peer-b", "21-b-online");
	const withOffline = [...before, "two-b-offline"];
	let caughtUp: Record<Peer, DeviceSummary> | null = null;
	await softly(() =>
		waitFor(
			async () => {
				caughtUp = await waitForReadable(
					ctx,
					{ "peer-a": withOffline, "peer-b": withOffline, "peer-c": withOffline },
					"22-b-caught-up",
				);
				for (const peer of TEAM) assertOnBoundaries(caughtUp[peer], withOffline, peer);
			},
			{ description: "Ben's memories move", timeoutMs: 240_000, intervalMs: 5_000 },
		),
	);
	// (3) Nothing written after the switch in a Project that has moved reaches
	// Dee's device, including what Ben wrote offline.
	await deeReads(caughtUp ?? summaries(ctx, "22-dee"), before, "after Ben's device returns");

	// Act + Assert (4): Ben starts a new Project that his pattern mapping puts in
	// the older scope. Ana's admin device has never opened it. Ben's device reports
	// it to the coordinator, and the admin device's next pass moves it to its own
	// boundary, shared with the Team's devices.
	fixture(ctx, "peer-b", "write", "23-b-fresh", { project: PROJECTS.fresh, title: "fresh-b" });
	const freshBoundary = managedProjectScopeId(GROUP, PROJECTS.fresh);
	await softly(() =>
		waitFor(
			async () => {
				const members = boundaries(ctx, "24-boundaries-fresh").get(freshBoundary);
				assert(
					JSON.stringify(members) === JSON.stringify(team),
					`the new Project's boundary ${freshBoundary} is shared with ${JSON.stringify(members)}`,
				);
			},
			{ description: "the new Project moves", timeoutMs: 240_000, intervalMs: 5_000 },
		),
	);
	const withFresh = [...withOffline, "fresh-b"];
	await softly(() =>
		waitFor(
			async () => {
				const delivered = await waitForReadable(
					ctx,
					{ "peer-a": withFresh, "peer-b": withFresh, "peer-c": withFresh },
					"25-fresh-delivered",
				);
				for (const peer of TEAM) assertOnBoundaries(delivered[peer], withFresh, peer);
			},
			{ description: "the new Project's memory moves", timeoutMs: 240_000, intervalMs: 5_000 },
		),
	);
	// A memory Ben writes in the new Project after its move reaches the Team's
	// devices on its boundary, and not Dee's.
	fixture(ctx, "peer-b", "write", "25-b-fresh-after", {
		project: PROJECTS.fresh,
		title: "fresh-b-after",
	});
	const withAfterMove = [...withFresh, "fresh-b-after"];
	await softly(() =>
		waitFor(
			async () => {
				const delivered = await waitForReadable(
					ctx,
					{ "peer-a": withAfterMove, "peer-b": withAfterMove, "peer-c": withAfterMove },
					"25-fresh-after-delivered",
				);
				for (const peer of TEAM) assertOnBoundaries(delivered[peer], ["fresh-b-after"], peer);
			},
			{ description: "the later memory arrives", timeoutMs: 240_000, intervalMs: 5_000 },
		),
	);
	// Known limit in 0.50: a person removed from a Team still receives Projects that
	// haven't moved. The coordinator keeps Dee's membership in the older scope,
	// which syncs the new Project until it moves, so fresh-b, written before the
	// move, may or may not reach Dee's device: that depends on whether Dee's device
	// pulls before the move. So this checks only what must hold either way: nothing
	// written after the move reaches Dee's device, and it's on no boundary.
	const deeAfterNewProject = (all: Record<Peer, DeviceSummary>, when: string) => {
		const withFreshB = [...before, "fresh-b"].sort();
		const readable = JSON.stringify(all["peer-d"].readable);
		assert(
			readable === JSON.stringify([...before].sort()) || readable === JSON.stringify(withFreshB),
			`${when}, Dee's device reads ${readable}, expected the memories from before the switch, with or without fresh-b`,
		);
		assert(
			!all["peer-d"].memberships.some(({ kind }) => kind === "managed_project"),
			`${when}, Dee's device is on a boundary: ${JSON.stringify(all["peer-d"].memberships)}`,
		);
	};
	await softly(() => deeAfterNewProject(summaries(ctx, "25-dee"), "after the new Project"));

	// Act + Assert (5): a memory without a Project written after the move stays
	// on its device. The one from before the move is on its own boundary.
	fixture(ctx, "peer-a", "write", "26-a-no-project", { project: "none", title: "no-project-a" });
	const final = await waitForReadable(
		ctx,
		{
			"peer-a": [...withAfterMove, "no-project-a"],
			"peer-b": withAfterMove,
			"peer-c": withAfterMove,
		},
		"27-final",
	);
	assert(
		final["peer-a"].rows.find(({ title }) => title === "no-project-a")?.scope_id === "local-default",
		"the memory without a Project left the device",
	);
	await softly(() => deeAfterNewProject(final, "at the end"));
	const { issues: remainingIssues, unmatched: remainingUnmatched } = await migrationState(
		ctx,
		"28-issues-final",
	);
	// Every copy has moved, so nothing is left in the older scope to place.
	await softly(() =>
		assert(
			remainingUnmatched.length === 0,
			`Ana's device still has unplaced copies: ${JSON.stringify(remainingUnmatched)}`,
		),
	);
	await softly(() =>
		assert(
			remainingIssues.length === 0,
			`the Viewer still reports Project move issues: ${JSON.stringify(remainingIssues)}`,
		),
	);

	// Act + Assert (8): Ben's device goes back to the backup it wrote before its
	// first move. It catches up again: it reads what it read before, each memory
	// once and on its Project's boundary, the others don't change, and nothing is
	// deleted anywhere.
	const beforeRestore = summaries(ctx, "28-before-restore");
	await restart(ctx, "peer-b", "28-b-offline-for-restore", false);
	const backup = "/data/mem.sqlite.before-project-moves.sqlite";
	const restore = ctx.compose.exec(
		"peer-b",
		[
			"sh",
			"-c",
			`test -f ${backup} && rm -f /data/mem.sqlite-wal /data/mem.sqlite-shm && cp ${backup} /data/mem.sqlite`,
		],
		"28-b-restore-backup",
		60_000,
	);
	assertStatus(restore.status, 0, `Ben's device has no backup to restore: ${restore.stderr}`);
	// (8, sync once) With no service running, `codemem sync once` moves Ben's own
	// memories again before it contacts any device. Its exit status isn't checked,
	// because a pass with one device can fail while the restored device catches up
	// on a Project boundary.
	ctx.compose.exec(
		"peer-b",
		["env", ...TLS_ENV, ...CLI_PREFIX, "sync", "once", ...DB, "--json"],
		"29-b-sync-once",
		180_000,
		true,
	);
	const benOwn = ["two-b", "two-b-offline", "three-b-0491", "unassigned-b-0491"];
	await softly(() => {
		const restamped = fixture(ctx, "peer-b", "summary", "29-b-after-sync-once");
		assertOnBoundaries(restamped, benOwn, "peer-b");
		assert(
			restamped.duplicates.length === 0,
			`sync once left two rows of ${restamped.duplicates.join(", ")}`,
		);
	});
	startServer(ctx, "peer-b", "29-b-restored-start", { env: TLS_ENV });
	await waitForServer(ctx, "peer-b", "29-b-restored-ready");
	// The backup predates Ben's sync progress on every Project boundary, so the
	// first passes copy each boundary in full from the other devices. That brings
	// back fresh-b and fresh-b-after, which Ben wrote after the backup, with no
	// extra step. A memory written after the backup in a Project still on the older
	// scope wouldn't come back this way, because a device accepts only changes the
	// device it syncs with wrote, and Ben's progress there predates the backup.
	const benExpected = beforeRestore["peer-b"].readable;
	await softly(() =>
		waitFor(
			async () => {
				const restored = await waitForReadable(ctx, { "peer-b": benExpected }, "30-b-restored");
				assertOnBoundaries(restored["peer-b"], withAfterMove, "peer-b");
			},
			{ description: "Ben's restored device catches up", timeoutMs: 300_000, intervalMs: 5_000 },
		),
	);
	const afterRestore = summaries(ctx, "31-after-restore");
	for (const peer of ["peer-a", "peer-c", "peer-d"] as const)
		await softly(() =>
			assert(
				JSON.stringify(afterRestore[peer].rows) === JSON.stringify(beforeRestore[peer].rows),
				`${peer} changed after Ben's restore: ${JSON.stringify(beforeRestore[peer].rows)} became ${JSON.stringify(afterRestore[peer].rows)}`,
			),
		);
	for (const peer of PEERS)
		await softly(() => {
			const lost = beforeRestore[peer].rows
				.map(({ title }) => title)
				.filter((title) => !afterRestore[peer].rows.some((row) => row.title === title));
			assert(lost.length === 0, `${peer} lost ${JSON.stringify(lost)} after Ben's restore`);
		});
	await softly(() =>
		assert(
			["fresh-b", "fresh-b-after"].every(
				(late) => afterRestore["peer-b"].rows.filter(({ title }) => title === late).length === 1,
			) &&
				afterRestore["peer-b"].duplicates.length === 0,
			`Ben's restored device holds ${JSON.stringify(afterRestore["peer-b"].rows)}`,
		),
	);

	for (const peer of PEERS)
		ctx.compose.copyFromContainer(
			`${peer}:/data/mem.sqlite`,
			`${ctx.artifactsDir}/db/${peer}-project-moves.sqlite`,
			`29-copy-${peer}`,
		);
	ctx.compose.copyFromContainer(
		"coordinator:/data/coordinator.sqlite",
		`${ctx.artifactsDir}/db/coordinator-project-moves.sqlite`,
		"29-copy-coordinator",
	);
	if (failures.length > 0) throw new Error(failures.join("\n\n"));
	if (!ctx.keepStackOnFailure) ctx.compose.down("30-compose-down-post");
}

async function verifyUpgradeWithoutCutover(ctx: ScenarioContext, before: readonly string[]) {
	const initial = report(ctx, "14-upgrade-release-report");
	assert(initial.includes("moves-one"), "Upgrade report lost the legacy Project");
	for (const peer of PEERS) {
		config(ctx, peer, "on", `15-retained-beta-config-${peer}`);
		await restart(ctx, peer, `15-upgrade-${peer}`);
	}
	const title = "legacy-sync-after-upgrade";
	fixture(ctx, "peer-a", "write", "16-write-after-upgrade", { project: PROJECTS.one, title });
	const expected = [...before, title];
	await waitForReadable(
		ctx,
		Object.fromEntries(PEERS.map((peer) => [peer, expected])),
		"17-legacy-sync-continues",
	);
	assert(boundaries(ctx, "18-release-no-cutover").size === 0, "Upgrade release started a Project move");
	if (!ctx.keepStackOnFailure) ctx.compose.down("19-upgrade-fixture-down");
}
