import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	createHistoricalStore,
	releases,
} from "../../packages/core/src/project-migration-history-test-fixtures.js";
import { assert, assertStatus } from "../lib/assert.js";
import {
	ADMIN_SECRET,
	CLI_PREFIX,
	type PeerIdentity,
	parseJson,
	readPeerIdentity,
	writePeerConfig,
} from "../lib/coordinator.js";
import { COORDINATOR_HTTPS_URL, serveCoordinatorOverHttps, TLS_ENV } from "../lib/coordinator-https.js";
import type { ScenarioContext } from "../lib/scenario-context.js";
import { startServer, waitForServer } from "../lib/viewer.js";
import { waitFor } from "../lib/wait.js";

/*
 * Devices no longer move Projects out of an older Team scope.
 *
 * Four devices, one per person: Ana's device (peer-a) is the admin device, Ben
 * (peer-b) and Ana write, Cam's device (peer-c) only receives, and Dee (peer-d)
 * is a fourth member. peer-b starts from a store in the released 0.49.1 shape,
 * holding memories it wrote before the upgrade: one in the third Project and one
 * without a Project.
 *
 * Nothing crosses devices until the admin device records each Project in the
 * older scope with its remote (ADR 0009). Then the Projects' memories reach every
 * device, while peer-b's pre-upgrade memories, which recorded no repository, stay
 * on peer-b. After the devices restart, sync continues and no Project moves.
 */

const GROUP = "moves-group";
/** Devices reach the coordinator over HTTPS, as in production. */
const COORDINATOR = COORDINATOR_HTTPS_URL;
const SOURCE = "scope-moves-team";
const DB = ["--db-path", "/data/mem.sqlite"];
const PROJECTS = {
	one: "https://example.invalid/e2e/moves-one.git",
	two: "https://example.invalid/e2e/moves-two.git",
	three: "https://example.invalid/e2e/moves-three.git",
	fresh: "https://example.invalid/e2e/new-fresh.git",
} as const;
const NEW_PROJECT_PATTERN = "https://example.invalid/e2e/new-*";
const PEOPLE = { "peer-a": "Ana", "peer-b": "Ben", "peer-c": "Cam", "peer-d": "Dee" } as const;
type Peer = keyof typeof PEOPLE;
const PEERS = Object.keys(PEOPLE) as Peer[];

interface DeviceSummary {
	device_id: string;
	rows: Array<{ title: string; scope_id: string | null; origin_device_id: string | null }>;
	readable: string[];
	duplicates: string[];
	memberships: Array<{ scope_id: string; kind: string; status: string }>;
	/** Sync passes this device finished without an error. */
	ok_attempts: number;
}

/** The Project name capture gives a checkout of `remote`. */
function projectName(remote: string): string {
	return remote.split("/").pop()?.replace(/\.git$/u, "") ?? remote;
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

function config(ctx: ScenarioContext, service: Peer, artifact: string) {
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
					VALUES (?, '/workspace/moves-three', 'moves-three', ?, 'e2e', '0.49.1')`)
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

async function connectDevices(ctx: ScenarioContext): Promise<Record<Peer, PeerIdentity>> {
	const identities = Object.fromEntries(
		PEERS.map((peer) => [peer, readPeerIdentity(ctx, peer, `02-identity-${peer}`)]),
	) as Record<Peer, PeerIdentity>;
	installReleasedStore(ctx, identities["peer-b"]);
	await serveCoordinatorOverHttps(ctx, PEERS, "03");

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
		config(ctx, peer, `06-config-${peer}`);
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

/**
 * Ana's admin device knows the Team. Ana and Ben map the three Projects to the older scope, and
 * Ben maps new Projects there by pattern. Ana and Ben then write memories in them.
 */
function seedOlderTeamHistory(ctx: ScenarioContext, ids: Record<Peer, PeerIdentity>) {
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
}

/**
 * Waits until every device finished two more successful sync passes, then checks that each still
 * reads only what it wrote. Without a Project record, no memory goes out.
 */
async function assertNothingCrosses(ctx: ScenarioContext) {
	const written: Record<Peer, readonly string[]> = {
		"peer-a": ["one-a", "two-a"],
		"peer-b": ["three-b-0491", "two-b", "unassigned-b-0491"],
		"peer-c": [],
		"peer-d": [],
	};
	const baseline = summaries(ctx, "12-before-records-baseline");
	await waitFor(
		async () => {
			const now = summaries(ctx, "12-before-records-passes");
			for (const peer of PEERS)
				assert(
					now[peer].ok_attempts >= baseline[peer].ok_attempts + 2,
					`${peer} has not finished two more sync passes`,
				);
		},
		{ description: "two more sync passes on every device", timeoutMs: 120_000, intervalMs: 5_000 },
	);
	await waitForReadable(ctx, written, "12-nothing-crosses-before-records");
}

/** Ana's admin device records each Project in the older scope with its own remote. */
function recordProjects(ctx: ScenarioContext) {
	for (const [key, remote] of Object.entries(PROJECTS).filter(([key]) => key !== "fresh")) {
		const name = projectName(remote);
		const result = ctx.compose.exec(
			"peer-a",
			[
				"env",
				...TLS_ENV,
				...CLI_PREFIX,
				"coordinator",
				"project",
				"set",
				name,
				SOURCE,
				"--remote",
				`example.invalid/e2e/${name}`,
				"--yes",
				...DB,
				"--json",
			],
			`13-record-${key}`,
			120_000,
		);
		assertStatus(result.status, 0, `recording ${name} failed: ${result.stderr}`);
		const { result: written } = parseJson<{ result: string }>(result.stdout, `13-record-${key}`);
		assert(written === "recorded", `recording ${name} returned ${written}`);
	}
}

/**
 * After the records exist, the memories written in each Project reach every device. The memories
 * peer-b wrote before upgrading have no recorded repository, so they stay on peer-b.
 */
async function verifyRecordedProjectsSync(ctx: ScenarioContext): Promise<string[]> {
	const sent = ["one-a", "two-a", "two-b"];
	const kept = ["three-b-0491", "unassigned-b-0491"];
	await waitForReadable(
		ctx,
		Object.fromEntries(PEERS.map((peer) => [peer, peer === "peer-b" ? [...sent, ...kept] : sent])),
		"14-recorded-projects-synced",
	);
	return sent;
}

export async function runProjectMovesScenario(ctx: ScenarioContext): Promise<void> {
	ctx.recordNote(
		"scenario.txt",
		"Project moves: one older Team scope with three Projects and memories without a Project, on four devices with a store upgraded from 0.49.1. Nothing syncs until each Project has a record. Then its memories reach every device, and after a restart sync continues and no Project moves.",
	);
	ctx.compose.down("00-compose-down-pre", true);
	ctx.compose.up(["coordinator", ...PEERS], "01-compose-up");
	const ids = await connectDevices(ctx);
	seedOlderTeamHistory(ctx, ids);
	await assertNothingCrosses(ctx);
	recordProjects(ctx);
	const sent = await verifyRecordedProjectsSync(ctx);
	await verifyUpgradeWithoutCutover(ctx, sent);
}

async function verifyUpgradeWithoutCutover(ctx: ScenarioContext, before: readonly string[]) {
	for (const peer of PEERS) {
		await restart(ctx, peer, `15-upgrade-${peer}`);
	}
	const title = "legacy-sync-after-upgrade";
	fixture(ctx, "peer-a", "write", "16-write-after-upgrade", { project: PROJECTS.one, title });
	const expected = [...before, title];
	const kept = ["three-b-0491", "unassigned-b-0491"];
	await waitForReadable(
		ctx,
		Object.fromEntries(
			PEERS.map((peer) => [peer, peer === "peer-b" ? [...expected, ...kept] : expected]),
		),
		"17-sync-continues-after-restart",
	);
	assert(boundaries(ctx, "18-release-no-cutover").size === 0, "Upgrade release started a Project move");
	if (!ctx.keepStackOnFailure) ctx.compose.down("19-upgrade-fixture-down");
}
