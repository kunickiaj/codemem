import { describe, expect, it } from "vitest";
import {
	LOCAL_SYNC_CAPABILITY,
	LOCAL_SYNC_FEATURES,
	normalizeSyncFeatures,
	setLocalSyncFeature,
	supportsSyncFeature,
} from "./sync-capability.js";

describe("additive sync features", () => {
	it("keeps advertising what released 0.52.0 peers require", () => {
		expect(LOCAL_SYNC_CAPABILITY).toBe("scoped");
		expect(LOCAL_SYNC_FEATURES).toContain("reassign_scope");
	});

	it("reads only the features it knows", () => {
		expect(normalizeSyncFeatures(undefined)).toEqual([]);
		expect(normalizeSyncFeatures(["reassign_scope", "unknown"])).toEqual(["reassign_scope"]);
		expect(supportsSyncFeature("reassign_scope", "reassign_scope")).toBe(true);
	});
});

describe("peer_removal_check feature", () => {
	it("is advertised locally and stays advertised, in sorted order, when another feature is toggled", () => {
		expect(LOCAL_SYNC_FEATURES).toContain("peer_removal_check");
		expect(LOCAL_SYNC_FEATURES).toContain("project_boundary_migration_v1");
		expect(LOCAL_SYNC_FEATURES).toEqual([...LOCAL_SYNC_FEATURES].sort());

		setLocalSyncFeature("relay", true);
		try {
			expect(LOCAL_SYNC_FEATURES).toEqual([
				"author_statement_v1",
				"peer_removal_check",
				"project_boundary_migration_v1",
				"reassign_scope",
				"relay",
				"relay_aware",
			]);
		} finally {
			setLocalSyncFeature("relay", false);
		}
		expect(LOCAL_SYNC_FEATURES).toEqual([
			"author_statement_v1",
			"peer_removal_check",
			"project_boundary_migration_v1",
			"reassign_scope",
			"relay_aware",
		]);
	});

	it("is recognized from a peer, while a feature from a newer peer is dropped without affecting the rest", () => {
		const advertised = "relay_aware, feature_from_a_newer_build ,peer_removal_check,reassign_scope";

		expect(normalizeSyncFeatures(advertised)).toEqual([
			"peer_removal_check",
			"reassign_scope",
			"relay_aware",
		]);
		expect(supportsSyncFeature(advertised, "reassign_scope")).toBe(true);
		expect(supportsSyncFeature(advertised, "relay")).toBe(false);
	});

	it("is absent for an older peer, which changes nothing else that peer advertises", () => {
		const olderPeer = ["reassign_scope", "relay_aware"];

		expect(supportsSyncFeature(olderPeer, "peer_removal_check")).toBe(false);
		expect(normalizeSyncFeatures(olderPeer)).toEqual(olderPeer);
	});
});
