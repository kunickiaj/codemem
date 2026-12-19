import { AccountRequestError, requestLearning } from "./account";

export const ratingLabels = {
	useful: "Useful",
	irrelevant: "Irrelevant",
	wrong: "Wrong",
	outdated: "Outdated",
	incorrect_replacement: "Incorrect replacement",
	missing: "Something was missing",
};
type Snapshot = { anchor: string; token: string };
export type TrainingAttempt = Snapshot & {
	startedAt: string;
	active: boolean;
	ratings: { target: string; rating: keyof typeof ratingLabels }[];
};
export type TrainingPage = {
	before?: string;
	enabled: boolean;
	binding: string;
	attempts: TrainingAttempt[];
	next: string | null;
};
export type TrainingRequest = {
	operation:
		| { kind: "trainingHistory"; before?: string }
		| { kind: "setTraining"; enabled: boolean; binding: string }
		| ({ kind: "undoTraining"; target: string; binding: string } & Snapshot)
		| ({ kind: "eraseTraining"; binding: string } & Snapshot);
};

const handle = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const id = (value: unknown) => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
function validAttempt(row: TrainingAttempt) {
	return (
		id(row?.anchor) &&
		handle(row.token) &&
		typeof row.active === "boolean" &&
		typeof row.startedAt === "string" &&
		Number.isFinite(Date.parse(row.startedAt)) &&
		Array.isArray(row.ratings) &&
		row.ratings.every((r) => id(r?.target) && Object.hasOwn(ratingLabels, r.rating))
	);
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
			binding?: string;
		};
		if (operation.kind === "setTraining") {
			if (
				saved?.enabled !== operation.enabled ||
				!handle(saved.binding) ||
				saved.binding === operation.binding
			)
				throw invalid();
		} else if (saved?.saved !== true) throw invalid();
	}
	const read =
		operation.kind === "trainingHistory" ? operation : { kind: "trainingHistory" as const, before };
	const page = (await requestLearning({ operation: read }, signal)) as TrainingPage;
	if (
		!handle(page?.binding) ||
		typeof page.enabled !== "boolean" ||
		!(page.next === null || id(page.next)) ||
		!Array.isArray(page.attempts) ||
		page.attempts.length > 20 ||
		!page.attempts.every(validAttempt)
	)
		throw invalid();
	return { ...page, before: read.before };
}
