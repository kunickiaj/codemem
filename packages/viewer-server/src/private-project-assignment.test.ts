import { connect } from "@codemem/core";
import { afterEach, expect, it, vi } from "vitest";
import type { AttachmentKey } from "../../core/src/coordinator-source-attachment-types.js";
import { LEGACY_SOURCE_GENERATION_PARAM } from "../../core/src/legacy-source-generation-wire.js";
import type { LegacySourceHistoryEntry } from "../../core/src/legacy-source-history.js";
import {
	holdLegacySourcesWithoutFreshHistory,
	installAuthoritativeLegacySourceHistory,
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
} from "../../core/src/legacy-source-history-store.js";
import {
	getOrCreateOpaqueProjectAssignment,
	persistPrivateProjectAssignment,
	readPrivateProjectAssignment,
} from "../../core/src/opaque-project-assignment.js";
import {
	PRIVATE_PROJECT_ASSIGNMENT_PATH,
	privateAssignmentFields,
} from "../../core/src/private-project-assignment-wire.js";
import { canonicalKeyId } from "../../core/src/retired-device-aliases.js";
import { pullPreparedProjectAssignment } from "../../core/src/sync-channel-pass.js";
import { createSyncApp } from "./sync-app.js";
import { createSyncChannelDispatcher } from "./sync-channel-dispatch.js";
import { bytes, ORIGIN, SCOPE, signedRequest } from "./sync-channel-dispatch-test-fixtures.js";
import { passFixture } from "./sync-channel-pass-test-fixtures.js";

const GROUP = "fixture-group";
const PRIVATE_NAME = "Café-private-fixture";
const generationField = LEGACY_SOURCE_GENERATION_PARAM;
const cleanups: Array<() => Promise<void>> = [];
type Fixture = Awaited<ReturnType<typeof passFixture>>;

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
});

function installHistory(db: Fixture["client"]["db"], entries: LegacySourceHistoryEntry[] = []) {
	const request = { groupId: GROUP, sourceScopeId: SCOPE, nonce: "assignment-fixture" };
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	installAuthoritativeLegacySourceHistory(
		db,
		{
			...request,
			request_nonce: request.nonce,
			version: 2,
			complete: true,
			sourceGeneration: entries.length,
			entries,
		},
		request,
	);
}

async function fixture({
	excluded = false,
	projectName = PRIVATE_NAME as string | null,
	stalePin = false,
	mode = "noise-direct" as "noise-direct" | "relay",
} = {}) {
	const f = await passFixture({ mode, privateProjectAssignment: true });
	cleanups.push(f.cleanup);
	const { remote, client } = f;
	const initiatorDeviceId = remote.localDeviceId;
	const initiatorKeyId = canonicalKeyId(remote.localPublicKey);
	if (!initiatorKeyId) throw new Error("invalid fixture initiator key");
	installHistory(remote.store.db);
	const { key } = getOrCreateOpaqueProjectAssignment(remote.store.db, {
		groupId: GROUP,
		sourceScopeId: SCOPE,
		projectName,
	});
	const prepared: LegacySourceHistoryEntry = {
		key,
		sourceGeneration: 1,
		state: "prepared",
		initiatorDeviceId,
		initiatorKeyId,
		createsDestination: true,
		participantDeviceIds: excluded ? [initiatorDeviceId] : [initiatorDeviceId, remote.peerDeviceId],
	};
	installHistory(remote.store.db, [prepared]);
	installHistory(client.db, [
		{ ...prepared, initiatorKeyId: stalePin ? "a".repeat(64) : initiatorKeyId },
	]);
	expect(
		persistPrivateProjectAssignment(remote.store.db, key, {
			initiatorDeviceId,
			initiatorKeyId,
			localDeviceId: initiatorDeviceId,
			sourceGeneration: 1,
			projectName,
		}),
	).toBe(true);
	return { ...f, key, prepared };
}

function target(key: AttachmentKey) {
	const fields = privateAssignmentFields(key, 1);
	const query = new URLSearchParams(
		Object.entries(fields).map(([field, value]): [string, string] => [field, String(value)]),
	);
	return `${PRIVATE_PROJECT_ASSIGNMENT_PATH}?${query}`;
}

it.each([
	[PRIVATE_NAME, "noise-direct"],
	[null, "noise-direct"],
	[PRIVATE_NAME, "relay"],
] as const)(
	"persists a private assignment through real Noise only (%s over %s)",
	async (projectName, mode) => {
		const f = await fixture({ projectName, mode });
		const replies: Headers[] = [];
		f.control.afterDispatch = (request, response) => {
			replies.push(new Headers(response.headers));
			expect(request.method).toBe("GET");
			expect(request.target).toBe(target(f.key));
			expect(request.url).not.toContain(PRIVATE_NAME);
			expect(request.bodyBytes).toHaveLength(0);
			return response;
		};
		expect(await pullPreparedProjectAssignment(f.options, f.key)).toBe(true);
		expect(f.requests).toHaveLength(1);
		expect(replies[0]?.get("cache-control")).toBe("no-store");
		const dbPath = f.options.dbPath;
		if (!dbPath) throw new Error("expected disposable fixture path");
		const reopened = connect(dbPath);
		try {
			expect(readPrivateProjectAssignment(reopened, f.key)).toEqual({
				projectName,
				unnamedBeforeBinding: projectName === null ? 0 : null,
			});
		} finally {
			reopened.close();
		}
	},
);

it.each(
	(["excluded requester", "wrong attempt", "wrong generation", "duplicate field"] as const).flatMap(
		(kind) => (["noise-direct", "relay"] as const).map((mode) => [kind, mode] as const),
	),
)("does not disclose a name in a signed request with %s over %s", async (kind, mode) => {
	const f = await fixture({ excluded: kind === "excluded requester" });
	const dispatch = createSyncChannelDispatcher({
		storeFactory: f.remote.storeFactory,
		mode,
		privateProjectAssignment: true,
	});
	const key = kind === "wrong attempt" ? { ...f.key, attemptId: "different-attempt" } : f.key;
	let path = target(key);
	if (kind === "wrong generation")
		path = path.replace(`${generationField}=1`, `${generationField}=2`);
	if (kind === "duplicate field") path += `&attempt_id=${key.attemptId}`;
	const request = signedRequest(f.remote, { target: path });
	const reply = await dispatch({ ...request, peerDeviceId: f.remote.peerDeviceId });
	const status = kind === "duplicate field" ? 400 : 403;
	expect(reply.status).toBe(status);
	expect(new TextDecoder().decode(reply.bodyBytes)).not.toContain(PRIVATE_NAME);
	expect(new Headers(reply.headers).get("cache-control")).toBe("no-store");
});

it.each(["attempt_id", "assignment_id", "scope_id", generationField] as const)(
	"does not persist a response whose %s differs from the signed request",
	async (field) => {
		const f = await fixture();
		f.control.afterDispatch = (_request, response) => {
			expect(response.status).toBe(200);
			const body = JSON.parse(new TextDecoder().decode(response.bodyBytes)) as Record<
				string,
				unknown
			>;
			return { ...response, bodyBytes: bytes({ ...body, [field]: "different" }) };
		};
		expect(await pullPreparedProjectAssignment(f.options, f.key)).toBe(false);
		expect(readPrivateProjectAssignment(f.client.db, f.key)).toBeNull();
	},
);

it("rechecks the installed prepared history after the response and before persistence", async () => {
	const f = await fixture();
	f.control.afterDispatch = (_request, response) => {
		holdLegacySourcesWithoutFreshHistory(f.client.db, [SCOPE]);
		return response;
	};
	expect(await pullPreparedProjectAssignment(f.options, f.key)).toBe(false);
	expect(readPrivateProjectAssignment(f.client.db, f.key)).toBeNull();
});

it.each(["enrolled pin", "Noise pin"] as const)(
	"does not fetch a name with the wrong %s",
	async (kind) => {
		const f = await fixture({ stalePin: kind === "enrolled pin" });
		f.control.wrongPin = kind === "Noise pin";
		expect(await pullPreparedProjectAssignment(f.options, f.key)).toBe(false);
		expect(readPrivateProjectAssignment(f.client.db, f.key)).toBeNull();
		expect(f.requests).toEqual([]);
		if (kind === "enrolled pin") expect(f.factory.open).not.toHaveBeenCalled();
	},
);

it("keeps the GET unavailable on disabled direct Noise, disabled relay and the plaintext app", async () => {
	const f = await fixture();
	const request = signedRequest(f.remote, { target: target(f.key) });
	for (const config of [{ mode: "noise-direct" as const }, { mode: "relay" as const }]) {
		const dispatch = createSyncChannelDispatcher({
			storeFactory: f.remote.storeFactory,
			...config,
		});
		expect((await dispatch({ ...request, peerDeviceId: f.remote.peerDeviceId })).status).toBe(404);
	}
	const app = createSyncApp({
		storeFactory: f.remote.storeFactory,
		privateProjectAssignment: true,
	});
	expect(
		(await app.request(`${ORIGIN}${request.target}`, { headers: request.headers })).status,
	).toBe(404);
});

it("keeps the private assignment unavailable outside the listener's selected sources", async () => {
	const f = await fixture();
	const dispatch = createSyncChannelDispatcher({
		storeFactory: f.remote.storeFactory,
		mode: "noise-direct",
		privateProjectAssignment: true,
		legacySourceChannelOpsScopeIds: new Set(["another-source"]),
	});
	const request = signedRequest(f.remote, { target: target(f.key) });
	expect((await dispatch({ ...request, peerDeviceId: f.remote.peerDeviceId })).status).toBe(403);
});
