import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { isComparisonPilotStore } from "./learning-pilot-store.js";
import { createRecallSupervisor } from "./learning-recall-supervisor.js";
import type { MemoryStore } from "./store.js";

type Supervisor = Awaited<ReturnType<typeof createRecallSupervisor>>;

/** The disposable host owns the private recording channel. Never mount it on the Viewer. */
export async function createSupervisedClient(
	store: MemoryStore,
	root: string,
	signal: AbortSignal,
	options: {
		workflow?: Parameters<typeof createRecallSupervisor>[3];
		suppression?: AbortSignal;
	} = {},
) {
	if (!isComparisonPilotStore(store)) throw new Error("Expected a disposable learning store");
	signal.throwIfAborted();
	const supervisor = await createRecallSupervisor(store, root, signal, options.workflow, {
		suppression: options.suppression,
	});
	signal.throwIfAborted();
	let pending:
		| {
				session: string;
				ticket: string;
				turn: NonNullable<ReturnType<Supervisor["select"]>>;
		  }
		| undefined;
	signal.addEventListener(
		"abort",
		() => {
			pending = undefined;
		},
		{ once: true },
	);

	function redeem(session: string, ticket: unknown, digest: unknown) {
		if (!pending || pending.session !== session || pending.ticket !== ticket) return {};
		const { turn } = pending;
		pending = undefined;
		const text = turn.release(typeof digest === "string" ? digest : undefined);
		return text ? { text } : {};
	}

	function exchange(
		session: string,
		headers: IncomingHttpHeaders,
	): { ticket?: string; text?: string } {
		if (!session || signal.aborted || headers["x-recall-directory"] !== root) return {};
		const ticket = headers["x-recall-ticket"];
		const digest = headers["x-recall-ordinary"];
		if (ticket !== undefined) return redeem(session, ticket, digest);
		if (digest !== undefined) return {};
		// A new selection retires any abandoned ticket, even if this pack is ordinary.
		pending = undefined;
		const turn = supervisor.select(session);
		if (!turn) return {};
		pending = { session, ticket: randomUUID(), turn };
		return { ticket: pending.ticket };
	}
	return {
		viewer: { supervisedRecall: supervisor.snapshot, refreshRecall: supervisor.refresh },
		exchange,
		diagnostics: supervisor.diagnostics,
	};
}
