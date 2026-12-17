import { randomUUID } from "node:crypto";
import type { MemoryStore } from "@codemem/core";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { type ViewerAuthorityOptions, viewerListenerReach } from "../viewer-authority.js";
import { readAccountBody } from "./account-operations.js";
import {
	type BindingObserver,
	type ComparisonObserver,
	checkoutAttempts,
} from "./checkout-attempts.js";
import { validateViewerTarget } from "./target-validation.js";

const path = z.string().min(1).max(4096);
const setup = z
	.object({ kind: z.literal("setup"), directory: path, root: path, canonical: path })
	.strict();
const command = z
	.object({
		kind: z.enum(["prepare", "read", "invalidate", "stop"]),
		id: z.string().uuid(),
		seq: z.number().int().positive().safe(),
		sessionID: z.string().min(1).max(512).regex(/\S/).optional(),
	})
	.strict();
type Session = { directory: string; sessionID: string };
type Shadow = {
	warm(input: { directory: string; signal: AbortSignal }): Promise<void>;
	manager: {
		stop(): void;
		prepare(session: Session): Promise<void> | undefined;
		invalidate(id: string): void;
		read(session: Session): unknown;
	};
};
export type CheckoutShadowOptions = {
	signal: AbortSignal;
	create(store: MemoryStore, location: Omit<z.infer<typeof setup>, "kind">): Shadow | undefined;
	sample(session: Session, facts: unknown, attemptId?: string): void;
	onBound?: BindingObserver;
	onComparison?: ComparisonObserver;
};

type Lease = {
	id: string;
	seq: number;
	store: MemoryStore;
	directory: string;
	shadow: Shadow;
	attempts: ReturnType<typeof checkoutAttempts>;
	timer: NodeJS.Timeout;
	lifetime: AbortController;
	unsubscribe: () => void;
};

function sessionCommand(
	active: Lease,
	event: z.infer<typeof command>,
	options: CheckoutShadowOptions,
) {
	if (!event.sessionID) return false;
	const session = { directory: active.directory, sessionID: event.sessionID };
	const { manager } = active.shadow;
	if (event.kind === "read") {
		const facts = manager.read(session);
		const attemptId = active.attempts.sample(session.sessionID, facts);
		if (attemptId) options.sample(session, facts, attemptId);
		else options.sample(session, facts);
	}
	if (event.kind === "invalidate") {
		active.attempts.invalidate(session.sessionID);
		manager.invalidate(session.sessionID);
	}
	if (event.kind === "prepare") {
		const retireTurn = active.attempts.prepare(session.sessionID);
		if (!retireTurn) return true;
		void manager.prepare(session)?.catch(() => {
			if (retireTurn()) manager.invalidate(session.sessionID);
		});
	}
	return true;
}

function dispose(lease: Lease) {
	clearTimeout(lease.timer);
	lease.unsubscribe();
	lease.attempts.clear();
	lease.lifetime.abort();
	lease.shadow.manager.stop();
}

// One checkout per evaluation listener. A lost stop cannot keep an orphan
// alive beyond the evidence lifetime or attach a later client to its sessions.
function checkoutLease(options: CheckoutShadowOptions, current: (store: MemoryStore) => boolean) {
	let active: Lease | undefined;
	function stop() {
		const lease = active;
		if (!lease) return;
		active = undefined;
		dispose(lease);
	}
	options.signal.addEventListener("abort", stop, { once: true });
	function start(store: MemoryStore, { directory, root, canonical }: z.infer<typeof setup>) {
		if (active || options.signal.aborted) return;
		const shadow = options.create(store, { directory, root, canonical });
		if (!shadow) return;
		const id = randomUUID();
		const lifetime = new AbortController();
		const retire = () => {
			if (active?.id === id) stop();
		};
		active = {
			id,
			seq: 0,
			store,
			directory,
			shadow,
			attempts: checkoutAttempts(
				store,
				{ directory, root },
				(sessionID) => {
					if (current(store)) return shadow.manager.read({ directory, sessionID });
					retire();
				},
				options.onBound,
				options.onComparison,
			),
			lifetime,
			timer: setTimeout(retire, 60000).unref(),
			unsubscribe: store.onIdentityChanged(retire),
		};
		void shadow.warm({ directory, signal: lifetime.signal }).catch(retire);
		return id;
	}
	function dispatch(event: z.infer<typeof command>) {
		if (!active || active.id !== event.id) return false;
		if (event.seq !== active.seq + 1) {
			stop();
			return false;
		}
		active.seq = event.seq;
		if (event.kind === "stop") {
			stop();
			return true;
		}
		return sessionCommand(active, event, options);
	}
	function checkOwner(store: MemoryStore) {
		if (active && active.store !== store) stop();
	}
	return { start, dispatch, stop, checkOwner, snapshot: () => active?.attempts.snapshot() };
}

async function readEvent(request: Request) {
	const payload = await readAccountBody(
		request,
		["db_path", "identity_target", "event"],
		[],
		16384,
	);
	if (!payload || request.signal.aborted) return;
	const event = z.union([setup, command]).safeParse(payload.event);
	if (event.success) return { payload, event: event.data };
}

function applyEvent(
	c: Context,
	lease: ReturnType<typeof checkoutLease>,
	store: MemoryStore,
	{ event, payload }: NonNullable<Awaited<ReturnType<typeof readEvent>>>,
) {
	const target = validateViewerTarget(store, payload, {
		requireCurrentIdentity: true,
		requirePairedTargets: true,
	});
	if (!target.ok) return c.body(null, target.status);
	if (event.kind === "setup") {
		const id = lease.start(store, event);
		return id ? c.json({ id }) : c.body(null, 409);
	}
	return c.body(null, lease.dispatch(event) ? 204 : 409);
}

/** Evaluation only. No default viewer registration. */
export function checkoutShadowRoutes(
	getStore: () => MemoryStore,
	authority: ViewerAuthorityOptions,
	options: CheckoutShadowOptions,
) {
	const local = () =>
		viewerListenerReach(authority, { requireBoundAddress: true }) === "this_machine";
	const lease = checkoutLease(
		options,
		(store) => local() && getStore() === store && store.hasCurrentIdentity(),
	);
	function owner() {
		if (!local()) {
			lease.stop();
			return { status: 403 } as const;
		}
		if (options.signal.aborted) return { status: 409 } as const;
		const store = getStore();
		lease.checkOwner(store);
		if (!store.hasCurrentIdentity()) {
			lease.stop();
			return { status: 409 } as const;
		}
		return { store, generation: store.identityChangeCount() };
	}
	const app = new Hono().post("/api/checkout-shadow", async (c) => {
		try {
			const before = owner();
			if (before.status) return c.body(null, before.status);
			const signal = AbortSignal.any([options.signal, c.req.raw.signal]);
			const input = await readEvent(new Request(c.req.raw, { signal }));
			const after = owner();
			if (after.status) return c.body(null, after.status);
			if (!input) return c.body(null, 400);
			const { store } = after;
			if (store !== before.store || before.generation !== after.generation)
				return c.body(null, 409);
			return applyEvent(c, lease, store, input);
		} catch {
			lease.stop();
			return c.body(null, 409);
		}
	});
	return { app, snapshot: lease.snapshot };
}
