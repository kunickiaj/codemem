import type { reviewLearning } from "@codemem/core";
import { Hono } from "hono";
import { z } from "zod";
import { type ViewerAuthorityOptions, viewerListenerReach } from "../viewer-authority.js";
import { readSizedAccountBody } from "./account-operations.js";

const handle = z.string().regex(/^[a-f0-9]{64}$/);
const label = z
	.string()
	.min(1)
	.max(256)
	.refine((value) => value === value.trim() && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value));
const scope = z
	.strictObject({
		taskKey: label.optional(),
		branch: label.optional(),
		tool: label.optional(),
		toolVersion: label.optional(),
		environment: label.optional(),
	})
	.refine((value) => Object.keys(value).length > 0);
const decision = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("approve") }),
	z.strictObject({ action: z.literal("dismiss") }),
	z.strictObject({ action: z.literal("undo") }),
	z.strictObject({ action: z.literal("snooze"), snoozeUntilMs: z.number().int().positive() }),
	z.strictObject({ action: z.literal("narrow"), scope }),
	z.strictObject({ action: z.literal("correct"), correction: label }),
]);
const passage = {
	memoryId: z.number().int().positive(),
	conditions: z.strictObject({
		taskKey: label,
		tool: label,
		toolVersion: label,
		branch: label.optional(),
		environment: label.optional(),
	}),
	change: z.discriminatedUnion("action", [
		z.strictObject({
			action: z.literal("suppress"),
			position: z.literal("trailing").optional(),
			remove: z
				.string()
				.min(1)
				.max(4096)
				.refine((value) => !!value.trim() && !/[\0\p{Cs}]/u.test(value)),
		}),
		z.strictObject({ action: z.literal("undo"), position: z.literal("trailing").optional() }),
	]),
};
const source = {
	memoryId: passage.memoryId,
	conditions: passage.conditions,
	sourceKind: z.enum(["correction", "explicit_request"]),
	excerpt: z
		.string()
		.max(4096)
		.refine((value) => !!value.trim() && !/[\0\p{Cs}]/u.test(value)),
	validUntil: z.iso.datetime({ precision: 3 }).nullable(),
};
const operation = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("rateComparison"),
		id: handle,
		token: handle,
		rating: z.enum(["accurate", "inaccurate", "unsure", "undo"]),
	}),
	z.strictObject({
		kind: z.literal("listStanding"),
		binding: handle,
		after: z.tuple([handle, passage.memoryId]).optional(),
	}),
	z.strictObject({ kind: z.literal("previewStanding"), memoryId: passage.memoryId }),
	z.strictObject({
		kind: z.literal("confirmStanding"),
		memoryId: passage.memoryId,
		action: z.enum(["standing_project", "withdraw"]),
		previewToken: handle,
	}),
	z.strictObject({ kind: z.literal("previewSource"), ...source }),
	z.strictObject({
		kind: z.literal("confirmSource"),
		...source,
		memoryRev: z.number().int().nonnegative(),
		validFrom: z.iso.datetime({ precision: 3 }),
		requestKey: z.uuid(),
		previewToken: handle,
	}),
	z.strictObject({ kind: z.literal("previewReplacement"), replacement: handle, original: handle }),
	z.strictObject({
		kind: z.literal("confirmReplacement"),
		replacement: handle,
		original: handle,
		action: z.enum(["replace", "withdraw"]),
		previewToken: handle,
	}),
	z.strictObject({ kind: z.literal("previewPassage"), ...passage }),
	z.strictObject({
		kind: z.literal("confirmPassage"),
		...passage,
		memoryRev: z.number().int().nonnegative(),
		previewToken: handle,
	}),
	z.strictObject({ kind: z.literal("list"), after: handle.optional() }),
	z.strictObject({
		kind: z.literal("preview"),
		displayRevision: handle,
		expectedVersion: z.number().int().nonnegative(),
	}),
	z.strictObject({ kind: z.literal("detail"), displayRevision: handle }),
	z.strictObject({
		kind: z.literal("decide"),
		displayRevision: handle,
		expectedVersion: z.number().int().nonnegative(),
		requestToken: handle,
		approvalToken: handle.optional(),
		decision,
	}),
]);
// The request byte limit bounds Git paths and remote URLs without truncating stored identities.
const repositoryIdentity = z
	.string()
	.refine((value) => value.trim().length > 0 && !/[\0\p{Cs}]/u.test(value));
const historySnapshot = { binding: handle, anchor: z.uuid(), token: handle };
const turn = {
	sessionId: z.string().regex(/^[a-zA-Z0-9_-]{1,512}$/),
	messageId: z.string().regex(/^[a-zA-Z0-9_-]{1,512}$/),
};
const requestSchema = z.union([
	z.strictObject({ repositoryIdentity, operation }),
	z.strictObject({
		operation: z.discriminatedUnion("kind", [
			z.strictObject({ kind: z.literal("preferences") }),
			z.strictObject({
				kind: z.literal("projectActivity"),
				repositories: z.array(repositoryIdentity).min(1).max(32),
			}),
			z.strictObject({ kind: z.literal("trainingPreferences") }),
			z.strictObject({ kind: z.literal("trainingHistory"), before: z.uuid().optional() }),
			z.strictObject({ kind: z.literal("undoTraining"), ...historySnapshot, target: z.uuid() }),
			z.strictObject({ kind: z.literal("eraseTraining"), ...historySnapshot }),
			z.strictObject({ kind: z.literal("eraseAllTraining"), binding: handle }),
			z.strictObject({
				kind: z.literal("setTraining"),
				binding: handle,
				enabled: z.boolean(),
				mode: z.enum(["off", "on_demand", "active", "intensive"]).optional(),
			}),
			z.strictObject({ kind: z.literal("listTurn"), ...turn, sampleBinding: handle.optional() }),
			z.strictObject({
				kind: z.literal("rateTurn"),
				...turn,
				target: z.uuid(),
				version: z.number().int().nonnegative(),
				action: z.enum([
					"useful",
					"irrelevant",
					"wrong",
					"outdated",
					"incorrect_replacement",
					"missing",
					"skip",
					"undo",
				]),
				correction: z
					.string()
					.max(2000)
					.refine((value) => !!value.trim() && !/[\0\p{Cs}]/u.test(value))
					.optional(),
			}),
			z.strictObject({
				kind: z.literal("setCorrections"),
				binding: handle,
				enabled: z.boolean(),
			}),
			z.strictObject({
				kind: z.literal("setComparisonLimit"),
				binding: handle,
				limit: z.number().int().min(0).max(10000),
			}),
			z.strictObject({
				kind: z.literal("setAdaptive"),
				binding: handle,
				enabled: z.boolean(),
				consent: handle.optional(),
			}),
			z.strictObject({
				kind: z.literal("setPreference"),
				ownerBinding: handle,
				channel: z.enum(["question", "notice", "digest"]),
				enabled: z.boolean(),
			}),
		]),
	}),
]);
export type LearningRequest = z.infer<typeof requestSchema>;

async function readLearningRequest(request: Request): Promise<LearningRequest | null> {
	if (request.url.includes("?")) return null;
	// A JSON escape can take six bytes per code unit. Allow for the 4096-unit
	// passage, five 256-unit labels, the repository identity and confirmation.
	const payload = await readSizedAccountBody(
		request,
		["operation"],
		["repositoryIdentity"],
		40 * 1024,
	);
	if (!payload) return null;
	const parsed = requestSchema.safeParse(payload.body);
	if (!parsed.success) return null;
	const { kind } = parsed.data.operation;
	if (
		payload.byteLength > 8192 &&
		!["previewPassage", "confirmPassage", "previewSource", "confirmSource", "rateTurn"].includes(
			kind,
		)
	)
		return null;
	return parsed.data;
}

// Older plugins validate RPC results with additionalProperties: false.
function compatibleResult(
	result: NonNullable<ReturnType<typeof reviewLearning>>,
	request: Request,
) {
	if (!("targets" in result) || request.headers.get("X-Codemem-Turn-Empty") === "1") return result;
	return { ...result, targets: result.targets.map(({ empty: _empty, ...target }) => target) };
}

/** Mount only behind createAccountGuard. The service checks ownership and evidence after body I/O. */
export function accountLearningRoutes(
	authority: ViewerAuthorityOptions,
	dispatch: (
		request: LearningRequest,
		lease?: string,
	) => Awaited<ReturnType<typeof reviewLearning>>,
): Hono {
	const isLocal = () =>
		viewerListenerReach(authority, { requireBoundAddress: true }) === "this_machine";
	return new Hono().post("/api/account/learning", async (c) => {
		const request = c.req.raw;
		if (!isLocal()) return c.json({ error: "account_local_viewer_required" }, 403);
		const parsed = await readLearningRequest(request);
		if (!parsed || request.signal.aborted)
			return c.json({ error: "invalid_learning_request" }, 400);
		if (!isLocal()) return c.json({ error: "account_local_viewer_required" }, 403);
		try {
			const lease = c.req.header("X-Codemem-Checkout-Lease");
			const result = lease === undefined ? dispatch(parsed) : dispatch(parsed, lease);
			// Don't distinguish an unknown revision from one that is no longer eligible.
			if (!result) return c.json({ error: "learning_review_unavailable" }, 409);
			return c.json(compatibleResult(result, request));
		} catch {
			return c.json({ error: "learning_review_failed" }, 500);
		}
	});
}
