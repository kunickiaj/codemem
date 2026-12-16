import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it, onTestFinished } from "vitest";
import { ensureAdditiveSchemaCompatibility } from "./db.js";
import {
	advanceLearningCheckpoint,
	type LearningApplicability,
	type LearningClaimRevisionInput,
	readLearningApplicability,
	readLearningCheckpoint,
	readLearningClaimEvidence,
	readLearningClaimRelationships,
	readLearningClaimRevisions,
	recordLearningApplicability,
	recordLearningClaimEvidence,
	recordLearningClaimRelationship,
	recordLearningClaimRevision,
} from "./learning-claim-store.js";
import { extractLearningSignals, type LearningSpan } from "./learning-signals.js";
import { bootstrapSchema } from "./schema-bootstrap.js";
import { applySchemaMigrations, assertStoreUsableByThisCodemem } from "./schema-migrations.js";
import { loadReplicationOpsSince } from "./sync-replication.js";
import { TEST_SCHEMA_BASE_DDL } from "./test-schema.generated.js";

const START = "2026-01-01T00:00:00.000Z";
const CHANGE = "2026-03-01T00:00:00.000Z";
const SPAN: LearningSpan = {
	memoryImportKey: "source-fixture",
	memoryRev: 2,
	field: "body_text",
	start: 0,
	end: 19,
};
const SOURCE_TEXT = "Run the fixture job";
const CLAIM: LearningClaimRevisionInput = {
	claimKey: "fixture-job-default",
	claimRev: 1,
	source: {
		span: SPAN,
		eventId: null,
		rootInteractionId: null,
		origin: "unknown",
		sessionKey: null,
	},
};
const CONDITIONS: LearningApplicability = {
	version: 1,
	taskKey: "check",
	projectKey: "fixture-project",
	branch: "maintenance",
	tool: "fixture-runner",
	toolVersion: "<2",
	environment: "local",
	validFrom: START,
	validUntil: CHANGE,
};
const CHECKPOINT = { processorKey: "fixture-extractor", scopeKey: "fixture-project" };

function openFixture() {
	const db = new Database(":memory:");
	onTestFinished(() => db.close());
	return db;
}

function migratedFixture() {
	const db = openFixture();
	bootstrapSchema(db);
	return db;
}

function seedMemory(db: Database.Database) {
	db.prepare("INSERT INTO sessions (id, started_at) VALUES (1, ?)").run(START);
	db.prepare(
		`INSERT INTO memory_items (id, session_id, kind, title, body_text, import_key, rev, created_at, updated_at)
		 VALUES (1, 1, 'decision', 'Fixture job', ?, ?, ?, ?, ?)`,
	).run(SOURCE_TEXT, SPAN.memoryImportKey, SPAN.memoryRev, START, START);
}

function recordFixture(db: Database.Database) {
	const oldRevision = recordLearningClaimRevision(db, CLAIM);
	const signal = extractLearningSignals(
		[
			{
				observation: {
					import_key: SPAN.memoryImportKey,
					rev: SPAN.memoryRev,
					active: 1,
					deleted_at: null,
					title: "",
					narrative: "",
					body_text: SOURCE_TEXT,
				},
				span: SPAN,
				text: SOURCE_TEXT,
				eventId: "event-correction",
			},
		],
		[
			{
				actor: "user",
				kind: "correction",
				eventId: "event-correction",
				rootInteractionId: "root-correction",
				span: SPAN,
				excerpt: SOURCE_TEXT,
			},
		],
	).signals[0];
	if (!signal) throw new Error("Fixture did not produce a signal");
	const correction = { ...signal, sessionKey: "session-correction" };
	const revision = recordLearningClaimRevision(db, { ...CLAIM, claimRev: 2, source: correction });
	const evidence = recordLearningClaimEvidence(db, revision, {
		source: correction,
		stance: "supports",
	});
	recordLearningClaimEvidence(db, revision, { source: CLAIM.source, stance: "opposes" });
	recordLearningApplicability(db, revision, CONDITIONS);
	recordLearningApplicability(db, revision, {
		...CONDITIONS,
		version: 2,
		branch: "main",
		toolVersion: ">=2",
		validFrom: CHANGE,
		validUntil: null,
	});
	recordLearningClaimRelationship(db, {
		fromRevisionId: revision,
		toRevisionId: oldRevision,
		evidenceId: evidence,
		kind: "supersedes",
		reasonCode: "runner_default_changed",
	});
	return revision;
}

function readFixture(db: Database.Database, revision: string) {
	return {
		revisions: readLearningClaimRevisions(db, CLAIM.claimKey),
		conditions: readLearningApplicability(db, revision),
		evidence: readLearningClaimEvidence(db, revision),
		relationships: readLearningClaimRelationships(db, revision),
		checkpoint: readLearningCheckpoint(db, CHECKPOINT),
	};
}

it("returns matching records from fresh and upgraded fixtures without touching memory or replication", () => {
	const legacy = openFixture();
	legacy.exec(TEST_SCHEMA_BASE_DDL);
	seedMemory(legacy);
	const originalMemory = legacy.prepare("SELECT * FROM memory_items").all();
	const originalOps = loadReplicationOpsSince(legacy, null);
	ensureAdditiveSchemaCompatibility(legacy);

	const fresh = openFixture();
	bootstrapSchema(fresh);
	seedMemory(fresh);
	const revision = recordFixture(legacy);
	expect(recordFixture(fresh)).toBe(revision);
	for (const db of [legacy, fresh]) {
		expect(
			advanceLearningCheckpoint(db, CHECKPOINT, { expectedGeneration: 0, cursorKey: "cursor-1" }),
		).toBe("advanced");
		expect(db.prepare("SELECT * FROM memory_items").all()).toEqual(originalMemory);
		expect(loadReplicationOpsSince(db, null)).toEqual(originalOps);
	}
	const snapshot = readFixture(legacy, revision);
	expect(snapshot).toEqual(readFixture(fresh, revision));
	expect(snapshot.revisions.map(({ source }) => source.origin)).toEqual(["unknown", "correction"]);
	expect(snapshot.revisions[1]?.source).toMatchObject({
		sessionKey: "session-correction",
		rootInteractionId: "root-correction",
		eventId: "event-correction",
	});
	expect(snapshot.conditions.map(({ version, toolVersion }) => [version, toolVersion])).toEqual([
		[1, "<2"],
		[2, ">=2"],
	]);
	expect(snapshot.evidence.map(({ stance }) => stance).sort()).toEqual(["opposes", "supports"]);
	expect(snapshot.relationships).toEqual([expect.objectContaining({ kind: "supersedes" })]);
	expect(JSON.stringify(snapshot)).not.toContain(SOURCE_TEXT);
});

it("purges a replacement decision only when its supersession is removed", () => {
	const db = migratedFixture();
	seedMemory(db);
	const revision = recordFixture(db);
	db.exec(`
		INSERT INTO project_learning_replacements
			(from_revision_id, to_revision_id, evidence_id, generation, active, proof)
		SELECT from_revision_id, to_revision_id, evidence_id, 1, 1, 'fixture'
		FROM learning_claim_relationships WHERE kind = 'supersedes';
		INSERT INTO learning_claim_relationships
			(from_revision_id, to_revision_id, evidence_id, kind, reason_code)
		SELECT from_revision_id, to_revision_id, evidence_id, 'qualifies', 'fixture'
		FROM learning_claim_relationships WHERE kind = 'supersedes';
		DELETE FROM learning_claim_relationships WHERE kind = 'qualifies';
	`);
	const count = db.prepare("SELECT count(*) FROM project_learning_replacements").pluck();
	expect(count.get()).toBe(1);
	db.exec("BEGIN; DELETE FROM learning_claim_relationships WHERE kind = 'supersedes'");
	expect(count.get()).toBe(0);
	db.exec("ROLLBACK");
	expect(count.get()).toBe(1);
	expect(readLearningClaimRelationships(db, revision)).toHaveLength(1);
	db.prepare("DELETE FROM learning_claim_evidence WHERE revision_id = ?").run(revision);
	expect(readLearningClaimRelationships(db, revision)).toEqual([]);
	expect(count.get()).toBe(0);
});

it("retains local records across reopen and rejects the pre-erasure runtime", () => {
	const directory = mkdtempSync(join(tmpdir(), "codemem-learning-claim-test-"));
	const path = join(directory, "fixture.sqlite");
	const writer = new Database(path);
	onTestFinished(() => {
		if (writer.open) writer.close();
		rmSync(directory, { force: true, recursive: true });
	});
	bootstrapSchema(writer);
	seedMemory(writer);
	const revision = recordFixture(writer);
	advanceLearningCheckpoint(writer, CHECKPOINT, { expectedGeneration: 0, cursorKey: "cursor-1" });
	const baseline = writer.prepare("SELECT * FROM memory_items").all();
	writer.close();

	// An old converter must not proceed and leave replay markers under old names.
	const reader = new Database(path, { readonly: true });
	try {
		expect(() => assertStoreUsableByThisCodemem(reader, [])).toThrow("schema step 2");
		expect(() => applySchemaMigrations(reader, [])).toThrow("schema step 2");
		expect(reader.prepare("SELECT * FROM memory_items").all()).toEqual(baseline);
		expect(readLearningClaimRelationships(reader, revision)).toHaveLength(1);
		expect(readLearningCheckpoint(reader, CHECKPOINT)).toEqual({
			generation: 1,
			cursorKey: "cursor-1",
		});
	} finally {
		reader.close();
	}
});

it("makes exact retries a no-op, including unknown evidence and versioned conditions", () => {
	const db = migratedFixture();
	const revision = recordFixture(db);
	const before = readFixture(db, revision);
	expect(recordFixture(db)).toBe(revision);
	expect(readFixture(db, revision)).toEqual(before);
	expect(applySchemaMigrations(db)).toEqual([]);
});

it("includes the source memory, its revision, field and both offsets in the revision key", () => {
	const db = migratedFixture();
	const spans: LearningSpan[] = [
		SPAN,
		{ ...SPAN, memoryImportKey: "other-source" },
		{ ...SPAN, memoryRev: SPAN.memoryRev + 1 },
		{ ...SPAN, field: "title" },
		{ ...SPAN, start: SPAN.start + 1 },
		{ ...SPAN, end: SPAN.end + 1 },
	];
	const ids = spans.map((span) =>
		recordLearningClaimRevision(db, { ...CLAIM, source: { ...CLAIM.source, span } }),
	);
	expect(new Set(ids).size).toBe(spans.length);
	expect(readLearningClaimRevisions(db, CLAIM.claimKey)).toHaveLength(spans.length);
});

it("uses SQLite's zero representation when comparing retries", () => {
	const db = migratedFixture();
	const claim = { ...CLAIM, claimRev: 0 };
	const revision = recordLearningClaimRevision(db, claim);
	expect(
		recordLearningClaimRevision(db, {
			...claim,
			claimRev: -0,
			source: { ...claim.source, span: { ...SPAN, start: -0 } },
		}),
	).toBe(revision);
});

it("rejects changed facts on the same key and preserves the first record", () => {
	const db = migratedFixture();
	const revision = recordFixture(db);
	const before = readFixture(db, revision);
	expect(() =>
		recordLearningClaimRevision(db, {
			...CLAIM,
			source: { ...CLAIM.source, sessionKey: "other-session" },
		}),
	).toThrow("learning_store_conflicting_retry");
	expect(() =>
		recordLearningApplicability(db, revision, {
			...CONDITIONS,
			toolVersion: "<3",
		}),
	).toThrow("learning_store_conflicting_retry");
	expect(() =>
		recordLearningClaimEvidence(db, revision, {
			stance: "opposes",
			source: { ...CLAIM.source, sessionKey: "other-session" },
		}),
	).toThrow("learning_store_conflicting_retry");
	expect(readFixture(db, revision)).toEqual(before);
});

it("rejects invalid references and condition intervals", () => {
	const db = migratedFixture();
	const revision = recordLearningClaimRevision(db, CLAIM);
	expect(() =>
		recordLearningClaimRevision(db, {
			...CLAIM,
			source: { ...CLAIM.source, span: { ...SPAN, end: SPAN.start } },
		}),
	).toThrow("CHECK constraint failed");
	expect(() =>
		recordLearningClaimRevision(db, {
			...CLAIM,
			claimRev: 2,
			source: { ...CLAIM.source, origin: "correction" },
		}),
	).toThrow("CHECK constraint failed");
	expect(() =>
		recordLearningApplicability(db, revision, {
			...CONDITIONS,
			validUntil: START,
		}),
	).toThrow("CHECK constraint failed");
	expect(() => recordLearningApplicability(db, "missing", CONDITIONS)).toThrow("FOREIGN KEY");
	expect(() =>
		recordLearningClaimEvidence(db, "missing", {
			stance: "supports",
			source: CLAIM.source,
		}),
	).toThrow("FOREIGN KEY");
});

it("requires a relationship's evidence to belong to its source revision", () => {
	const db = migratedFixture();
	const fromRevisionId = recordLearningClaimRevision(db, CLAIM);
	const toRevisionId = recordLearningClaimRevision(db, { ...CLAIM, claimRev: 2 });
	const evidenceId = recordLearningClaimEvidence(db, toRevisionId, {
		stance: "supports",
		source: CLAIM.source,
	});
	expect(() =>
		recordLearningClaimRelationship(db, {
			fromRevisionId,
			toRevisionId,
			evidenceId,
			kind: "qualifies",
			reasonCode: "scope_changed",
		}),
	).toThrow("FOREIGN KEY");
	expect(readLearningClaimRelationships(db, fromRevisionId)).toEqual([]);
});

it("keeps a checkpoint's last committed cursor on exact retries and stale writes", () => {
	const db = migratedFixture();
	const advance = { expectedGeneration: 0, cursorKey: "cursor-1" };
	expect(readLearningCheckpoint(db, CHECKPOINT)).toBeNull();
	expect(advanceLearningCheckpoint(db, CHECKPOINT, advance)).toBe("advanced");
	expect(advanceLearningCheckpoint(db, CHECKPOINT, advance)).toBe("unchanged");
	expect(advanceLearningCheckpoint(db, CHECKPOINT, { ...advance, cursorKey: "other" })).toBe(
		"conflict",
	);
	expect(
		advanceLearningCheckpoint(db, CHECKPOINT, { expectedGeneration: 1, cursorKey: "cursor-2" }),
	).toBe("advanced");
	expect(advanceLearningCheckpoint(db, CHECKPOINT, advance)).toBe("conflict");
	expect(readLearningCheckpoint(db, CHECKPOINT)).toEqual({ generation: 2, cursorKey: "cursor-2" });
	expect(readLearningCheckpoint(db, { ...CHECKPOINT, scopeKey: "other-project" })).toBeNull();
});

it("can roll back records and the checkpoint together", () => {
	const db = migratedFixture();
	expect(() =>
		db
			.transaction(() => {
				recordFixture(db);
				advanceLearningCheckpoint(db, CHECKPOINT, { expectedGeneration: 0, cursorKey: "cursor-1" });
				throw new Error("fixture failure");
			})
			.immediate(),
	).toThrow("fixture failure");
	expect(readLearningClaimRevisions(db, CLAIM.claimKey)).toEqual([]);
	expect(readLearningCheckpoint(db, CHECKPOINT)).toBeNull();
});
