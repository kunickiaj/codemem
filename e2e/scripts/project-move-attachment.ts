import { MemoryStore } from "../../packages/core/src/store.js";
import {
	attachmentWireKey,
	type AttachmentKey,
} from "../../packages/core/src/coordinator-source-attachment-types.js";
import {
	installAuthoritativeLegacySourceHistory,
	pinLegacySourceTransport,
	readPreparedLegacyAssignment,
} from "../../packages/core/src/legacy-source-history-store.js";
import {
	getOrCreateOpaqueProjectAssignment,
	readPrivateProjectAssignment,
} from "../../packages/core/src/opaque-project-assignment.js";
import { fetchCoordinatorSourceHistory } from "../../packages/core/src/scope-membership-cache.js";
import { acknowledgeInstalledProjectAssignment } from "../../packages/core/src/source-attachment-ack.js";
import { TEST_SOURCE_ATTACHMENT_ADMIN_PATH } from "../../packages/core/src/source-attachment-admin-wire.js";
import { buildAuthHeaders } from "../../packages/core/src/sync-auth.js";
import { requestJson } from "../../packages/core/src/sync-http-client.js";
import { assert } from "../lib/assert.js";

const coordinator = "https://coordinator:7443";
const options = { keysDir: "/keys", dbPath: "/data/mem.sqlite" };
type Source = Pick<AttachmentKey, "sourceScopeId" | "groupId">;
type Intent = Source & { projectName: string; destinationScopeId: string; recipients: string[] };
type Attempt = AttachmentKey & { sourceGeneration: number };
type StoppedSender = {
	containerId: string;
	deviceId: string;
	startedAt: string;
	finishedAt: string;
};

async function history(store: MemoryStore, source: Source) {
	const fetched = await fetchCoordinatorSourceHistory(store.db, coordinator, source, options);
	if (!fetched) throw new Error("Signed fixture source history unavailable");
	return fetched;
}

async function admin(store: MemoryStore, key: AttachmentKey, body: Record<string, unknown>) {
	const url = `${coordinator}${TEST_SOURCE_ATTACHMENT_ADMIN_PATH}`;
	const bodyBytes = Buffer.from(
		JSON.stringify({ ...attachmentWireKey(key), recipient_device_ids: null, ...body }),
	);
	const signed = buildAuthHeaders({
		...options,
		url,
		method: "POST",
		deviceId: store.deviceId,
		bodyBytes,
	});
	const secret = process.env.CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET;
	assert(secret, "Fixture admin credential missing");
	const [status, response] = await requestJson("POST", url, {
		bodyBytes,
		redirect: "error",
		timeoutS: 5,
		headers: {
			...signed,
			"Content-Type": "application/json",
			"X-Codemem-Coordinator-Admin": secret,
		},
	});
	assert(
		status === 200 && response?.request_nonce === signed["X-Opencode-Nonce"],
		`Fixture admin ${body.action} refused (${status}): ${response?.error ?? "unbound"}`,
	);
	return response;
}

function sorted(values: string[]) {
	return JSON.stringify([...values].sort());
}

async function prepare(
	store: MemoryStore,
	intent: Intent,
	stopped: StoppedSender[],
): Promise<Attempt> {
	const current = await history(store, intent);
	// Install the explicit source selection while all senders are still stopped.
	pinLegacySourceTransport(store.db, coordinator, intent.groupId, new Set([intent.sourceScopeId]));
	installAuthoritativeLegacySourceHistory(store.db, current.history, current.request);
	const { key } = getOrCreateOpaqueProjectAssignment(store.db, intent);
	const preview = await admin(store, key, { action: "preview" });
	assert(
		preview.kind === "preview" && typeof preview.manifest === "string",
		"Fixture preview missing",
	);
	const manifest = JSON.parse(preview.manifest) as {
		audience?: { source?: { members?: [string][] }; destination?: { members?: [string][] } };
	};
	const actual = manifest.audience?.destination?.members?.map(([id]) => id);
	assert(
		actual && sorted(actual) === sorted(intent.recipients),
		"Fixture preview changed expected recipients",
	);
	const participants = manifest.audience?.source?.members?.map(([id]) => id);
	assert(
		participants && stoppedCohort(participants, stopped),
		"Fixture preview does not match the stopped cohort",
	);
	const result = await admin(store, key, {
		action: "prepare",
		approved_manifest: preview.manifest,
	});
	assert(
		result.kind === "prepared" && typeof result.sourceGeneration === "number",
		"Fixture prepare missing",
	);
	return { ...key, sourceGeneration: result.sourceGeneration };
}

function stoppedCohort(participants: string[], stopped: StoppedSender[]) {
	return (
		stopped.length === 4 &&
		new Set(stopped.map(({ containerId }) => containerId)).size === stopped.length &&
		sorted(participants) === sorted(stopped.map(({ deviceId }) => deviceId)) &&
		stopped.every(
			({ containerId, startedAt, finishedAt }) =>
				/^[a-f0-9]{64}$/u.test(containerId) &&
				Date.parse(startedAt) > 0 &&
				Date.parse(finishedAt) >= Date.parse(startedAt),
		)
	);
}

async function acknowledge(store: MemoryStore, attempt: Attempt, stopped: StoppedSender[]) {
	const installed = readPreparedLegacyAssignment(store.db, attempt);
	assert(
		installed && readPrivateProjectAssignment(store.db, attempt),
		"Candidate private assignment not installed",
	);
	assert(
		await acknowledgeInstalledProjectAssignment(store.db, attempt, {
			coordinatorUrl: coordinator,
			keysDir: options.keysDir,
			drainLegacySends: async ({ sourceGeneration }) => {
				const { history: fresh } = await history(store, attempt);
				const last = fresh.entries.at(-1);
				return (
					last?.state === "prepared" &&
					fresh.sourceGeneration === sourceGeneration &&
					attempt.sourceGeneration === sourceGeneration &&
					JSON.stringify(attachmentWireKey(last.key)) ===
						JSON.stringify(attachmentWireKey(attempt)) &&
					stoppedCohort(last.participantDeviceIds, stopped)
				);
			},
		}),
		"Fixture ACK refused",
	);
	return { kind: "acknowledged", deviceId: store.deviceId };
}

async function commit(store: MemoryStore, attempt: Attempt) {
	const response = await admin(store, attempt, {
		action: "commit",
		source_generation: attempt.sourceGeneration,
	});
	const { history: fresh } = await history(store, attempt);
	const last = fresh.entries.at(-1);
	assert(
		response.kind === "committed" &&
			last?.state === "committed" &&
			last.sourceGeneration === attempt.sourceGeneration &&
			JSON.stringify(attachmentWireKey(last.key)) === JSON.stringify(attachmentWireKey(attempt)),
		"Signed fixture history did not confirm commit",
	);
	return { kind: response.kind, sourceGeneration: last.sourceGeneration };
}

async function serveFixtureCoordinator() {
	const cli = createRequire(join(process.cwd(), "packages/cli/package.json"));
	const app = createBetterSqliteCoordinatorApp({
		dbPath: "/data/coordinator.sqlite",
		sourceAttachmentAck: true,
		testSourceAttachmentRecovery: true,
	});
	const { serve } = (await import(cli.resolve("@hono/node-server"))) as {
		serve(options: { hostname: string; port: number; fetch: typeof app.fetch }): unknown;
	};
	serve({ hostname: "0.0.0.0", port: 7347, fetch: app.fetch });
}

async function main() {
	assert(
		process.env.CODEMEM_TEST_NAMED_ATTACHMENT === "1",
		"This command belongs to the local fixture",
	);
	const [action, value, evidence] = process.argv.slice(2);
	if (action === "coordinator") return serveFixtureCoordinator();
	assert(value, "Fixture attachment input missing");
	const store = new MemoryStore(options.dbPath, { keysDir: options.keysDir });
	try {
		if (action === "prepare" && evidence)
			return await prepare(store, JSON.parse(value), JSON.parse(evidence));
		if (action === "ack" && evidence)
			return await acknowledge(store, JSON.parse(value), JSON.parse(evidence));
		if (action === "commit") return await commit(store, JSON.parse(value));
		throw new Error("Unknown fixture attachment action");
	} finally {
		store.close();
	}
}

const result = await main();
if (result) process.stdout.write(`${JSON.stringify(result)}\n`);
import { createRequire } from "node:module";
import { join } from "node:path";
import { createBetterSqliteCoordinatorApp } from "../../packages/core/src/better-sqlite-coordinator-runtime.js";
