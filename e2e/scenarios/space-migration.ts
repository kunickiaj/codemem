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
import { request, startServer, waitForServer } from "../lib/viewer.js";
import { waitFor } from "../lib/wait.js";

/*
 * The admin device moves one Project of an older Space into its own Project with
 * the real CLI, and every other device takes part through its sync service.
 *
 * Four devices share the Space "Home" over the HTTPS coordinator. Ana's device
 * (peer-a) is the admin device. Ana and Ben (peer-b) write memories in the
 * Projects garden and orchard, and Ana has one memory without a Project. Ana's
 * device keeps garden from Cam's device (peer-c) through its pairing filter, so
 * the move leaves Cam's device out of garden. Dee's device (peer-d) only receives.
 */

const GROUP = "space-group";
const SPACE = "space-home";
const SPACE_LABEL = "Home";
const MOVED = "garden";
const KEPT = "orchard";
const REMOTES = {
	[MOVED]: "https://example.invalid/e2e/garden.git",
	[KEPT]: "https://example.invalid/e2e/orchard.git",
} as const;
const DB = ["--db-path", "/data/mem.sqlite"];
const PEOPLE = { "peer-a": "Ana", "peer-b": "Ben", "peer-c": "Cam", "peer-d": "Dee" } as const;
type Peer = keyof typeof PEOPLE;
const PEERS = Object.keys(PEOPLE) as Peer[];
const FILTERED: Peer = "peer-c";
const RECIPIENTS = PEERS.filter((peer) => peer !== FILTERED);
/** How long `move` may wait for every device to confirm, plus room to commit. */
const MOVE_TIMEOUT_MS = 11 * 60_000;
const ADMIN_SYNC_INTERVAL_S = 30;

interface DeviceSummary {
	device_id: string;
	rows: Array<{ title: string; scope_id: string | null }>;
}

interface PlanOutput {
	space: string;
	members: string[];
	projects: Array<{ projectName: string | null; rows: number; leftOut: string[] }>;
}

interface MoveOutput {
	space: string;
	results: Array<{
		project: string | null;
		outcome: { kind: string; recipients?: string[]; excluded?: string[]; reason?: string };
	}>;
}

function sorted(values: readonly string[]): string {
	return JSON.stringify([...values].sort());
}

function fixture(
	ctx: ScenarioContext,
	service: Peer,
	action: string,
	artifact: string,
	args: Record<string, string> = {},
): DeviceSummary {
	const flags = Object.entries(args).flatMap(([key, value]) => [`--${key}`, value]);
	const result = ctx.compose.exec(
		service,
		[
			"pnpm",
			"exec",
			"tsx",
			"--conditions",
			"source",
			"e2e/scripts/space-migration-fixture.ts",
			"--action",
			action,
			...flags,
		],
		artifact,
		120_000,
	);
	assertStatus(result.status, 0, `${service} fixture ${action} failed: ${result.stderr}`);
	return parseJson<DeviceSummary>(result.stdout.trim().split("\n").pop() ?? "", artifact);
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

/** Runs `codemem sync migration <args> --json` on the admin device. */
function migration<T>(ctx: ScenarioContext, args: string[], artifact: string, timeoutMs = 120_000): T {
	const result = ctx.compose.exec(
		"peer-a",
		["env", ...TLS_ENV, ...CLI_PREFIX, "sync", "migration", ...args, ...DB, "--json"],
		artifact,
		timeoutMs,
		true,
	);
	assertStatus(
		result.status,
		0,
		`sync migration ${args.join(" ")} failed: ${result.stdout}\n${result.stderr}`,
	);
	return parseJson<T>(result.stdout.trim().split("\n").pop() ?? "", artifact);
}

function writePeerSettings(ctx: ScenarioContext, peer: Peer, artifact: string) {
	writePeerConfig(
		ctx,
		peer,
		{
			sync_enabled: true,
			sync_host: "0.0.0.0",
			sync_port: 7337,
			// The coordinator allows each device 30 signed POSTs a minute, shared by its
			// sync service and the move command. At 5 seconds, the admin device's own
			// passes spend that budget and the move's commit poll gets rate_limited.
			sync_interval_s: peer === "peer-a" ? ADMIN_SYNC_INTERVAL_S : 5,
			sync_advertise: `http://${peer}:7337`,
			sync_coordinator_url: COORDINATOR_HTTPS_URL,
			sync_coordinator_group: GROUP,
			sync_device_name: `${PEOPLE[peer]}'s device`,
			sync_space_migration: "on",
			...(peer === "peer-a" ? { sync_coordinator_admin_secret: ADMIN_SECRET } : {}),
		},
		artifact,
	);
}

async function startSync(ctx: ScenarioContext, peer: Peer, artifact: string) {
	startServer(ctx, peer, `${artifact}-start`, { env: TLS_ENV });
	await waitForServer(ctx, peer, `${artifact}-ready`);
}

/** The coordinator admin creates the Space, enrolls each device and grants it the Space. */
function enrollDevices(ctx: ScenarioContext, ids: Record<Peer, PeerIdentity>) {
	coordinator(ctx, ["group", "create", GROUP, "--name", "Space migration"], "04-group");
	coordinator(
		ctx,
		[
			"domain",
			"create",
			GROUP,
			SPACE,
			"--label",
			SPACE_LABEL,
			"--kind",
			"team",
			"--coordinator-id",
			COORDINATOR_HTTPS_URL,
		],
		"04-space",
	);
	for (const peer of PEERS) {
		const { device_id, fingerprint, public_key } = ids[peer];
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
			["domain", "grant", GROUP, SPACE, device_id, "--effect-id", `e2e-grant-${peer}`],
			`05-grant-${peer}`,
		);
	}
}

/** Every device pairs with every other, as an older Space's devices did. */
async function pairDevices(ctx: ScenarioContext, ids: Record<Peer, PeerIdentity>) {
	for (const peer of PEERS)
		for (const other of PEERS.filter((candidate) => candidate !== peer))
			await waitFor(
				async () => {
					const result = ctx.compose.exec(
						peer,
						[
							"env",
							...TLS_ENV,
							"pnpm",
							"exec",
							"tsx",
							"--conditions",
							"source",
							"e2e/scripts/accept-discovered.ts",
							"--peer-device-id",
							ids[other].device_id,
							"--fingerprint",
							ids[other].fingerprint,
						],
						`08-pair-${peer}-${other}`,
						120_000,
						true,
					);
					assertStatus(result.status, 0, `${peer} can't pair with ${other}: ${result.stderr}`);
				},
				{ description: `${peer} pairs with ${other}`, timeoutMs: 120_000, intervalMs: 5_000 },
			);
}

/** Ana's device stops sending garden to Cam's device, through the Viewer's pairing filter. */
async function excludeMovedProjectFromCam(ctx: ScenarioContext, ids: Record<Peer, PeerIdentity>) {
	const saved = await request<{ ok?: boolean; error?: string }>(
		ctx,
		"peer-a",
		"/api/sync/peers/scope",
		"09-filter-cam",
		{ peer_device_id: ids[FILTERED].device_id, include: [], exclude: [MOVED] },
	);
	assert(
		saved.status === 200 && saved.body.ok === true,
		`Ana's device couldn't filter garden from Cam's device: ${JSON.stringify(saved)}`,
	);
}

function summaries(ctx: ScenarioContext, artifact: string): Record<Peer, DeviceSummary> {
	return Object.fromEntries(
		PEERS.map((peer) => [peer, fixture(ctx, peer, "summary", `${artifact}-${peer}`)]),
	) as Record<Peer, DeviceSummary>;
}

function titles(summary: DeviceSummary): string[] {
	return summary.rows.map(({ title }) => title).sort();
}

function scopeOf(summary: DeviceSummary, title: string): string | null | undefined {
	const rows = summary.rows.filter((row) => row.title === title);
	assert(rows.length <= 1, `${summary.device_id} holds ${rows.length} rows of ${title}`);
	return rows[0]?.scope_id;
}

/** Waits until each listed device holds exactly `expected` titles. */
async function waitForTitles(
	ctx: ScenarioContext,
	expected: Partial<Record<Peer, readonly string[]>>,
	artifact: string,
): Promise<Record<Peer, DeviceSummary>> {
	let last: Record<Peer, DeviceSummary> | undefined;
	await waitFor(
		async () => {
			last = summaries(ctx, artifact);
			for (const [peer, want] of Object.entries(expected) as Array<[Peer, string[]]>) {
				const held = titles(last[peer]);
				assert(
					JSON.stringify(held) === sorted(want),
					`${peer} holds ${JSON.stringify(held)}, expected ${sorted(want)}`,
				);
			}
		},
		{ description: artifact, timeoutMs: 240_000, intervalMs: 5_000 },
	);
	assert(last, `${artifact}: no summaries`);
	return last;
}

/** Ana and Ben write in both Projects, and Ana writes one memory without a Project. */
async function seedSpace(ctx: ScenarioContext) {
	for (const peer of ["peer-a", "peer-b"] as const)
		fixture(ctx, peer, "map", `10-map-${peer}`, {
			space: SPACE,
			remotes: Object.values(REMOTES).join(","),
		});
	const writes: Array<[Peer, string, string]> = [
		["peer-a", MOVED, "garden-a"],
		["peer-a", "none", "loose-a"],
		["peer-b", MOVED, "garden-b"],
		["peer-b", KEPT, "orchard-b"],
	];
	for (const [peer, project, title] of writes)
		fixture(ctx, peer, "write", `11-write-${title}`, {
			project,
			title,
			space: SPACE,
			...(project === "none" ? {} : { remote: REMOTES[project as keyof typeof REMOTES] }),
		});
	const all = writes.map(([, , title]) => title);
	// Cam's device can still get garden from the devices without a filter, so this
	// waits only for what every device receives.
	const synced = await waitForTitles(
		ctx,
		Object.fromEntries(RECIPIENTS.map((peer) => [peer, all])),
		"12-space-synced",
	);
	await waitFor(
		async () => {
			const cam = titles(fixture(ctx, FILTERED, "summary", "12-space-synced-cam"));
			assert(
				["loose-a", "orchard-b"].every((title) => cam.includes(title)),
				`Cam's device holds ${JSON.stringify(cam)}`,
			);
		},
		{ description: "Cam's device syncs the Space", timeoutMs: 240_000, intervalMs: 5_000 },
	);
	for (const peer of RECIPIENTS)
		for (const title of titles(synced[peer]))
			assert(scopeOf(synced[peer], title) === SPACE, `${peer} holds ${title} outside the Space`);
}

function assertPlan(plan: PlanOutput, ids: Record<Peer, PeerIdentity>) {
	assert(plan.space === SPACE, `plan names Space ${plan.space}`);
	assert(
		sorted(plan.members) === sorted(PEERS.map((peer) => ids[peer].device_id)),
		`plan lists members ${JSON.stringify(plan.members)}`,
	);
	const byName = new Map(plan.projects.map((project) => [project.projectName, project]));
	assert(
		sorted([...byName.keys()].map(String)) === sorted([MOVED, KEPT, "null"]),
		`plan lists Projects ${JSON.stringify(plan.projects)}`,
	);
	assert(
		JSON.stringify(byName.get(MOVED)?.leftOut) === JSON.stringify([ids[FILTERED].device_id]),
		`plan doesn't leave Cam's device out of garden: ${JSON.stringify(byName.get(MOVED))}`,
	);
	for (const name of [KEPT, null])
		assert(
			byName.get(name)?.leftOut.length === 0,
			`plan leaves a device out of ${name ?? "Unassigned"}: ${JSON.stringify(byName.get(name))}`,
		);
}

function assertMoved(move: MoveOutput, ids: Record<Peer, PeerIdentity>) {
	const [result, ...extra] = move.results;
	assert(result && extra.length === 0, `move reported ${JSON.stringify(move.results)}`);
	assert(
		result.project === MOVED && result.outcome.kind === "moved",
		`garden didn't move: ${JSON.stringify(result)}`,
	);
	assert(
		sorted(result.outcome.recipients ?? []) === sorted(RECIPIENTS.map((peer) => ids[peer].device_id)),
		`move shared garden with ${JSON.stringify(result.outcome.recipients)}`,
	);
	assert(
		JSON.stringify(result.outcome.excluded) === JSON.stringify([ids[FILTERED].device_id]),
		`move didn't leave Cam's device out: ${JSON.stringify(result.outcome.excluded)}`,
	);
}

function scopesOf(summary: DeviceSummary, title: string): string[] {
	return summary.rows.filter((row) => row.title === title).map((row) => String(row.scope_id));
}

/**
 * Waits until every recipient holds garden under one new Project scope and keeps
 * orchard and the memory without a Project in the Space. Returns that scope.
 */
async function waitForRestamp(ctx: ScenarioContext): Promise<string> {
	let destination = "";
	await waitFor(
		async () => {
			const all = summaries(ctx, "15-restamped");
			const scopes = new Set(
				RECIPIENTS.flatMap((peer) =>
					["garden-a", "garden-b"].flatMap((title) =>
						scopesOf(all[peer], title).filter((scope) => scope !== SPACE),
					),
				),
			);
			const [scope, ...others] = [...scopes];
			assert(
				typeof scope === "string" && others.length === 0 && scope.startsWith("managed-project:"),
				`recipients hold garden in ${JSON.stringify([...scopes])}`,
			);
			for (const peer of RECIPIENTS)
				for (const title of ["garden-a", "garden-b"])
					assert(
						scopesOf(all[peer], title).includes(scope),
						`${peer} holds ${title} in ${JSON.stringify(scopesOf(all[peer], title))}`,
					);
			for (const peer of RECIPIENTS)
				for (const title of ["orchard-b", "loose-a"])
					assert(
						scopeOf(all[peer], title) === SPACE,
						`${peer} moved ${title} to ${scopeOf(all[peer], title)}`,
					);
			assert(
				!all[FILTERED].rows.some((row) => row.scope_id === scope),
				`Cam's device received garden under the new Project: ${JSON.stringify(all[FILTERED].rows)}`,
			);
			destination = scope;
		},
		{ description: "every recipient files garden under its Project", timeoutMs: 240_000, intervalMs: 5_000 },
	);
	return destination;
}

/** No recipient still holds a garden memory in the Space beside its copy in the Project. */
function leftInSpace(ctx: ScenarioContext, artifact: string): string[] {
	const all = summaries(ctx, artifact);
	return RECIPIENTS.flatMap((peer) =>
		["garden-a", "garden-b", "garden-b-after"]
			.filter((title) => scopesOf(all[peer], title).includes(SPACE))
			.map((title) => `${peer} still holds ${title} in the Space: ${JSON.stringify(scopesOf(all[peer], title))}`),
	);
}

function assertDestinationMembers(
	ctx: ScenarioContext,
	destination: string,
	ids: Record<Peer, PeerIdentity>,
) {
	const members = coordinator<Array<{ device_id: string; status: string }>>(
		ctx,
		["domain", "members", GROUP, destination],
		"16-destination-members",
	)
		.filter(({ status }) => status === "active")
		.map(({ device_id }) => device_id);
	assert(
		sorted(members) === sorted(RECIPIENTS.map((peer) => ids[peer].device_id)),
		`the new Project is shared with ${JSON.stringify(members)}`,
	);
}

/** Ben writes in garden after the move. Ana's and Dee's devices receive it; Cam's doesn't. */
async function assertNewMemoryStaysInProject(ctx: ScenarioContext, destination: string) {
	fixture(ctx, "peer-b", "write", "17-write-garden-after", {
		project: MOVED,
		title: "garden-b-after",
		remote: REMOTES[MOVED],
	});
	await waitFor(
		async () => {
			const all = summaries(ctx, "18-after-move");
			for (const peer of RECIPIENTS)
				assert(
					scopeOf(all[peer], "garden-b-after") === destination,
					`${peer} holds garden-b-after in ${scopeOf(all[peer], "garden-b-after") ?? "no row"}`,
				);
		},
		{ description: "garden-b-after reaches the recipients", timeoutMs: 240_000, intervalMs: 5_000 },
	);
	// Give Cam's device a few more sync passes to receive it if it wrongly could.
	await new Promise((resolve) => setTimeout(resolve, 20_000));
	const cam = fixture(ctx, FILTERED, "summary", "19-cam-after-move");
	assert(
		!cam.rows.some(({ title }) => title === "garden-b-after"),
		`Cam's device received garden-b-after: ${JSON.stringify(cam.rows)}`,
	);
}

function copyDatabases(ctx: ScenarioContext) {
	for (const peer of PEERS)
		ctx.compose.copyFromContainer(
			`${peer}:/data/mem.sqlite`,
			`${ctx.artifactsDir}/db/${peer}-space-migration.sqlite`,
			`21-copy-${peer}`,
		);
	ctx.compose.copyFromContainer(
		"coordinator:/data/coordinator.sqlite",
		`${ctx.artifactsDir}/db/coordinator-space-migration.sqlite`,
		"21-copy-coordinator",
	);
}

export async function runSpaceMigrationScenario(ctx: ScenarioContext): Promise<void> {
	ctx.recordNote(
		"scenario.txt",
		"Space migration: the admin device moves one Project of an older Space into its own Project with `codemem sync migration move`, on four devices over an HTTPS coordinator, leaving out a device its pairing filter keeps the Project from.",
	);
	ctx.compose.down("00-compose-down-pre", true);
	ctx.compose.up(["coordinator", ...PEERS], "01-compose-up");
	const ids = Object.fromEntries(
		PEERS.map((peer) => [peer, readPeerIdentity(ctx, peer, `02-identity-${peer}`)]),
	) as Record<Peer, PeerIdentity>;
	await serveCoordinatorOverHttps(ctx, PEERS, "03");
	enrollDevices(ctx, ids);
	for (const peer of PEERS) {
		writePeerSettings(ctx, peer, `06-config-${peer}`);
		await startSync(ctx, peer, `07-${peer}`);
	}
	await pairDevices(ctx, ids);
	await excludeMovedProjectFromCam(ctx, ids);
	await seedSpace(ctx);

	// Sync picks the Spaces it takes part in moving at startup, from the Spaces the
	// device has already seen, so each device restarts once it has synced the Space.
	for (const peer of PEERS) {
		assertStatus(ctx.compose.restart(peer, `13-restart-${peer}`).status, 0, `${peer} restart`);
		await startSync(ctx, peer, `13-${peer}`);
	}

	const plan = migration<PlanOutput>(ctx, ["plan", SPACE_LABEL], "14-plan");
	assertPlan(plan, ids);

	const move = migration<MoveOutput>(
		ctx,
		["move", SPACE_LABEL, "--project", MOVED],
		"15-move",
		MOVE_TIMEOUT_MS,
	);
	assertMoved(move, ids);
	const destination = await waitForRestamp(ctx);
	// A copy left in the Space is recorded and the run goes on, so one run reports
	// every later step too. The run still fails at the end.
	const failures = leftInSpace(ctx, "16-left-in-space");
	assertDestinationMembers(ctx, destination, ids);
	await assertNewMemoryStaysInProject(ctx, destination);
	failures.push(...leftInSpace(ctx, "19-left-in-space"));

	const again = migration<MoveOutput>(ctx, ["move", SPACE_LABEL, "--project", MOVED], "20-move-again");
	assert(
		again.results.length === 1 && again.results[0]?.outcome.kind === "already_moved",
		`the second move reported ${JSON.stringify(again.results)}`,
	);

	copyDatabases(ctx);
	if (failures.length > 0) throw new Error([...new Set(failures)].join("\n"));
	if (!ctx.keepStackOnFailure) ctx.compose.down("22-compose-down-post");
}
