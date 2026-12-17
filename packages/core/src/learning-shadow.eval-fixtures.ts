import { isDeepStrictEqual } from "node:util";
import { vi } from "vitest";
import { beginLearningAccess } from "./learning-access.js";
import {
	type LearningApplicability,
	type LearningProvenance,
	readLearningClaimRelationships,
} from "./learning-claim-store.js";
import { cutoff, type replayProbes, snapshot } from "./learning-replay-fixtures.js";
import type {
	LearningShadowAuthority,
	LearningShadowReplayRequest,
} from "./learning-shadow-replay.js";
import type { LearningEventLink } from "./learning-signals.js";
import * as projects from "./project.js";
import type { MemoryStore } from "./store.js";

export type Probe = (typeof replayProbes)[number];
type Day = (typeof snapshot)[number][0];

export const rendering = { compressionMode: "compact" } as const;
const repository = (project: string) => `synthetic/frozen-${project}`;

export function shadowRequest(probe: Probe): LearningShadowReplayRequest {
	return {
		repositoryIdentity: repository(probe.project),
		conditions: {
			taskKey:
				probe.id === "current" || probe.id === "maintenance" ? "enable-check" : "choose-tests",
			tool: "validation",
			toolVersion: probe.version,
		},
		workingSetPaths: [],
		rendering,
	};
}

export function seedNativeReplay(store: MemoryStore, engineRoot?: string, adapterRoot?: string) {
	const roots = { engine: engineRoot, adapter: adapterRoot };
	// Simulate trusted checkout discovery only. The store records sessions, actor,
	// device, scope and creation provenance itself, with no updates to persisted rows.
	const discover = projects.resolveGitRepositoryIdentity;
	const resolve = vi.spyOn(projects, "resolveGitRepositoryIdentity").mockImplementation((cwd) => {
		if (cwd && (cwd === engineRoot || cwd === adapterRoot)) return discover(cwd);
		if (cwd !== "/engine" && cwd !== "/adapter") return null;
		return { identity: repository(cwd.slice(1)), root: cwd, source: "git_remote" };
	});
	try {
		return new Map(
			snapshot.map(([day, project, title, body]) => {
				const date = `${day}T00:00:00.000Z`;
				vi.setSystemTime(new Date(date));
				const session = store.getOrCreateSessionForOpencodeSession({
					opencodeSessionId: `synthetic-${day}`,
					cwd: roots[project] ?? `/${project}`,
					project,
					user: "tester",
					toolVersion: "1",
					startedAt: date,
				});
				const id = store.remember(
					session,
					"decision",
					title,
					body,
					1,
					[],
					{ visibility: "private" },
					{ replicate: false, onCreated: () => {} },
				);
				const memory = store.get(id);
				if (!memory?.import_key) throw new Error(`Missing native fixture memory: ${day}`);
				return [day, { ...memory, import_key: memory.import_key, project, date }] as const;
			}),
		);
	} finally {
		resolve.mockRestore();
		vi.setSystemTime(new Date(cutoff));
	}
}

export type Observations = ReturnType<typeof seedNativeReplay>;
export function observation(rows: Observations, day: Day) {
	const row = rows.get(day);
	if (!row) throw new Error(`Missing pre-cutoff fixture observation: ${day}`);
	return row;
}

// This is a separate synthetic account of the original acts, supplied to the
// verifier. These excerpts and origins are assumptions of the evaluation, not
// inferences from the stored prose or the held-out probe labels.
export const manual = "Enable the check manually.";
export const rationale = "Run checks outside prompt generation.";
export const defaultOn = "The check runs by default in version two.";
export const targeted = "Run targeted tests first.";
export const integration = "Run integration tests first.";

type DirectAct = { excerpt: string } & (
	| { actor: "user"; kind: "explicit_request" | "correction" }
	| { actor: "tool"; kind: "observed_result" }
);
type Attestation = {
	day: Day;
	originalDay?: Day;
	key: string;
	act: DirectAct;
	scope?: Pick<LearningApplicability, "taskKey" | "toolVersion">;
};

const setup = {
	day: "2026-01-01",
	key: "manual-setup",
	act: { actor: "user", kind: "explicit_request", excerpt: manual },
} as const;
const transition = {
	day: "2026-01-03",
	key: "version-two-default",
	act: { actor: "tool", kind: "observed_result", excerpt: defaultOn },
	scope: { taskKey: "enable-check", toolVersion: "2" },
} as const;
const otherActs = [
	{ ...setup, key: "setup-rationale", act: { ...setup.act, excerpt: rationale } },
	{
		day: "2026-01-04",
		key: "engine-correction",
		act: { actor: "user", kind: "correction", excerpt: targeted },
	},
	{
		day: "2026-01-05",
		key: "adapter-exception",
		act: { actor: "user", kind: "correction", excerpt: integration },
	},
] as const satisfies readonly Attestation[];

function recordAct(store: MemoryStore, rows: Observations, entry: Attestation, replaces?: string) {
	const row = observation(rows, entry.day);
	const repo = repository(row.project);
	const access = beginLearningAccess(store, repo);
	const { excerpt } = entry.act;
	const start = row.body_text.indexOf(excerpt);
	if (start === -1 || row.date > cutoff) throw new Error("Attestation lacks pre-cutoff evidence");
	const span = {
		memoryImportKey: row.import_key,
		memoryRev: row.rev,
		field: "body_text" as const,
		start,
		end: start + excerpt.length,
	};
	// A separately verified copy still contributes only the original interaction.
	const day = entry.originalDay ?? entry.day;
	const lineage = { eventId: `event-${day}`, rootInteractionId: `root-${day}` };
	const original: LearningEventLink = { ...entry.act, ...lineage, span };
	const observed = access.readSource(span, lineage, excerpt);
	if (!observed) throw new Error(`Ineligible fixture evidence: ${entry.key}`);
	const source: LearningProvenance = {
		span,
		...lineage,
		sessionKey: observed.sessionKey,
		origin: original.kind,
	};
	const revisionId = access.write({
		claim: { claimKey: entry.key, claimRev: 1, source },
		applicability: [
			{
				version: 1,
				validFrom: row.date,
				validUntil: null,
				projectKey: repo,
				taskKey: entry.scope?.taskKey ?? null,
				tool: entry.scope ? "validation" : null,
				toolVersion: entry.scope?.toolVersion ?? null,
				branch: null,
				environment: null,
			},
		],
		evidence: [{ stance: "supports", source }],
		sourceProofs: [observed.proof],
		relationships: replaces
			? [
					{
						toRevisionId: replaces,
						evidenceIndex: 0,
						kind: "supersedes",
						reasonCode: "state_transition",
					},
				]
			: [],
	});
	return { revisionId, original, source, row };
}

function recordVerifiedCopy(store: MemoryStore, rows: Observations) {
	const copy = recordAct(store, rows, {
		...setup,
		day: "2026-01-02",
		originalDay: setup.day,
		key: "manual-copy",
	});
	recordAct(store, rows, transition, copy.revisionId);
	return copy;
}

export function attestFrozenActs(
	store: MemoryStore,
	rows: Observations,
	options: { verifiedCopy?: true } = {},
) {
	const old = recordAct(store, rows, setup);
	const newer = recordAct(store, rows, transition, old.revisionId);
	const replaced = new Set([old.revisionId]);
	const acts = [old, newer, ...otherActs.map((act) => recordAct(store, rows, act))];
	// Only the counterfactual supplies an exact copy binding and an independent
	// attestation that the Jan 3 transition also replaces the copied passage.
	if (options.verifiedCopy) {
		const copy = recordVerifiedCopy(store, rows);
		replaced.add(copy.revisionId);
		acts.push(copy);
	}
	const byRevision = new Map(acts.map((act) => [act.revisionId, act]));
	const edges = readLearningClaimRelationships(store.db, newer.revisionId).filter(
		(edge) => replaced.has(edge.toRevisionId) && edge.kind === "supersedes",
	);
	if (edges.length !== replaced.size) {
		throw new Error("Missing synthetic state transition");
	}
	return {
		claim(source, revisionId) {
			const act = byRevision.get(revisionId);
			return act && isDeepStrictEqual(source, act.source)
				? { incidentKey: null, original: act.original }
				: null;
		},
		separable(locator) {
			return acts.some(
				({ row }) =>
					row.id === locator.id && row.import_key === locator.import_key && row.rev === locator.rev,
			);
		},
		link({ relationship, evidence, fromVersion, toVersion, at }) {
			const edge = edges.find((candidate) => isDeepStrictEqual(candidate, relationship));
			if (
				at !== cutoff ||
				fromVersion !== 1 ||
				toVersion !== 1 ||
				!edge ||
				evidence.evidenceId !== edge.evidenceId ||
				evidence.stance !== "supports" ||
				!isDeepStrictEqual(evidence.source, newer.source)
			)
				return null;
			return {
				validUntil: null,
				proof: {
					...edge,
					kind: "supersedes",
					fromApplicabilityVersion: 1,
					toApplicabilityVersion: 1,
					basis: "state_transition",
					proofId: "synthetic-jan-03-default-transition",
				},
			};
		},
	} satisfies LearningShadowAuthority;
}
