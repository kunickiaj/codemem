/**
 * Choosing which copy of a memory this device uses, for the Feed and Devices.
 *
 * Core decides what may be chosen and what a person has to see first. These routes only pass it on.
 * Comparing gives out full texts, so it has the limit of the two that store something: they work only
 * in a Viewer that is known to listen on this machine alone, whatever
 * CODEMEM_VIEWER_ALLOW_NETWORK_ADMIN says. Elsewhere Devices names the command instead.
 */
import {
	type CopyChoiceResult,
	chooseCopy,
	compareCopies,
	type MemoryStore,
	memoriesWaitingForAccess,
	newestSetAsideCopies,
	type OtherCopies,
	readDeviceCopyChoices,
	readOtherCopies,
	type ShowCopyResult,
	showCopyAgain,
} from "@codemem/core";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { parseJsonObjectBody } from "../helpers.js";
import { listensOnThisMachineOnly, type ViewerAuthorityOptions } from "../viewer-authority.js";
import { isSqliteBusy } from "./local-copy-removal.js";

const MAX_BODY_BYTES = 1_024;
/** As many as Devices lists of the changes that wait for one cause. */
const MAX_LISTED = 10;

const memory_id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const showRequest = z.object({ memory_id }).strict();
const useRequest = z.object({ memory_id, shown: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

/**
 * The memories on a Feed page that have another copy to choose. Empty where nothing can be chosen. One
 * with a change that would still wait after the choice follows once the access is known again.
 */
export function memoriesWithOtherCopies(
	store: MemoryStore,
	page: ReadonlyArray<Record<string, unknown>>,
	authority: ViewerAuthorityOptions | undefined,
): ReadonlySet<number> {
	if (!listensOnThisMachineOnly(authority)) return new Set();
	const copies = readOtherCopies(
		store,
		page.map(({ id }) => Number(id)),
	);
	if (copies.size === 0) return new Set();
	const { db, deviceId } = store;
	const visibleScopeIds = () => store.visibleScopeIds();
	const waiting = memoriesWaitingForAccess(db, { visibleScopeIds, deviceId });
	const isOffered = ({ key, usable, undecided }: OtherCopies) =>
		usable && !(undecided && waiting.has(key));
	return new Set([...copies].filter(([, other]) => isOffered(other)).map(([id]) => id));
}

type Refused = Exclude<CopyChoiceResult["status"], "chosen"> | "not_set_aside";

/** What the dialog showed is out of date for every refusal but the first. */
const refuse = (c: Context, status: Refused) =>
	c.json({ error: status }, status === "not_found" ? 404 : 409);

export function copyChoiceRoutes(
	getStore: () => MemoryStore,
	authority: ViewerAuthorityOptions | undefined,
) {
	const app = new Hono();
	const isAllowed = () => listensOnThisMachineOnly(authority);
	const localOnly = (c: Context) => c.json({ error: "local_viewer_required" }, 403);

	app.get("/api/memories/copies", (c) => {
		c.header("Cache-Control", "no-store");
		if (!isAllowed()) return localOnly(c);
		const asked = c.req.query("memory_id") ?? "";
		const id = memory_id.safeParse(/^[1-9]\d*$/.test(asked) ? Number(asked) : null);
		if (!id.success) return c.json({ error: "invalid_request" }, 400);
		const compared = compareCopies(getStore(), id.data);
		return compared.status === "not_found" ? refuse(c, "not_found") : c.json(compared);
	});

	app.get("/api/sync/devices/copies", (c) => {
		c.header("Cache-Control", "no-store");
		const store = getStore();
		const canChoose = isAllowed();
		return c.json({
			can_choose: canChoose,
			devices: readDeviceCopyChoices(store, MAX_LISTED),
			// The Feed doesn't show these copies any more, so other computers don't learn of them here.
			not_used: canChoose ? newestSetAsideCopies(store, MAX_LISTED) : { copies: [], total: 0 },
		});
	});

	/** Reads the request, runs it, and says when another process keeps the store busy. */
	async function change<T>(
		c: Context,
		request: z.ZodType<T>,
		run: (body: T) => CopyChoiceResult | ShowCopyResult,
	): Promise<Response> {
		c.header("Cache-Control", "no-store");
		if (!isAllowed()) return localOnly(c);
		const body = await parseJsonObjectBody(c, MAX_BODY_BYTES);
		if (body instanceof Response) return body;
		const parsed = request.safeParse(body);
		if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
		try {
			const result = run(parsed.data);
			if (result.status === "chosen" || result.status === "shown") return c.json(result);
			return refuse(c, result.status);
		} catch (error) {
			if (isSqliteBusy(error)) return c.json({ error: "busy" }, 503);
			return c.json({ error: "not_saved" }, 500);
		}
	}

	app.post("/api/memories/copies/use", (c) =>
		change(c, useRequest, ({ memory_id: keepId, shown }) =>
			chooseCopy(getStore(), { keepId, shown, now: new Date().toISOString() }),
		),
	);
	app.post("/api/memories/copies/show", (c) =>
		change(c, showRequest, (body) => showCopyAgain(getStore(), body.memory_id)),
	);
	return app;
}
