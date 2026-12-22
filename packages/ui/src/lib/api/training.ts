import { AccountRequestError, requestLearning } from "./account";

export const ratingLabels = {
	useful: "Helpful",
	irrelevant: "Not helpful",
	wrong: "Wrong",
	outdated: "Outdated",
	incorrect_replacement: "Incorrect replacement",
	missing: "Something was missing",
};
type Snapshot = { anchor: string; token: string };
export type TrainingAttempt = Snapshot & {
	startedAt: string;
	active: boolean;
	/** `memory` is the title, or null when the reader can't open it now. Absent for a whole turn. */
	ratings: { target: string; rating: keyof typeof ratingLabels; memory?: string | null }[];
};
export const trainingModes = { on_demand: "On demand", active: "Active", intensive: "Intensive" };
type TrainingMode = keyof typeof trainingModes | "off";
export type TrainingPage = {
	mode?: TrainingMode;
	before?: string;
	enabled: boolean;
	binding: string;
	attempts: TrainingAttempt[];
	next: string | null;
};
export type TrainingRequest = {
	operation:
		| { kind: "trainingHistory"; before?: string }
		| { kind: "setTraining"; enabled: boolean; binding: string; mode?: TrainingMode }
		| ({ kind: "undoTraining"; target: string; binding: string } & Snapshot)
		| ({ kind: "eraseTraining"; binding: string } & Snapshot)
		| { kind: "eraseAllTraining"; binding: string };
};

const handle = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const id = (value: unknown) => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
function validRating(row: TrainingAttempt["ratings"][number]) {
	return (
		id(row?.target) &&
		Object.hasOwn(ratingLabels, row.rating) &&
		(row.memory == null || typeof row.memory === "string")
	);
}

function validAttempt(row: TrainingAttempt) {
	return (
		id(row?.anchor) &&
		handle(row.token) &&
		typeof row.active === "boolean" &&
		typeof row.startedAt === "string" &&
		Number.isFinite(Date.parse(row.startedAt)) &&
		Array.isArray(row.ratings) &&
		row.ratings.every(validRating)
	);
}

function validMode({ enabled, mode }: TrainingPage) {
	if (mode === undefined) return true;
	return enabled ? Object.hasOwn(trainingModes, mode) : mode === "off";
}

export async function trainingPage(
	operation: TrainingRequest["operation"],
	signal: AbortSignal,
	before?: string,
) {
	const invalid = () => new AccountRequestError(0, "invalid_response");
	if (operation.kind !== "trainingHistory") {
		const saved = (await requestLearning({ operation }, signal)) as {
			saved?: boolean;
			enabled?: boolean;
			mode?: TrainingMode;
			binding?: string;
		};
		if (operation.kind === "setTraining") {
			if (
				saved?.enabled !== operation.enabled ||
				(operation.mode !== undefined && saved.mode !== operation.mode) ||
				!handle(saved.binding) ||
				saved.binding === operation.binding
			)
				throw invalid();
		} else if (saved?.saved !== true) throw invalid();
	}
	const cursor = operation.kind === "eraseAllTraining" ? undefined : before;
	const read =
		operation.kind === "trainingHistory"
			? operation
			: { kind: "trainingHistory" as const, before: cursor };
	const page = (await requestLearning({ operation: read }, signal)) as TrainingPage;
	if (
		!handle(page?.binding) ||
		typeof page.enabled !== "boolean" ||
		!validMode(page) ||
		!(page.next === null || id(page.next)) ||
		!Array.isArray(page.attempts) ||
		page.attempts.length > 20 ||
		!page.attempts.every(validAttempt)
	)
		throw invalid();
	return { ...page, before: read.before };
}
