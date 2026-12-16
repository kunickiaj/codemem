import type { Database } from "better-sqlite3";
import type { LearningResolverContext } from "./learning-resolver.js";

export type CorrectionScope = Omit<LearningResolverContext, "at" | "projectKey">;
export interface PassageCorrection {
	position?: "trailing";
	memoryId: number;
	memoryRev: number;
	conditions: CorrectionScope;
	remove: string;
	retain: string;
	action: "suppress" | "undo";
}

export function correctionDimensions(scope: CorrectionScope) {
	const { taskKey, tool, toolVersion, branch = null, environment = null } = scope;
	if (!taskKey || !tool || !toolVersion) return null;
	const values = [taskKey, tool, toolVersion, branch, environment];
	for (const value of values) {
		if (value === null) continue;
		if (typeof value !== "string" || !value || value.trim() !== value || value.includes("\0"))
			return null;
	}
	return values;
}

// The offset always points at the second passage. Keep the original signed
// shape for openings. Older readers reject the distinct trailing proof.
type Decision = { start: number; generation: number; active: number; position?: "trailing" };
type Binding = { id: number; scope: string; sign: (decision: Decision) => string };
const unavailable = "learning_correction_unavailable";

export function readPassageDecision(db: Database, binding: Binding): Decision | null {
	const row = db
		.prepare<[number, string], Decision & { proof: string }>(`
		SELECT retain_start AS start, generation, active, proof FROM project_learning_corrections
		WHERE memory_id = ? AND scope_key = ?`)
		.get(binding.id, binding.scope);
	if (!row) return null;
	const { start, generation, active } = row;
	const decision = { start, generation, active };
	if (binding.sign(decision) === row.proof) return decision;
	const trailing = { ...decision, position: "trailing" as const };
	if (binding.sign(trailing) !== row.proof) throw new Error(unavailable);
	return trailing;
}

export function nextPassageDecision(db: Database, binding: Binding, request: PassageCorrection) {
	const previous = readPassageDecision(db, binding);
	const start = (request.position === "trailing" ? request.retain : request.remove).length + 1;
	const active = Number(request.action === "suppress");
	const generation = (previous?.generation ?? 0) + 1;
	if (
		!Number.isSafeInteger(generation) ||
		(previous?.active ?? 0) === active ||
		(!active && (previous?.start !== start || previous.position !== request.position))
	)
		throw new Error(unavailable);
	const decision: Decision = { start, generation, active };
	if (request.position === "trailing") decision.position = "trailing";
	return decision;
}

export function writePassageDecision(db: Database, binding: Binding, decision: Decision) {
	// Keep the withdrawn generation so a pre-undo preview cannot reactivate it.
	const result = db
		.prepare(`INSERT INTO project_learning_corrections
		(memory_id,scope_key,retain_start,generation,active,proof) VALUES (?,?,?,?,?,?)
		ON CONFLICT(memory_id,scope_key) DO UPDATE SET retain_start=excluded.retain_start,
		generation=excluded.generation, active=excluded.active, proof=excluded.proof
		WHERE generation=excluded.generation-1`)
		.run(
			binding.id,
			binding.scope,
			decision.start,
			decision.generation,
			decision.active,
			binding.sign(decision),
		);
	if (result.changes !== 1) throw new Error(unavailable);
}
