import type { reviewLearning } from "@codemem/core";
import { Hono } from "hono";
import { z } from "zod";
import { type ViewerAuthorityOptions, viewerListenerReach } from "../viewer-authority.js";
import { readAccountBody } from "./account-operations.js";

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
const operation = z.discriminatedUnion("kind", [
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
const requestSchema = z.union([
	z.strictObject({ repositoryIdentity, operation }),
	z.strictObject({
		operation: z.discriminatedUnion("kind", [
			z.strictObject({ kind: z.literal("preferences") }),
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

/** Mount only behind createAccountGuard. The service checks ownership and evidence after body I/O. */
export function accountLearningRoutes(
	authority: ViewerAuthorityOptions,
	dispatch: (request: LearningRequest) => Awaited<ReturnType<typeof reviewLearning>>,
): Hono {
	const isLocal = () =>
		viewerListenerReach(authority, { requireBoundAddress: true }) === "this_machine";
	return new Hono().post("/api/account/learning", async (c) => {
		const request = c.req.raw;
		if (!isLocal()) return c.json({ error: "account_local_viewer_required" }, 403);
		if (request.url.includes("?")) return c.json({ error: "invalid_learning_request" }, 400);
		const body = await readAccountBody(request, ["operation"], ["repositoryIdentity"], 8192);
		const parsed = requestSchema.safeParse(body);
		if (!parsed.success || request.signal.aborted)
			return c.json({ error: "invalid_learning_request" }, 400);
		if (!isLocal()) return c.json({ error: "account_local_viewer_required" }, 403);
		try {
			const result = dispatch(parsed.data);
			// Don't distinguish an unknown revision from one that is no longer eligible.
			if (!result) return c.json({ error: "learning_review_unavailable" }, 409);
			return c.json(result);
		} catch {
			return c.json({ error: "learning_review_failed" }, 500);
		}
	});
}
