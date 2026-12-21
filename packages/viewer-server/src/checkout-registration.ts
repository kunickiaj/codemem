import { createCheckoutSessions, type MemoryStore } from "@codemem/core";
import { z } from "zod";
import { validateViewerTarget } from "./routes/target-validation.js";

const path = z.string().min(1).max(4096);
const setup = z.strictObject({
	db_path: path,
	identity_target: z.record(z.string(), z.unknown()),
	sessionID: z.string().regex(/^[a-zA-Z0-9_-]{1,512}$/),
	root: path,
	canonical: path,
	directory: path,
});
const revoke = z.strictObject({ revoke: z.uuid() });

export interface ViewerRegistrations {
	receive(bytes: Buffer, request?: AbortSignal): Promise<string | undefined>;
	publish(path: string): void;
	address(owner: MemoryStore): string | undefined;
	read: ReturnType<typeof createCheckoutSessions>["read"];
}

/** The CLI accepts these messages only through its same-account socket. */
export function createViewerRegistrations(
	store: MemoryStore,
	signal: AbortSignal,
): ViewerRegistrations {
	const sessions = createCheckoutSessions(store, signal);
	let address: string | undefined;
	async function receive(bytes: Buffer, request?: AbortSignal) {
		if (signal.aborted || bytes.length > 16384) return;
		const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
		const stop = revoke.safeParse(body);
		if (stop.success) {
			sessions.revoke(stop.data.revoke);
			return;
		}
		const parsed = setup.safeParse(body);
		if (!parsed.success) return;
		const target = validateViewerTarget(store, parsed.data, {
			requireCurrentIdentity: true,
			requirePairedTargets: true,
		});
		if (!target.ok) return;
		return sessions.register(parsed.data, request);
	}
	return {
		receive,
		publish(path: string) {
			address = path;
		},
		address: (owner: MemoryStore) => (!signal.aborted && owner === store ? address : undefined),
		read: sessions.read,
	};
}
