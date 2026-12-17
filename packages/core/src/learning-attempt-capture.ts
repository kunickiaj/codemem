import { createHash } from "node:crypto";
import type { Database } from "./db.js";
import type { LearningShadowReplayRequest } from "./learning-shadow-replay.js";
import type { PackArtifacts, PackAssemblyRequest } from "./pack.js";
import type { PromptPackAttemptMetadata } from "./prompt-pack-ledger.js";

type Context = NonNullable<PackAssemblyRequest["automaticContext"]>;
type Layout = Pick<LearningShadowReplayRequest, "workingSetPaths" | "rendering">;
type Capture = {
	db: Database;
	session: string;
	attemptId: string;
	digest?: string;
	recorded?: boolean;
	versionHint?: string;
	branchHint?: string;
};

// The Viewer owns one context object per request. Offline evaluation instead
// arms a disposable connection before issuing a request through the Viewer.
const requests = new WeakMap<Context, Capture>();
const offline = new WeakMap<Database, Capture>();
const assembled = new WeakMap<
	PackArtifacts,
	{ captures: Capture[]; layout: Layout; input: string }
>();

function inputDigest(query: string, filters: PackAssemblyRequest["filters"]) {
	return createHash("sha256")
		.update(JSON.stringify([query, filters]))
		.digest("hex");
}

export function beginAttemptCapture(db: Database, attemptId: string, session: string) {
	offline.set(db, { db, attemptId, session });
}

export function expectViewerAssembly(db: Database, context: Context, attemptId: string) {
	const capture: Capture = { db, session: context.hostSessionId, attemptId };
	requests.set(context, capture);
	return (baseline: PackArtifacts) => {
		const assembly = assembled.get(baseline);
		if (!capture.recorded || !assembly?.captures.includes(capture)) return;
		assembled.delete(baseline);
		if (digest(baseline, assembly.layout) !== capture.digest) return;
		return {
			layout: assembly.layout,
			matches: (pack: PackArtifacts, layout: Layout) => digest(pack, layout) === capture.digest,
		};
	};
}

function digest({ response, trace }: PackArtifacts, { rendering, workingSetPaths }: Layout) {
	return createHash("sha256")
		.update(
			JSON.stringify([
				response.pack_text,
				response.metrics.token_budget,
				response.metrics.mode,
				response.metrics.pack_tokens,
				response.item_ids,
				response.items.map((item) => [item.id, item.compressed_ids, item.duplicate_ids]),
				trace.assembly.sections,
				trace.inputs.token_budget,
				trace.mode.selected,
				rendering.compressionMode,
				rendering.compact,
				rendering.compactDetailCount,
				workingSetPaths,
			]),
		)
		.digest("hex");
}

export function captureAssembly(
	db: Database,
	request: PackAssemblyRequest,
	artifacts: PackArtifacts,
) {
	const context = request.automaticContext;
	if (context?.source !== "opencode") return;
	const viewer = requests.get(context);
	const pilot = offline.get(db);
	if (!viewer && !pilot) return;
	if (viewer) requests.delete(context);
	const captures: Capture[] = [];
	if (viewer?.db === db && viewer.session === context.hostSessionId && !request.filters?.checkout)
		captures.push(viewer);
	if (pilot && !pilot.digest && pilot.session === context.hostSessionId) captures.push(pilot);
	if (!captures.length) return;
	try {
		const { compressionMode, compact, compactDetailCount } = request;
		const layout = {
			rendering: { compressionMode, compact, compactDetailCount },
			workingSetPaths: [...(request.filters?.working_set_paths ?? [])],
		};
		const fingerprint = digest(artifacts, layout);
		for (const capture of captures) {
			capture.digest = fingerprint;
			capture.versionHint = request.filters?.checkout?.tool_version;
			capture.branchHint = request.filters?.checkout?.branch;
		}
		assembled.set(artifacts, {
			captures,
			layout,
			input: inputDigest(request.context, request.filters),
		});
	} catch {
		// Optional comparisons must not prevent ordinary delivery.
	}
}

// Only a new ledger insertion for the original object can complete a capture.
export function bindRecordedAttempt(
	db: Database,
	metadata: PromptPackAttemptMetadata,
	query: string,
	filters: PackAssemblyRequest["filters"],
	artifacts: PackArtifacts,
) {
	const assembly = assembled.get(artifacts);
	if (!assembly || metadata.source !== "opencode") return;
	try {
		if (inputDigest(query, filters) !== assembly.input) return;
		const fingerprint = digest(artifacts, assembly.layout);
		for (const capture of assembly.captures) {
			if (
				capture.db === db &&
				capture.attemptId === metadata.attemptId &&
				capture.session === metadata.sourceSessionId &&
				fingerprint === capture.digest
			)
				capture.recorded = true;
		}
	} catch {
		// The ledger write already succeeded. Leave the comparison unavailable.
	}
}

// Checkout hints can contradict independent evidence, never supply it.
export function matchesTaskCapture(
	db: Database,
	attemptId: string,
	session: string,
	version: string,
) {
	const capture = offline.get(db);
	return (
		capture?.recorded === true &&
		capture.attemptId === attemptId &&
		capture.session === session &&
		capture.branchHint === undefined &&
		(capture.versionHint === undefined || capture.versionHint === version)
	);
}

export function matchesCapturedAttempt(
	db: Database,
	attemptId: string,
	baseline: PackArtifacts,
	layout: Layout,
) {
	const capture = offline.get(db);
	return (
		capture?.recorded === true &&
		capture.attemptId === attemptId &&
		capture.digest === digest(baseline, layout)
	);
}
