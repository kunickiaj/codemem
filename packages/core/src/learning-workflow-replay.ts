import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gitLayout } from "./git-layout.js";
import { beginLearningAccess } from "./learning-access.js";
import { readLearningBranchHistory } from "./learning-branch-snapshots.js";
import { gitInputs } from "./learning-checkout-discovery.js";
import { createCheckoutEvidence } from "./learning-checkout-evidence.js";
import {
	type BranchHistory,
	localWorkflowSuccessor,
	recallStatements,
	workflowSuccessor,
} from "./learning-comparison-verification.js";
import { currentComparisonSubscription } from "./learning-delivery.js";
import { isComparisonPilotStore } from "./learning-pilot-store.js";
import {
	buildLearningShadowPack,
	type LearningShadowPack,
	type LearningShadowPackSnapshot,
} from "./learning-shadow-pack.js";
import type { RetainedBaseline } from "./learning-shadow-replay.js";
import { type AuthorMark, unverifiedAuthorIds } from "./memory-reads.js";
import type { PackArtifacts } from "./pack.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Pin = Parameters<typeof readLearningBranchHistory>[0];
type Request = Pin & { grant: AbortSignal; preferenceVersion: number };
type Reads = Parameters<typeof workflowSuccessor>[2];
type Memory = NonNullable<ReturnType<Reads["memory"]>>;
type RenderRow = Memory | NonNullable<ReturnType<Reads["ordinaryBaseline"]>>;
type Mapping = LearningShadowPackSnapshot["memories"][number];

function mapping(
	row: RenderRow,
	sections: Mapping["sections"],
	role: "successor" | "retained",
	unverified: ReadonlyMap<number, AuthorMark> = new Map(),
): Mapping {
	const current =
		role === "successor"
			? {
					kind: "note",
					title: row.body_text,
					body_text: "",
					confidence: 0,
					narrative: null,
					facts: null,
					created_at: "",
					metadata: {},
				}
			: {
					kind: row.kind,
					title: row.title,
					body_text: row.body_text,
					confidence: row.confidence ?? 0,
					narrative: row.narrative,
					facts: row.facts,
					created_at: row.created_at,
					metadata: {},
					...(unverified.has(row.id) && { author_unverified: unverified.get(row.id) }),
				};
	return {
		type: "ordinary",
		id: row.id,
		memoryImportKey: row.import_key ?? `ordinary:${row.id}`,
		memoryRev: row.rev,
		sections,
		current,
	};
}

function ordinaryRows(baseline: PackArtifacts, read: Reads, retained: RetainedBaseline) {
	const rows: RenderRow[] = [];
	const seeds: Memory[] = [];
	for (const item of baseline.response.items) {
		if (item.compressed_ids?.length || item.duplicate_ids?.length) return null;
		const row = retained.has(item.id) ? read.ordinaryBaseline(item.id) : read.memory(item.id);
		if (
			!row ||
			row.tracked ||
			row.title !== item.title ||
			(row.narrative || row.body_text) !== item.body
		)
			return null;
		if (!baseline.response.rendered_items?.some((rendered) => rendered.id === row.id)) return null;
		if (!("renderOnly" in row)) seeds.push(row);
		rows.push(row);
	}
	return { rows, seeds };
}

function correctedObservation(seed: Memory, next: Memory) {
	const statements = recallStatements(seed, next);
	if (!statements || seed.title.includes(statements.source)) return;
	const { source: before, after } = statements;
	// Keep the original attribution for the surrounding evidence. Only the
	// verified field gets the newer source, never its other observations.
	const replacement = `Current [${next.id}]: ${after}`;
	const facts: string[] = JSON.parse(seed.facts ?? "[]");
	const updated = facts.map((fact) => (fact === before ? replacement : fact));
	const narrative = seed.narrative === before ? replacement : seed.narrative;
	const bullets = updated.map((fact) => `- ${fact}`).join("\n");
	const row = {
		...seed,
		narrative,
		facts: seed.facts && JSON.stringify(updated),
		body_text: [narrative, bullets].filter(Boolean).join("\n\n"),
	};
	const prefix = seed.narrative === before ? "" : "- ";
	return { row, before: prefix + before, replacement: prefix + replacement };
}

// Timeline and observations can repeat a source. Require every other line,
// including historical quotations of the old setting, to survive verbatim.
function matchesStatementEdit(
	original: string,
	rendered: string,
	edit: NonNullable<ReturnType<typeof correctedObservation>>,
) {
	const expected = original
		.split("\n")
		.map((line) => (line === edit.before ? edit.replacement : line))
		.join("\n");
	return expected !== original && rendered === expected;
}

type Action = NonNullable<ReturnType<typeof workflowSuccessor>>["action"];

function render(
	baseline: PackArtifacts,
	request: Request,
	rows: RenderRow[],
	seed: Memory,
	next: Memory,
	action: Action,
	unverified: ReadonlyMap<number, AuthorMark>,
) {
	const { sections } = baseline.trace.assembly;
	const mixed = action !== "supplement" && (seed.narrative || seed.facts);
	if (!mixed && (next.narrative || next.facts)) return null;
	const edit = mixed ? correctedObservation(seed, next) : undefined;
	if (mixed && !edit) return null;
	const memories = rows.map((row) => {
		const positions = (["summary", "timeline", "observations"] as const).filter((section) =>
			sections[section].includes(row.id),
		);
		if (row.id === seed.id && edit) return mapping(edit.row, positions, "retained", unverified);
		if (row.id === seed.id && action !== "supplement") return mapping(next, positions, "successor");
		return mapping(row, positions, "retained", unverified);
	});
	if (action === "supplement") memories.push(mapping(next, ["observations"], "successor"));
	const pack = renderMemories(baseline, request, memories);
	if (!pack) return null;
	if (!edit) return checkWholeReplacement(baseline, pack, seed, next, action);
	return matchesStatementEdit(baseline.response.pack_text, pack.pack_text, edit) ? pack : null;
}

function renderMemories(baseline: PackArtifacts, request: Request, memories: Mapping[]) {
	const pack = buildLearningShadowPack(baseline, {
		memories,
		rendering: { compressionMode: "off" },
		learning: {
			context: {
				projectKey: request.repository,
				branch: request.branch,
				at: new Date().toISOString(),
			},
			sources: [],
			decisions: [],
		},
	});
	if (!pack) return null;
	const budget = baseline.response.metrics.token_budget;
	if (budget !== null && pack.pack_tokens > budget) return null;
	return pack;
}

function checkWholeReplacement(
	baseline: PackArtifacts,
	pack: LearningShadowPack,
	seed: Memory,
	next: Memory,
	action: Action,
) {
	if (!pack.item_ids.includes(next.id)) return null;
	if (action !== "supplement" && pack.pack_text.includes(seed.body_text)) return null;
	const emitted = pack.rendered_items.find((item) => item.id === next.id);
	if (
		!emitted?.spans.some(({ start, end }) =>
			pack.pack_text.slice(start, end).includes(next.body_text),
		)
	)
		return null;
	// A larger replacement must not evict or truncate another passage, including rationale.
	for (const item of baseline.response.rendered_items ?? []) {
		if (
			(action === "supplement" || item.id !== seed.id) &&
			!pack.rendered_items.some((row) => row.id === item.id && row.fingerprint === item.fingerprint)
		)
			return null;
	}
	return pack;
}

function supportedPack(baseline: PackArtifacts) {
	return !!baseline.response.rendered_items?.length && baseline.response.items.length <= 32;
}

/** Supervised synthetic replay only. Require one unambiguous whole-fact change
 * and leave compound observations, compressed groups and tracked claims alone. */
export async function replayWorkflowSuccessor(
	store: PackDeliveryStore,
	baseline: PackArtifacts,
	runtime: Request,
) {
	if (!isComparisonPilotStore(store) || store.db.inTransaction || !supportedPack(baseline))
		return null;
	const request = { ...runtime, signal: AbortSignal.any([runtime.signal, runtime.grant]) };
	if (request.signal.aborted) return null;
	const history = await readLearningBranchHistory(request);
	if (!history) return null;
	return projectWorkflow(store, baseline, request, history);
}

type Selector = typeof workflowSuccessor | typeof localWorkflowSuccessor;

function successorExcerpt(
	seed: Memory,
	row: Memory,
	candidate: NonNullable<ReturnType<Selector>>,
	baseline: PackArtifacts,
) {
	if (candidate.action === "supplement") {
		if (
			!("statement" in candidate) ||
			!Number.isSafeInteger(baseline.response.metrics.token_budget)
		)
			return null;
		const text = `Current schedule: ${candidate.statement}`;
		return { ...row, title: text, body_text: text, narrative: null, facts: null };
	}
	if (seed.narrative || seed.facts) return row;
	const statement = recallStatements(seed, row);
	if (!statement) return null;
	if (!statement.excerpt) return row;
	// The checkout verifies the setting, not the rest of the newer observation.
	return {
		...row,
		title: statement.after,
		body_text: statement.after,
		narrative: null,
		facts: null,
	};
}

function projectWorkflow(
	store: PackDeliveryStore,
	baseline: PackArtifacts,
	request: Request,
	history: BranchHistory,
	select: Selector = workflowSuccessor,
	retained: RetainedBaseline = new Set(),
) {
	if (request.signal.aborted || !store.db.open || store.db.inTransaction) return null;
	return beginLearningAccess(store, request.repository).useShadowReads((read) => {
		const ordinary = ordinaryRows(baseline, read, retained);
		if (!ordinary) return null;
		const { rows, seeds } = ordinary;
		const choices = seeds.flatMap((seed) => {
			if (seed.narrative || seed.facts) {
				if (select !== localWorkflowSuccessor) return [];
			} else if (seed.title !== seed.body_text) return [];
			const candidate = select(
				store,
				{
					...request,
					history,
					seedId: seed.id,
					query: baseline.trace.inputs.query,
					project: baseline.trace.inputs.project,
				},
				read,
			);
			return candidate ? [{ seed, candidate }] : [];
		});
		const choice = choices[0];
		if (!choice || choices.length !== 1) return null;
		const { seed, candidate } = choice;
		const next = read.memory(candidate.successorId);
		if (!next || next.tracked || rows.some((row) => row.id === next.id)) return null;
		const source =
			select === localWorkflowSuccessor ? successorExcerpt(seed, next, candidate, baseline) : next;
		if (!source) return null;
		const unverified = unverifiedAuthorIds(
			store,
			rows.map((row) => row.id),
		);
		const pack = render(baseline, request, rows, seed, source, candidate.action, unverified);
		if (!pack || request.signal.aborted) return null;
		return {
			pack,
			seedId: seed.id,
			successorRev: next.rev,
			candidate,
			branch: request.branch,
			head: request.head,
		};
	});
}

function currentPreference(store: PackDeliveryStore, request: Request) {
	if (request.signal.aborted || !store.db.open || store.db.inTransaction) return false;
	return (
		store.db
			.prepare("SELECT version FROM local_adaptive_learning WHERE id=1 AND enabled=1")
			.pluck()
			.get() === request.preferenceVersion
	);
}

// A loose main takes precedence over packed refs. Clones commonly pack
// remote refs, so track that file without relying on it to resolve main.
function workflowInputs(root: string) {
	try {
		return looseMainInputs(root);
	} catch {
		// A disappearing or inaccessible checkout cannot supply current facts.
		return;
	}
}

function looseMainInputs(root: string) {
	const layout = gitLayout(root);
	if (!layout) return;
	const git = layout.commonDir;
	const directories = [git, join(git, "refs"), join(git, "refs/heads")];
	const main = join(git, "refs/heads/main");
	const files = [join(layout.gitDir, "HEAD"), main, join(git, "config")];
	if (!directories.every((path) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory()))
		return;
	if (!files.every((path) => lstatSync(path, { throwIfNoEntry: false })?.isFile())) return;
	const excluded = [
		"commondir",
		"config.worktree",
		"objects/info/alternates",
		"shallow",
		"reftable",
	].map((name) => join(git, name));
	if (excluded.some((path) => lstatSync(path, { throwIfNoEntry: false }))) return;
	const packedRefs = join(git, "packed-refs");
	return {
		directory: root,
		main,
		layout,
		packedRefs,
		paths: [...gitInputs(layout), ...directories, ...files, ...excluded, packedRefs],
	};
}

/** Prepare Git evidence off the prompt path. Only the private pilot may use this projection. */
export async function prepareWorkflowReplay(store: PackDeliveryStore, runtime: Request) {
	if (!isComparisonPilotStore(store) || runtime.branch !== "main") return null;
	const request = { ...runtime, signal: AbortSignal.any([runtime.signal, runtime.grant]) };
	return prepareProjection(store, request, workflowSuccessor);
}

/** Host-owned checkout only. The result is a shadow comparison, never delivery authority. */
export async function prepareLocalWorkflowShadow(store: PackDeliveryStore, pin: Pin) {
	if (
		isComparisonPilotStore(store) ||
		pin.branch !== "main" ||
		pin.signal.aborted ||
		store.db.inTransaction ||
		!store.hasCurrentIdentity()
	)
		return null;
	try {
		const preferenceVersion = beginLearningAccess(store, pin.repository).useShadowReads(() => {
			const version = store.db
				.prepare<[], number>("SELECT version FROM local_adaptive_learning WHERE id=1 AND enabled=1")
				.pluck()
				.get();
			return version && currentComparisonSubscription(store, version) ? version : null;
		});
		if (!preferenceVersion) return null;
		const request = { ...pin, preferenceVersion, grant: pin.signal };
		const project = await prepareProjection(store, request, localWorkflowSuccessor);
		if (!project) return null;
		const current = () => {
			try {
				return currentPreference(store, request) && store.hasCurrentIdentity();
			} catch {
				return false;
			}
		};
		const evaluate = (baseline: PackArtifacts, retained?: RetainedBaseline) => {
			try {
				return store.hasCurrentIdentity() ? project(baseline, retained) : null;
			} catch {
				return null;
			}
		};
		return Object.assign(evaluate, { current });
	} catch {
		return null;
	}
}

async function prepareProjection(store: PackDeliveryStore, request: Request, select: Selector) {
	if (!currentPreference(store, request)) return null;
	const inputs = workflowInputs(request.root);
	if (!inputs) return null;
	const evidence = createCheckoutEvidence();
	let history: BranchHistory | null = null;
	const facts = await evidence.refresh(inputs, async () => {
		const packed = lstatSync(inputs.packedRefs, { throwIfNoEntry: false });
		if (packed && !packed.isFile()) return null;
		if (
			gitLayout(request.root)?.gitDir !== inputs.layout.gitDir ||
			readFileSync(inputs.main, "utf8") !== `${request.head}\n`
		)
			return null;
		history = await readLearningBranchHistory(request);
		return history ? { repositoryIdentity: request.repository, version: request.head } : null;
	});
	if (!facts || !currentPreference(store, request)) return null;
	const current = () => currentPreference(store, request) && evidence.read(request.root) === facts;
	return (baseline: PackArtifacts, retained?: RetainedBaseline) => {
		if (!history || !supportedPack(baseline) || !current()) return null;
		const result = projectWorkflow(store, baseline, request, history, select, retained);
		return current() ? result : null;
	};
}
