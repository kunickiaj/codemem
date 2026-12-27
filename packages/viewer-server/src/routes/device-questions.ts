import { answerDeviceQuestion, listDeviceQuestions, type MemoryStore } from "@codemem/core";
import { Hono } from "hono";
import { z } from "zod";
import { parseJsonObjectBody } from "../helpers.js";
import { listensOnThisMachineOnly, type ViewerAuthorityOptions } from "../viewer-authority.js";

const MAX_ANSWER_BYTES = 1_024;
const answerRequest = z.object({ revision: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

/**
 * What only a person can answer about a paired device. Reading lists the open questions, and an
 * answer is the revision of the question that the page showed, so it is refused when the key, the
 * pairing or the assignment changed since.
 *
 * Only a Viewer that is known to listen on this machine alone stores answers. That check is separate
 * from the network admin guard, so CODEMEM_VIEWER_ALLOW_NETWORK_ADMIN can't open it.
 */
export function deviceQuestionRoutes(
	getStore: () => MemoryStore,
	authority: ViewerAuthorityOptions | undefined,
) {
	return new Hono()
		.get("/api/sync/devices/questions", (c) => {
			const store = getStore();
			const items = listDeviceQuestions(store.db, store.actorId).map((question) => ({
				kind: question.kind,
				device_id: question.deviceId,
				name: question.name,
				fingerprint: question.fingerprint,
				earlier_fingerprints: question.earlierFingerprints,
				assigned: question.assigned,
				revision: question.revision,
			}));
			return c.json({ items });
		})
		.post("/api/sync/devices/questions", async (c) => {
			if (!listensOnThisMachineOnly(authority))
				return c.json({ error: "local_viewer_required" }, 403);
			const body = await parseJsonObjectBody(c, MAX_ANSWER_BYTES);
			if (body instanceof Response) return body;
			const parsed = answerRequest.safeParse(body);
			if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
			const store = getStore();
			const stored = answerDeviceQuestion(store.db, parsed.data.revision, store.actorId);
			return stored ? c.json({ ok: true }) : c.json({ error: "device_changed" }, 409);
		});
}
