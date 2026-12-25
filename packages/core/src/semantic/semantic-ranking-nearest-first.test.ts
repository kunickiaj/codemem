import { afterEach, beforeEach, expect, it } from "vitest";
import { type RankingRequest, rankPrevalidatedSnapshot } from "./semantic-ranking.js";
import { MODEL, type RankingFixture, vector } from "./semantic-ranking.test-helper.js";
import { auditBatch, initializeValidatedIndex, startAudit } from "./validated-vector-index.js";
import { createDisposableIndexFixture, request } from "./validated-vector-index.test-helper.js";

const OLD_MODEL = "older-fixture-model";
let owned: ReturnType<typeof createDisposableIndexFixture>;
let fixture: RankingFixture;
beforeEach(() => {
	owned = createDisposableIndexFixture();
	fixture = owned.fixture;
	initializeValidatedIndex(fixture.db, { writerVersion: 1, allWritersUpgraded: true });
});
afterEach(() => owned.dispose());

function audit() {
	startAudit(fixture.db, { knownModels: [MODEL, OLD_MODEL] });
	while (auditBatch(fixture.db, { limit: 1000 }).remaining > 0);
}

function rank(overrides: Partial<RankingRequest>, nearestFirstK: number) {
	return fixture.db.transaction(() =>
		rankPrevalidatedSnapshot(
			fixture.db,
			{ ...request(fixture), ...overrides },
			{ models: [OLD_MODEL, MODEL], acceptedIds: null, indexedRows: true, nearestFirstK },
		),
	)();
}

const order = (ranked: ReturnType<typeof rank>) =>
	ranked.results.map(({ id, distance }) => [id, distance]);

/** Reproducible numbers from 0 up to 1. */
function sequence(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 48271) % 2147483647;
		return state / 2147483647;
	};
}

/** Memories with mixed projects, access, state, chunks and models, plus two unusable vectors. */
function seedMixedMemories() {
	const next = sequence(20261222);
	const projects = ["alpha", "alpha", "alpha", "beta", "rare"];
	const setProject = fixture.db.prepare("UPDATE memory_items SET project = ? WHERE id = ?");
	const deactivate = fixture.db.prepare("UPDATE memory_items SET active = 0 WHERE id = ?");
	for (let index = 0; index < 400; index++) {
		const id = fixture.memory(next() < 0.3 ? "hidden" : "local-default");
		setProject.run(projects[Math.floor(next() * projects.length)], id);
		if (next() < 0.1) deactivate.run(id);
		const chunks = 1 + Math.floor(next() * 3);
		for (let chunk = 0; chunk < chunks; chunk++) {
			// Few distinct distances, so many memories tie at the cutoff.
			const distance = Math.floor(next() * 40) / 32;
			fixture.rawVector(id, vector(distance), chunk, next() < 0.2 ? OLD_MODEL : MODEL);
		}
	}
	for (const invalid of [Number.NaN, 3]) fixture.rawVector(fixture.memory(), vector(invalid));
}

it("returns the same ranking as reading every authorized memory first", () => {
	// Commit the fixture once so the ranking comparison does not wait for every insert to sync to disk.
	fixture.db.transaction(seedMixedMemories)();
	audit();
	const cases = [null, "alpha", "beta", "rare", "absent"].flatMap((project) =>
		[1, 7, 40, 200].map((limit) => ({ limit, filters: project ? { project } : null })),
	);
	const searches = new Set<string>();
	for (const overrides of cases) {
		const expected = order(rank(overrides, 0));
		for (const k of [1, 16, 120, 1024]) {
			const ranked = rank(overrides, k);
			expect(order(ranked), JSON.stringify({ ...overrides, k })).toEqual(expected);
			searches.add(ranked.probes[0]?.k === k ? "nearest" : "authorized");
		}
	}
	// Both the short search and its fallback must have run for this comparison to mean anything.
	expect(searches).toEqual(new Set(["nearest", "authorized"]));
});

it("does not let nearer hidden memories take the place of a visible one", () => {
	for (let index = 0; index < 50; index++)
		fixture.rawVector(fixture.memory("hidden"), vector(index / 100));
	const visible = [fixture.memory(), fixture.memory()];
	visible.forEach((id, index) => {
		fixture.rawVector(id, vector(0.75 + index / 8));
	});
	audit();

	expect(order(rank({}, 1024))).toEqual([
		[visible[0], 0.75],
		[visible[1], 0.875],
	]);
	// The first 10 vectors are all hidden, so this must fall back.
	expect(order(rank({}, 10))).toEqual(order(rank({}, 1024)));
});

it("reads only the nearest memories when enough of them are visible", () => {
	for (let index = 0; index < 60; index++) fixture.rawVector(fixture.memory(), vector(index / 100));
	audit();
	const read: number[] = [];
	fixture.db.function("seen", (id: number) => {
		read.push(id);
		return 1;
	});
	const prepare = fixture.db.prepare.bind(fixture.db);
	fixture.db.prepare = ((sql: string) =>
		prepare(
			sql.replace("memory_items.active = 1", "memory_items.active = seen(memory_items.id)"),
		)) as typeof fixture.db.prepare;

	expect(rank({}, 10).results).toHaveLength(2);
	expect(new Set(read).size).toBe(10);
});
