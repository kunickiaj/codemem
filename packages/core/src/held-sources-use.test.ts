/* What is made from stored memories isn't used once access to them ended. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connect } from "./db.js";
import { buildHeldDistillReport, type DistillReport } from "./distill.js";
import { draftDistillRule } from "./distill-draft.js";
import { judgeDistillReport, withReadableCandidates } from "./distill-judge.js";
import { holdSources, SourcesUnavailableError } from "./held-sources.js";
import {
	type AIBackfillStructuredContentOptions,
	aiBackfillStructuredContent,
} from "./maintenance/ai-structured.js";
import { SecretScanner } from "./secret-scanner.js";
import { type DeniableStore, openDeniableStore } from "./space-denial-test-fixtures.js";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-held-sources-"));
	fixture = await openDeniableStore(dir);
});

afterEach(() => {
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

function report(): DistillReport {
	const { authorizedId, unauthorizedId } = fixture.spaces;
	const candidate = (id: number) => ({
		scope: "user" as const,
		suggested_target: null,
		score: 1,
		recurrence: 1,
		projects: [],
		member_ids: [id],
		representative_id: id,
		concepts: [],
		artifact_kind: "context_fact" as const,
		evidence: [`evidence-${id}`],
		draft_text: null,
	});
	return {
		version: 1,
		candidates: [candidate(authorizedId), candidate(unauthorizedId)],
		metadata: {
			candidate_count: 2,
			cluster_count: 2,
			context_document_count: 0,
			corpus_count: 2,
			corpus_limit: 10,
			documented_cluster_count: 0,
			include_documented: false,
			min_recurrence: 1,
		},
	};
}

it("holds a memory only while the memory is readable and unchanged", () => {
	const { store, spaces, deny } = fixture;
	const sources = holdSources(store, [spaces.authorizedId, spaces.unauthorizedId]);
	expect(sources.areReadable([spaces.authorizedId, spaces.unauthorizedId])).toBe(true);
	expect(sources.areReadable([999])).toBe(false);
	store.db
		.prepare("UPDATE memory_items SET title = 'Edited' WHERE id = ?")
		.run(spaces.authorizedId);
	expect(sources.areReadable([spaces.authorizedId])).toBe(false);
	expect(sources.areReadable([spaces.unauthorizedId])).toBe(true);
	deny();
	expect(sources.areReadable([spaces.unauthorizedId])).toBe(false);
});

it("leaves out a candidate of a report whose judge was asked before access ended", async () => {
	const { store, spaces, deny } = fixture;
	const made = report();
	const sources = holdSources(
		store,
		made.candidates.flatMap(({ member_ids }) => member_ids),
	);
	const asked: string[] = [];
	const ask = async (_system: string, user: string) => {
		asked.push(user);
		if (asked.length === 1) deny();
		return "LESSON: keep";
	};
	const judged = await judgeDistillReport(made, ask, { sources, concurrency: 1 });
	expect(asked).toHaveLength(1);
	expect(judged.candidates.map((kept) => kept.representative_id)).toEqual([spaces.authorizedId]);
	expect(judged.metadata.candidate_count).toBe(1);
	const shown = withReadableCandidates(made, sources);
	expect(shown.candidates.map((kept) => kept.representative_id)).toEqual([spaces.authorizedId]);
	expect(shown.metadata.candidate_count).toBe(1);
});

it("leaves out a judged candidate when access ends during a later answer", async () => {
	const { store, spaces, deny } = fixture;
	const made = report();
	made.candidates.reverse();
	const sources = holdSources(
		store,
		made.candidates.flatMap(({ member_ids }) => member_ids),
	);
	let answers = 0;
	const ask = async () => {
		answers += 1;
		if (answers === 2) deny();
		return "LESSON: keep";
	};
	const judged = await judgeDistillReport(made, ask, { sources, concurrency: 1 });
	expect(answers).toBe(2);
	expect(judged.candidates.map((kept) => kept.representative_id)).toEqual([spaces.authorizedId]);
});

it("holds the memories as they were when the report was made", async () => {
	const { store, spaces, dbPath } = fixture;
	const { personalId, authorizedId, unauthorizedId } = spaces;
	store.db.exec(`UPDATE memory_items SET kind = 'discovery', title = 'Check the gateway first',
		body_text = 'Always check the gateway first before a deploy.', concepts = '["gateway"]'`);
	const makeTokens = store.sourceTokens.bind(store);
	const tokens = vi.spyOn(store, "sourceTokens").mockImplementationOnce((ids) => {
		const other = connect(dbPath);
		other.prepare("UPDATE memory_items SET title = 'Edited' WHERE id = ?").run(authorizedId);
		other.close();
		return makeTokens(ids);
	});
	const { report, sources } = await buildHeldDistillReport(store, { minRecurrence: 2 });
	expect(tokens).toHaveBeenCalled();
	expect(report.candidates.flatMap(({ member_ids }) => member_ids)).toContain(authorizedId);
	expect(sources.areReadable([personalId, unauthorizedId])).toBe(true);
	expect(sources.areReadable([authorizedId])).toBe(false);
});

it("reports no failed judge when access to every candidate ended", async () => {
	const { store, deny } = fixture;
	const made = report();
	made.candidates.shift();
	const sources = holdSources(
		store,
		made.candidates.flatMap(({ member_ids }) => member_ids),
	);
	deny();
	const ask = async () => "LESSON: keep";
	const judged = await judgeDistillReport(made, ask, { sources });
	expect(judged.candidates).toEqual([]);
	expect(judged.metadata.judged).toBe(true);
});

it("reports a failed judge when access to another candidate ended", async () => {
	const { store, deny } = fixture;
	const made = report();
	const sources = holdSources(
		store,
		made.candidates.flatMap(({ member_ids }) => member_ids),
	);
	deny();
	const ask = async () => {
		throw new Error("no model");
	};
	await expect(judgeDistillReport(made, ask, { sources })).rejects.toThrow("no model");
});

it("reports no error of a judge that can repeat the text of an unreadable memory", async () => {
	const { store, deny } = fixture;
	const made = report();
	made.candidates.reverse();
	const sources = holdSources(
		store,
		made.candidates.flatMap(({ member_ids }) => member_ids),
	);
	let asked = 0;
	const ask = async () => {
		asked += 1;
		if (asked === 2) deny();
		throw new Error(`error ${asked}`);
	};
	const judged = judgeDistillReport(made, ask, { sources, concurrency: 1 });
	await expect(judged).rejects.toThrow("error 2");
});

it("leaves out the error of a judge when access ends after it was reported", () => {
	const { store, spaces, deny } = fixture;
	const made = report();
	const sources = holdSources(
		store,
		made.candidates.flatMap(({ member_ids }) => member_ids),
	);
	made.metadata.judge_error = `Bad request: ${spaces.unauthorizedTitle}`;
	expect(withReadableCandidates(made, sources).metadata.judge_error).toBe(
		made.metadata.judge_error,
	);
	deny();
	const shown = withReadableCandidates(made, sources);
	expect(shown.candidates).toHaveLength(1);
	expect(shown.metadata.judge_error).toMatch(/^The request failed/);
	expect(JSON.stringify(shown)).not.toContain(spaces.unauthorizedTitle);
});

it("drops a candidate whose Project isn't shown any more", async () => {
	const { store, spaces, deny } = fixture;
	store.db.exec(`UPDATE memory_items SET kind = 'discovery', title = 'Check the gateway first',
		body_text = 'Always check the gateway first before a deploy.', concepts = '["gateway"]'`);
	store.db
		.prepare("UPDATE memory_items SET kind = 'change' WHERE id = ?")
		.run(spaces.unauthorizedId);
	const { report, sources } = await buildHeldDistillReport(store, {
		minRecurrence: 2,
		corpus: { kinds: ["discovery"] },
	});
	const [candidate] = report.candidates;
	if (!candidate) throw new Error("no candidate");
	expect(candidate.projects).toEqual(["mixed-domain-fixture"]);
	expect(candidate.member_ids).not.toContain(spaces.unauthorizedId);
	expect(sources.areReadable(candidate.member_ids)).toBe(true);
	deny();
	expect(candidate.member_ids.map((id) => store.get(id)?.id)).toEqual(candidate.member_ids);
	expect(sources.areReadable(candidate.member_ids)).toBe(false);
});

it("makes no rule from an answer that came after access ended", async () => {
	const { store, deny } = fixture;
	const made = report();
	const candidate = made.candidates[1];
	if (!candidate) throw new Error("no candidate");
	const sources = holdSources(
		store,
		made.candidates.flatMap(({ member_ids }) => member_ids),
	);
	const ask = async () => {
		deny();
		return "- Always check the gateway.";
	};
	await expect(draftDistillRule(candidate, ask, sources)).rejects.toThrow(SourcesUnavailableError);
});

const restructured = {
	raw: "{}",
	parsed: { narrative: "Rewritten", facts: ["fact"], concepts: [] },
	usedStructuredOutputs: true,
};
const backfill = (onAsk: (user: string) => void, more: AIBackfillStructuredContentOptions = {}) => {
	const observer = {
		getStatus: () => ({ model: "fixture", provider: "fixture" }),
		observe: vi.fn(),
		observeStructuredJson: async (_system: string, user: string) => {
			onAsk(user);
			return restructured;
		},
	};
	return aiBackfillStructuredContent(fixture.store.db, {
		observer: observer as never,
		overwrite: true,
		...more,
	});
};
const narrative = (id: number) =>
	fixture.store.db.prepare("SELECT narrative FROM memory_items WHERE id = ?").pluck().get(id);

const processLast = (id: number) =>
	fixture.store.db
		.prepare("UPDATE memory_items SET created_at = '2030-01-01' WHERE id = ?")
		.run(id);

it("restructures no memory when this device switches to another Identity during the request", async () => {
	const { store, spaces } = fixture;
	const id = spaces.personalId;
	store.db.exec("UPDATE memory_items SET kind = 'discovery', body_text = title");
	processLast(id);
	const title = store.get(id)?.title ?? "";
	const result = await backfill((user) => {
		if (!user.includes(title)) return;
		store.db.exec(`CREATE TABLE local_identity_generation (id INTEGER, generation INTEGER, actor_id TEXT);
			INSERT INTO local_identity_generation VALUES (1, 1, 'another-person')`);
	});
	expect(result.staleWrites).toBe(1);
	expect(narrative(id)).not.toBe("Rewritten");
});

describe("a memory that a model restructures", () => {
	beforeEach(() => {
		fixture.store.db.exec("UPDATE memory_items SET kind = 'discovery', body_text = title");
	});

	it("isn't picked while it can't be read", async () => {
		const { store, spaces, deny } = fixture;
		const hidden = store.get(spaces.unauthorizedId)?.title ?? "";
		const asked: string[] = [];
		deny();
		const result = await backfill((user) => asked.push(user));
		expect(result.checked).toBe(asked.length);
		expect(asked.length).toBeGreaterThan(0);
		expect(asked.join()).not.toContain(hidden);
		expect(narrative(spaces.unauthorizedId)).not.toBe("Rewritten");
	});

	it("isn't sent after access ended during the request before", async () => {
		const { store, spaces, deny } = fixture;
		const hidden = store.get(spaces.unauthorizedId)?.title ?? "";
		processLast(spaces.unauthorizedId);
		const asked: string[] = [];
		const result = await backfill((user) => {
			if (asked.push(user) === 1) deny();
		});
		expect(asked.join()).not.toContain(hidden);
		expect(result.staleWrites).toBe(1);
	});

	it("isn't written when access ends after the answer was checked", async () => {
		const { spaces, deny } = fixture;
		processLast(spaces.unauthorizedId);
		let scanned = 0;
		const scanner = new SecretScanner();
		const scan = vi.spyOn(scanner, "scan").mockImplementation((text) => {
			scanned += 1;
			// Each answer is scanned before it's written, and this memory is the third.
			if (scanned === 3) deny();
			return { redacted: text, detections: [] } as never;
		});
		const result = await backfill(() => undefined, { scanner });
		expect(scan).toHaveBeenCalledTimes(3);
		expect(narrative(spaces.unauthorizedId)).not.toBe("Rewritten");
		expect(result.staleWrites).toBe(1);
	});

	it("isn't written after access ended during the request", async () => {
		const { store, spaces, deny } = fixture;
		const hidden = store.get(spaces.unauthorizedId)?.title ?? "";
		const result = await backfill((user) => {
			if (user.includes(hidden)) deny();
		});
		expect(narrative(spaces.unauthorizedId)).not.toBe("Rewritten");
		expect(result.staleWrites).toBe(1);
		expect(result.failed).toBe(0);
	});

	it.each([
		["before it's sent", false],
		["while it is", true],
	])("isn't used when a secret is removed from it %s", async (_name, during) => {
		const { store, spaces } = fixture;
		const id = spaces.authorizedId;
		store.db.prepare("UPDATE memory_items SET body_text = 'old-secret' WHERE id = ?").run(id);
		store.db.prepare("UPDATE memory_items SET created_at = '2030-01-01' WHERE id = ?").run(id);
		const run = async (dryRun: boolean) => {
			const asked: string[] = [];
			const result = await backfill(
				(user) => {
					asked.push(user);
					if (during ? !user.includes("old-secret") : asked.length > 1) return;
					store.db
						.prepare("UPDATE memory_items SET body_text = '[REDACTED:test]' WHERE id = ?")
						.run(id);
				},
				{ dryRun },
			);
			expect(asked.join().includes("old-secret")).toBe(during);
			expect(result.staleWrites).toBe(1);
			expect(narrative(id)).not.toBe("Rewritten");
			return result;
		};
		const { samples } = await run(true);
		expect(samples?.map((sample) => sample.id)).not.toContain(id);
		store.db.prepare("UPDATE memory_items SET body_text = 'old-secret' WHERE id = ?").run(id);
		await run(false);
	});

	it.each([
		["before it's sent", false],
		["while it is", true],
	])("isn't used when it moves to another readable Space %s", async (_name, during) => {
		const { store, spaces } = fixture;
		const id = spaces.unauthorizedId;
		const title = store.get(id)?.title ?? "";
		processLast(id);
		const asked: string[] = [];
		const result = await backfill((user) => {
			asked.push(user);
			if (during ? !user.includes(title) : asked.length > 1) return;
			// A move that arrives from another device changes neither the revision nor the text.
			store.db.prepare("UPDATE memory_items SET scope_id = 'local-default' WHERE id = ?").run(id);
		});
		expect(store.get(id)).not.toBeNull();
		expect(asked.join().includes(title)).toBe(during);
		expect(result.staleWrites).toBe(1);
		expect(narrative(id)).not.toBe("Rewritten");
	});

	it("isn't shown in a dry run after access ended", async () => {
		const { store, spaces, deny } = fixture;
		store.db
			.prepare("UPDATE memory_items SET created_at = '2030-01-01' WHERE id <> ?")
			.run(spaces.unauthorizedId);
		let asked = 0;
		const result = await backfill(
			() => {
				asked += 1;
				if (asked === 2) deny();
			},
			{ dryRun: true },
		);
		expect(result.samples?.length).toBeGreaterThan(0);
		expect(result.samples?.map(({ id }) => id)).not.toContain(spaces.unauthorizedId);
	});
});
