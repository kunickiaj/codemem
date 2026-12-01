import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	captureLegacySourceAdmission,
	captureLegacySourceGeneration,
	legacySourceSendRefusal,
	requireLegacySourceGeneration,
} from "./legacy-source-cutoff.js";
import type { LegacySourceHistoryEntry } from "./legacy-source-history.js";
import {
	holdLegacySourcesWithoutFreshHistory,
	installAuthoritativeLegacySourceHistory,
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
	stageLegacySourceWithoutHistory,
} from "./legacy-source-history-store.js";
import {
	allocateLocalMemorySource,
	ensureMemorySourceIdentitySchema,
	verifyAuthenticatedMemorySource,
} from "./memory-source-identity.js";

const groupId = "group";
const sourceScopeId = "legacy-source";
const localDeviceId = "local-device";
const remote = "remote-participant";
const other = "other-author";
const scope = { sourceScopeId, mode: "scope" } as const;
let directory: string;
let db: Database.Database;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "legacy-source-cutoff-"));
	db = new Database(join(directory, "device.sqlite"));
	db.pragma("journal_mode = WAL");
});

afterEach(() => {
	db.close();
	rmSync(directory, { recursive: true, force: true });
});

function entry(
	sourceGeneration: number,
	state: LegacySourceHistoryEntry["state"],
	participantDeviceIds = [remote],
	source = sourceScopeId,
): LegacySourceHistoryEntry {
	return {
		key: {
			groupId,
			sourceScopeId: source,
			attemptId: `${source}-attempt-${sourceGeneration}`,
			assignmentId: `${source}-assignment-${sourceGeneration}`,
			destinationScopeId: `${source}-destination-${sourceGeneration}`,
		},
		state,
		sourceGeneration,
		initiatorDeviceId: "admin",
		initiatorKeyId: "a".repeat(64),
		participantDeviceIds,
	};
}

function install(entries: LegacySourceHistoryEntry[], source = sourceScopeId) {
	const request = { groupId, sourceScopeId: source, nonce: "current-request" };
	installAuthoritativeLegacySourceHistory(
		db,
		{
			version: 2,
			complete: true,
			groupId,
			sourceScopeId: source,
			sourceGeneration: entries.length,
			entries,
			request_nonce: request.nonce,
		},
		request,
	);
}

function prepareCopies() {
	db.exec(`CREATE TABLE memory_items (
		id INTEGER PRIMARY KEY, scope_id TEXT, import_key TEXT, origin_device_id TEXT, project TEXT, rev INTEGER
	);
	CREATE TABLE sync_device (device_id TEXT NOT NULL);`);
	db.prepare("INSERT INTO sync_device VALUES (?)").run(localDeviceId);
	ensureMemorySourceIdentitySchema(db);
}

function entityId(author: string, id: number) {
	return `memory-source-v1:${Buffer.from(author).toString("base64url")}:00000000-0000-4000-8000-${String(id).padStart(12, "0")}`;
}

function addCopy(
	memoryId: number,
	author: string,
	{
		proof = "peer",
		stamp = author,
		source = sourceScopeId,
	}: {
		proof?: "local" | "peer" | "none" | "legacy";
		stamp?: string | null;
		source?: string;
	} = {},
) {
	return db.transaction(() => {
		let importKey = entityId(author, memoryId);
		if (proof === "legacy") importKey = `old-uuid-${memoryId}`;
		if (proof === "local") importKey = allocateLocalMemorySource(db).entityId;
		if (proof === "peer")
			verifyAuthenticatedMemorySource(db, { entityId: importKey, verifiedPeerDeviceId: author });
		db.prepare("INSERT INTO memory_items VALUES (?, ?, ?, ?, 'fixture', 1)").run(
			memoryId,
			source,
			importKey,
			stamp,
		);
		return { sourceScopeId: source, copy: { memoryId, importKey }, localDeviceId };
	})();
}

it("distinguishes an untracked source, a missing history, and an authenticated empty baseline", () => {
	expect(captureLegacySourceGeneration(db, sourceScopeId)).toBeNull();
	expect(captureLegacySourceAdmission(db, sourceScopeId)).toBeUndefined();
	expect(legacySourceSendRefusal(db, scope)).toBe("source_state_unavailable");
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	stageLegacySourceWithoutHistory(db, sourceScopeId);
	expect(() => captureLegacySourceGeneration(db, sourceScopeId)).toThrow("transfer_paused");
	expect(legacySourceSendRefusal(db, scope)).toBe("source_state_unavailable");
	install([]);
	expect(captureLegacySourceGeneration(db, sourceScopeId)).toBe(0);
	expect(captureLegacySourceAdmission(db, sourceScopeId)).toEqual({ sourceScopeId, generation: 0 });
	expect(legacySourceSendRefusal(db, scope)).toBeNull();
	expect(() => requireLegacySourceGeneration(db, sourceScopeId, null)).toThrow("transfer_paused");
});

it("blocks current and stale generation admissions during a prepared pause", () => {
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	const first = entry(1, "committed");
	const pending = entry(2, "prepared", [other]);
	install([first]);
	expect(captureLegacySourceGeneration(db, sourceScopeId)).toBe(1);
	install([first, pending]);
	const filename = db.name;
	db.close();
	db = new Database(filename, { fileMustExist: true });
	expect(legacySourceSendRefusal(db, scope)).toBe("source_paused");
	for (const generation of [1, 2])
		expect(() => requireLegacySourceGeneration(db, sourceScopeId, generation)).toThrow(
			"transfer_paused",
		);

	install([first, { ...pending, state: "cancelled" }]);
	expect(captureLegacySourceGeneration(db, sourceScopeId)).toBe(2);
	expect(() => requireLegacySourceGeneration(db, sourceScopeId, 1)).toThrow("transfer_paused");
	expect(() => requireLegacySourceGeneration(db, sourceScopeId, 2)).not.toThrow();
});

it("does not admit a source that lost fresh history even when the generation matches", () => {
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	const committed = entry(1, "committed");
	install([committed]);
	holdLegacySourcesWithoutFreshHistory(db, [sourceScopeId]);
	expect(() => requireLegacySourceGeneration(db, sourceScopeId, 1)).toThrow("transfer_paused");
	expect(legacySourceSendRefusal(db, scope)).toBe("source_state_unavailable");
	install([committed]);
	expect(captureLegacySourceGeneration(db, sourceScopeId)).toBe(1);
});

it("uses all committed cohorts across restart and disregards a cancelled cohort", () => {
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	prepareCopies();
	const localCopy = addCopy(1, localDeviceId, { proof: "local", stamp: "local" });
	const replica = addCopy(2, remote);
	const allowed = addCopy(3, other, { stamp: null });
	const first = entry(1, "committed", [remote]);
	const second = entry(2, "committed", [localDeviceId]);

	install([first]);
	expect(legacySourceSendRefusal(db, replica)).toBe("participant_origin");
	expect(legacySourceSendRefusal(db, localCopy)).toBeNull();

	install([first, second, entry(3, "cancelled", [other])]);
	db.exec("UPDATE memory_items SET project = 'renamed', rev = rev + 1");
	const filename = db.name;
	db.close();
	db = new Database(filename, { readonly: true, fileMustExist: true });
	expect(legacySourceSendRefusal(db, replica)).toBe("participant_origin");
	expect(legacySourceSendRefusal(db, localCopy)).toBe("participant_author_unclassified");
	expect(legacySourceSendRefusal(db, allowed)).toBeNull();
	expect(legacySourceSendRefusal(db, scope)).toBeNull();
});

it("does not infer origin from names, stamps or an unverified namespace after a commit", () => {
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	prepareCopies();
	install([entry(1, "committed")]);
	const stampOnly = addCopy(1, other, { proof: "legacy" });
	const namespaceOnly = addCopy(2, other, { proof: "none" });
	const conflictingStamp = addCopy(3, other, { stamp: remote });
	const missingCopy = { sourceScopeId };
	expect(legacySourceSendRefusal(db, stampOnly)).toBe("origin_unverified");
	expect(legacySourceSendRefusal(db, namespaceOnly)).toBe("origin_unverified");
	expect(legacySourceSendRefusal(db, conflictingStamp)).toBe("origin_conflict");
	expect(legacySourceSendRefusal(db, missingCopy)).toBe("origin_unverified");
});

it("keeps ordinary copies after no commit, but refuses stale row IDs, keys and scopes", () => {
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	prepareCopies();
	install([entry(1, "cancelled")]);
	const copy = addCopy(1, other, { proof: "legacy" });
	expect(legacySourceSendRefusal(db, copy)).toBeNull();
	expect(legacySourceSendRefusal(db, { ...copy, copy: { ...copy.copy, memoryId: 0 } })).toBe(
		"copy_not_current",
	);
	expect(
		legacySourceSendRefusal(db, { ...copy, copy: { ...copy.copy, importKey: "wrong-key" } }),
	).toBe("copy_not_current");
	db.exec("UPDATE memory_items SET scope_id = 'moved-destination'");
	expect(legacySourceSendRefusal(db, copy)).toBe("copy_not_current");
});

it("never applies a committed cohort from a different source", () => {
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	prepareCopies();
	const otherSource = "other-legacy-source";
	install([entry(1, "committed", [remote])]);
	install([entry(1, "committed", [other], otherSource)], otherSource);
	const original = addCopy(1, remote);
	const elsewhere = addCopy(2, remote, { source: otherSource });
	expect(legacySourceSendRefusal(db, original)).toBe("participant_origin");
	expect(legacySourceSendRefusal(db, elsewhere)).toBeNull();
});

it("leaves an existing WAL read snapshot pinned while new readers see the pause", () => {
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	prepareCopies();
	const baseline = entry(1, "cancelled");
	install([baseline]);
	const copy = addCopy(1, other);
	const reader = new Database(db.name, { readonly: true, fileMustExist: true });
	try {
		reader.transaction(() => {
			expect(captureLegacySourceGeneration(reader, sourceScopeId)).toBe(1);
			expect(legacySourceSendRefusal(reader, copy)).toBeNull();
			install([baseline, entry(2, "prepared")]);
			expect(legacySourceSendRefusal(db, copy)).toBe("source_paused");
			requireLegacySourceGeneration(reader, sourceScopeId, 1);
			expect(legacySourceSendRefusal(reader, copy)).toBeNull();
		})();
		expect(legacySourceSendRefusal(reader, copy)).toBe("source_paused");
		expect(() => requireLegacySourceGeneration(reader, sourceScopeId, 1)).toThrow(
			"transfer_paused",
		);
	} finally {
		reader.close();
	}
});
