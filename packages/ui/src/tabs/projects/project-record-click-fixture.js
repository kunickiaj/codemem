import { vi } from "vitest";
import { BetterSqliteCoordinatorStore } from "../../../../core/src/better-sqlite-coordinator-store.js";
import { createCoordinatorApp } from "../../../../core/src/coordinator-api.js";
import { PROJECT_SPACE_RECORDS_FEATURE } from "../../../../core/src/coordinator-project-space-store.js";
import { readCoordinatorSyncConfig } from "../../../../core/src/coordinator-sync-config.js";
import { MemoryStore } from "../../../../core/src/store.js";
import { projectRecordRoutes } from "../../../../viewer-server/src/routes/project-records.js";

const origin = "https://coordinator.example.test";
const secret = "synthetic-project-records";
const groupId = "team";
const scopeId = "space-team";

/** Serves the Viewer routes and the coordinator's API through `fetch`. Returns the Viewer's store. */
function serveViewer(coordinator) {
	const store = new MemoryStore(":memory:");
	store.db.prepare("INSERT INTO sync_device VALUES ('admin', 'k', 'fp', 'then')").run();
	const remote = createCoordinatorApp({
		storeFactory: () => coordinator,
		requestVerifier: async () => false,
		runtime: { adminSecret: () => secret, now: () => new Date().toISOString() },
	});
	const viewer = projectRecordRoutes(
		() => store,
		() => ({
			...readCoordinatorSyncConfig({}),
			syncCoordinatorUrl: origin,
			syncCoordinatorGroups: [groupId],
			syncCoordinatorAdminSecret: secret,
		}),
	);
	vi.stubGlobal("fetch", (url, init) => (url.startsWith("/") ? viewer : remote).request(url, init));
	return store;
}

/**
 * The real Viewer routes and coordinator in this process, behind the stubbed `fetch`. Garden team
 * holds this admin device and studio, and garden has no record until `record` writes one.
 */
export async function createProjectRecordClickFixture() {
	const coordinator = new BetterSqliteCoordinatorStore(":memory:");
	const closeCoordinator = coordinator.close.bind(coordinator);
	vi.spyOn(coordinator, "close").mockResolvedValue(undefined);
	const reportPresence = (deviceId) =>
		coordinator.upsertPresence({
			groupId,
			deviceId,
			addresses: [],
			ttlS: 300,
			capabilities: { sync_features: [PROJECT_SPACE_RECORDS_FEATURE] },
		});
	await coordinator.createGroup(groupId);
	await coordinator.createScope({ scopeId, label: "Garden team", groupId, membershipEpoch: 1 });
	for (const deviceId of ["admin", "studio"]) {
		await coordinator.enrollDevice(groupId, {
			deviceId,
			fingerprint: deviceId,
			publicKey: deviceId,
		});
		await reportPresence(deviceId);
		const effectId = `grant:${deviceId}`;
		await coordinator.grantScopeMembership({ scopeId, deviceId, effectId, membershipEpoch: 1 });
	}
	const store = serveViewer(coordinator);
	return {
		records: () => coordinator.listProjectSpaces(groupId),
		record: (approvedRemotes) =>
			coordinator.setProjectSpace({
				groupId,
				projectName: "garden",
				scopeId,
				approvedRemotes,
				effectId: "seed",
			}),
		/** An older coordinator removed studio's enrollment, and left its membership and presence. */
		async removeStudioEnrollment() {
			await coordinator.removeDevice(groupId, "studio");
			coordinator.db.prepare("UPDATE coordinator_scope_memberships SET status = 'active'").run();
			await reportPresence("studio");
		},
		async close() {
			vi.unstubAllGlobals();
			store.close();
			await closeCoordinator();
		},
	};
}
