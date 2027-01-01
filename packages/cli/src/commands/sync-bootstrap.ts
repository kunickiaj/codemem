import { setTimeout as sleep } from "node:timers/promises";
import * as p from "@clack/prompts";
import {
	buildBaseUrl,
	buildDirectPeerAuthHeaders,
	DeviceIdentityError,
	devicesReadInSpace,
	ensureDeviceIdentity,
	MemoryStore,
	mergeSpacesFromPeer,
	type PeerSpaceMerge,
	peerPairingChanged,
	peerTransportBlocker,
	peerTransportExecutor,
	type RequestJsonExecutor,
	readPairingInstanceId,
	readPeerFromStart,
	resolveDbPath,
	runSyncPass,
	schema,
	syncProtocolMismatch,
	syncStatusHeaders,
	syncsOverExchange,
} from "@codemem/core";
import { Command, Option } from "commander";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { helpStyle } from "../help-style.js";
import { addDbOption, addJsonOption, emitJsonError, resolveDbOpt } from "../shared-options.js";

export interface SyncBootstrapOptions {
	/** How long a copy waits when the peer asks it to. Set by tests. */
	waitMs?: number;
	peer?: string;
	bootstrapGrant?: string;
	pageSize: string;
	db?: string;
	dbPath?: string;
	keysDir?: string;
	force?: boolean;
	json?: boolean;
}

type Status = Record<string, unknown>;
type AddressResult = { address: string; result: string };
type Peer = typeof schema.syncPeers.$inferSelect;

interface BootstrapContext {
	store: MemoryStore;
	opts: SyncBootstrapOptions;
	peerDeviceId: string;
	deviceId: string;
	keysDir: string | undefined;
	/** The pairing that this run started with, checked again when a page is stored. */
	pairing: Parameters<typeof peerPairingChanged>[1];
	/** One executor for the status and every snapshot page, so status-first holds. */
	execute: RequestJsonExecutor;
}

const PAIRING_CHANGED =
	"The pairing with this device changed during the copy, so the copy stopped. Run the command again.";

function reportError(opts: SyncBootstrapOptions, code: string, message: string, exitCode = 1) {
	if (opts.json) {
		emitJsonError(code, message, exitCode);
		return;
	}
	p.log.error(message);
	process.exitCode = exitCode;
}

/** The pinned peer to bootstrap from, or null after reporting why it can't be used. */
function bootstrapPeer(store: MemoryStore, peerDeviceId: string, opts: SyncBootstrapOptions) {
	const peer = drizzle(store.db)
		.select()
		.from(schema.syncPeers)
		.where(eq(schema.syncPeers.peer_device_id, peerDeviceId))
		.get();
	if (!peer) {
		reportError(opts, "peer_not_found", `Peer ${peerDeviceId} not found in sync_peers.`);
		return null;
	}
	if (!peer.pinned_fingerprint) {
		const message = `Peer ${peerDeviceId} has no pinned fingerprint. Accept it first.`;
		reportError(opts, "peer_not_pinned", message);
		return null;
	}
	return peer;
}

/**
 * Once direct Noise is on, a peer pinned by fingerprint alone can't be
 * reached. Say how to fix it before any request, including a grant's, leaves.
 */
function peerKeyReady(store: MemoryStore, peer: Peer, opts: SyncBootstrapOptions): boolean {
	if (!peerTransportBlocker(store.db, peer.peer_device_id)) return true;
	const label = peer.name || peer.peer_device_id;
	const message = `Peer ${label} has no saved public key, so codemem can't open an encrypted connection to it. On that device, run \`codemem sync pair --payload-only\` and save the output. Then run \`codemem sync pair --accept-file <file>\` here. The payload's public key must match the pinned fingerprint.`;
	reportError(opts, "peer_key_missing", message);
	return false;
}

/** Asks one address for its status. Returns the status or why the address failed. */
async function statusAt(
	context: BootstrapContext,
	peer: Peer,
	baseUrl: string,
): Promise<Status | string> {
	const statusUrl = `${baseUrl}/v1/status`;
	const signed = buildDirectPeerAuthHeaders({
		deviceId: context.deviceId,
		recipientId: context.peerDeviceId,
		dbPath: context.store.dbPath,
		method: "GET",
		url: statusUrl,
		bodyBytes: Buffer.alloc(0),
		bootstrapGrantId: context.opts.bootstrapGrant,
		keysDir: context.keysDir,
	});
	// Without these the peer lists no Spaces.
	const headers = { ...signed, ...syncStatusHeaders() };
	try {
		const [code, payload] = await context.execute("GET", statusUrl, {
			operation: "status",
			headers,
		});
		if (code !== 200 || !payload) return `status ${code}`;
		if (payload.fingerprint !== peer.pinned_fingerprint) return "fingerprint mismatch";
		return syncProtocolMismatch(payload) ?? payload;
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
}

async function findStatus(context: BootstrapContext, peer: Peer, addresses: string[]) {
	const addressResults: AddressResult[] = [];
	for (const address of addresses) {
		const baseUrl = buildBaseUrl(address);
		if (!baseUrl) continue;
		const outcome = await statusAt(context, peer, baseUrl);
		if (typeof outcome === "string") {
			addressResults.push({ address: baseUrl, result: outcome });
			continue;
		}
		addressResults.push({ address: baseUrl, result: "ok" });
		return { status: outcome, baseUrl, addressResults };
	}
	return { status: null, baseUrl: "", addressResults };
}

function reportUnreachable(opts: SyncBootstrapOptions, addressResults: AddressResult[]) {
	const summary = addressResults.map((r) => `${r.address}: ${r.result}`).join("; ");
	const detail = summary
		? `Couldn't reach the peer. Tried: ${summary}`
		: "Couldn't reach the peer.";
	if (opts.json) {
		console.log(JSON.stringify({ ok: false, error: detail, addresses: addressResults }));
	} else {
		p.log.error(detail);
	}
	process.exitCode = 1;
}

const SKIPPED_TEXT = {
	not_available: (peer: string) => `skipped. This device can't copy it from ${peer} now.`,
	sync_ran: () => "not copied completely. A sync kept removing memories while copying.",
	failed: (peer: string) => `not copied completely. The copy from ${peer} failed.`,
} as const;

function spaceLine(space: PeerSpaceMerge, peer: string): string {
	const counts = `${space.applied} added or updated, ${space.removed} removed`;
	if (!space.skipped) return `${space.label}: ${counts}`;
	const text = SKIPPED_TEXT[space.skipped](peer);
	const detail = space.detail ? ` (${space.detail})` : "";
	const reason = `${space.label}: ${text}${detail}`;
	return space.applied || space.removed ? `${reason} Before that: ${counts}.` : reason;
}

/** A Space this device can't copy from the peer is no failure: running again wouldn't help. */
const canRetry = (space: PeerSpaceMerge) =>
	space.skipped === "sync_ran" || space.skipped === "failed";

function totals(spaces: PeerSpaceMerge[]) {
	return {
		applied: spaces.reduce((sum, space) => sum + space.applied, 0),
		deleted: spaces.reduce((sum, space) => sum + space.removed, 0),
		merged: spaces.filter((space) => !space.skipped).length,
		unfinished: spaces.filter(canRetry).length,
	};
}

function summaryText(spaces: PeerSpaceMerge[], peer: string, peerDeviceId: string): string {
	if (!spaces.length)
		return `${peer} has no Space to copy from here. To sync now, run "codemem sync once --peer ${peerDeviceId}".`;
	const { applied, deleted, merged, unfinished } = totals(spaces);
	if (unfinished)
		return `${unfinished} of ${spaces.length} Spaces weren't copied completely. Run the command again.`;
	const counts = `${applied} added or updated, ${deleted} removed`;
	return `Done. ${counts} in ${merged} ${merged === 1 ? "Space" : "Spaces"}.`;
}

function reportMerged(context: BootstrapContext, peer: string, spaces: PeerSpaceMerge[]) {
	const { opts, peerDeviceId } = context;
	const { applied, deleted, unfinished } = totals(spaces);
	const summary = summaryText(spaces, peer, peerDeviceId);
	if (unfinished) process.exitCode = 1;
	if (opts.json) {
		const error = unfinished ? summary : null;
		console.log(JSON.stringify({ ok: !unfinished, applied, deleted, error, spaces }));
		return;
	}
	for (const space of spaces) p.log.step(spaceLine(space, peer));
	p.outro(summary);
}

async function copyFromPeer(
	context: BootstrapContext,
	peer: Peer,
	statusPayload: Status,
	baseUrl: string,
) {
	const { opts, store, peerDeviceId } = context;
	const name = peer.name || peerDeviceId;
	if (!opts.json) {
		p.intro("codemem sync bootstrap");
		p.log.info(copyIntro(name));
	}
	const { spaces, refused } = await mergeSpacesFromPeer(store.db, {
		peerDeviceId,
		deviceId: context.deviceId,
		baseUrl,
		statusPayload,
		requestExecutor: context.execute,
		keysDir: context.keysDir,
		dbPath: store.dbPath,
		scanner: store.scanner,
		bootstrapGrantId: opts.bootstrapGrant,
		pageSize: Math.max(1, Number.parseInt(opts.pageSize, 10) || 2000),
		pinnedFingerprint: context.pairing.pinnedFingerprint,
		pairingInstanceId: context.pairing.pairingInstanceId,
	});
	if (refused) {
		reportError(opts, "peer_refused", refused);
		return;
	}
	if (peerPairingChanged(store.db, context.pairing)) {
		reportError(opts, "bootstrap_failed", PAIRING_CHANGED);
		return;
	}
	reportMerged(context, name, spaces);
}

/** As for a manual sync: a peer that still has more after this many passes waits for the next. */
const PASSES_PER_RUN = 30;

const copyIntro = (name: string) =>
	`Merging ${name}'s memories into this device. Nothing is removed because ${name} lacks it. Newer changes and deletions from ${name} apply.`;

/** The peer takes a limited number of requests a minute, so a large copy waits and goes on. */
const WAIT_MS = 15_000;
const WAITS_PER_RUN = 40;

/** Passes with the peer until one neither says that there is more nor asks this device to wait. */
async function passesWithPeer(
	store: MemoryStore,
	peerDeviceId: string,
	{ keysDir, waitMs = WAIT_MS, onWait }: { keysDir?: string; waitMs?: number; onWait: () => void },
) {
	const { db, dbPath, scanner } = store;
	/** How each Space ended in the last pass that got to it. */
	const outcomes = new Map<string, string>();
	let applied = 0;
	let waits = 0;
	let passes = 0;
	for (;;) {
		const result = await runSyncPass(db, peerDeviceId, { keysDir, dbPath, scanner });
		applied += result.opsIn;
		for (const { scopeId, in: read } of result.exchangeSpaces ?? []) outcomes.set(scopeId, read);
		if (result.busy && waits < WAITS_PER_RUN) {
			if (waits++ === 0) onWait();
			await sleep(waitMs);
		} else if (!result.more || ++passes >= PASSES_PER_RUN) return { ...result, applied, outcomes };
	}
}

interface SharedMemory {
	id: number;
	scope_id: string | null;
	rev: number | null;
}

const activeMemories = (db: MemoryStore["db"]) => {
	const rows = db.prepare("SELECT id, scope_id, rev FROM memory_items WHERE active = 1").all();
	return new Map((rows as SharedMemory[]).map((row) => [row.id, row]));
};

/** What the copy changed here in each of the peer's Spaces, as `--json` reports it. */
function spacesCopied(
	db: MemoryStore["db"],
	peerDeviceId: string,
	{ outcomes, before }: { outcomes: Map<string, string>; before: Map<number, SharedMemory> },
): PeerSpaceMerge[] {
	const after = activeMemories(db);
	const changed = [...after.values()].filter((row) => before.get(row.id)?.rev !== row.rev);
	const removed = [...before.values()].filter((row) => !after.has(row.id));
	const ended = new Map(outcomes);
	// A pass that stops partway through a Space reports nothing about it, also after storing there.
	for (const { scope_id: scopeId } of [...changed, ...removed])
		if (scopeId && !ended.has(scopeId) && devicesReadInSpace(db, scopeId).includes(peerDeviceId))
			ended.set(scopeId, "failed");
	const labelOf = db.prepare("SELECT label FROM replication_scopes WHERE scope_id = ?").pluck();
	return [...ended].map(([scopeId, read]) => ({
		scopeId,
		label: (labelOf.get(scopeId) as string | undefined) ?? scopeId,
		applied: changed.filter((row) => row.scope_id === scopeId).length,
		removed: removed.filter((row) => row.scope_id === scopeId).length,
		...(read !== "done" && { skipped: read === "refused" ? "not_available" : "failed" }),
	}));
}

/** What is still to come here after the last pass, as the command says it, or null for nothing. */
function missingAfter(
	{ ok, more, error, waiting }: Awaited<ReturnType<typeof passesWithPeer>>,
	peerDeviceId: string,
) {
	// Starting the command again would start every Space over, so it names what goes on instead.
	if (!ok || more)
		return `Not copied completely: ${error ?? "not everything has arrived"}. Background sync continues the copy. To continue it now, run \`codemem sync once --peer ${peerDeviceId}\`.`;
	if (!waiting?.incoming) return null;
	const why = waiting.here
		? "Run `codemem sync doctor` to see why."
		: "The other device is still holding them back.";
	return `Not copied completely: some changes are still being held back. ${why}`;
}

/**
 * A device of one of this device's groups is synced over the exchange, so copying its memories
 * again means that every Space starts over.
 */
async function startOverWithPeer(store: MemoryStore, peer: Peer, opts: SyncBootstrapOptions) {
	const peerDeviceId = peer.peer_device_id;
	const name = peer.name || peerDeviceId;
	const grant = opts.bootstrapGrant?.trim();
	// The pass sends it to pin this device, and clears it once the peer has answered.
	if (grant) {
		drizzle(store.db)
			.update(schema.syncPeers)
			.set({ pending_bootstrap_grant_id: grant })
			.where(eq(schema.syncPeers.peer_device_id, peerDeviceId))
			.run();
	}
	if (!opts.json) {
		p.intro("codemem sync bootstrap");
		p.log.info(copyIntro(name));
	}
	readPeerFromStart(store.db, peerDeviceId);
	const before = activeMemories(store.db);
	const result = await passesWithPeer(store, peerDeviceId, {
		keysDir: opts.keysDir,
		waitMs: opts.waitMs,
		onWait: () => {
			if (!opts.json) p.log.info(`Waiting for ${name}, which limits how fast it can be asked.`);
		},
	});
	const { applied } = result;
	const missing = missingAfter(result, peerDeviceId);
	const complete = missing === null;
	const summary = missing ?? `Done. ${applied} added, updated or removed.`;
	if (!complete) process.exitCode = 1;
	if (opts.json) {
		const spaces = spacesCopied(store.db, peerDeviceId, {
			outcomes: result.outcomes,
			before,
		});
		const { applied, deleted } = totals(spaces);
		const error = complete ? null : summary;
		console.log(JSON.stringify({ ok: complete, applied, deleted, error, spaces }));
		return;
	}
	p.outro(summary);
}

/**
 * Every request goes through the shared transport policy. A bootstrap grant
 * rides along so a noise_required seed can pin this device before Noise.
 */
function bootstrapExecutor(
	store: MemoryStore,
	ids: { peerDeviceId: string; deviceId: string },
	opts: SyncBootstrapOptions,
): RequestJsonExecutor {
	const grant = opts.bootstrapGrant?.trim();
	return peerTransportExecutor({
		db: store.db,
		peerDeviceId: ids.peerDeviceId,
		localDeviceId: ids.deviceId,
		keysDir: opts.keysDir,
		dbPath: store.dbPath,
		bootstrapGrantId: grant || undefined,
	});
}

async function bootstrapStore(
	store: MemoryStore,
	peerDeviceId: string,
	opts: SyncBootstrapOptions,
) {
	// One read, so the pinned key and the pairing are from the same moment.
	const [peer, pairingInstanceId] = store.db.transaction(
		() =>
			[
				bootstrapPeer(store, peerDeviceId, opts),
				readPairingInstanceId(store.db, peerDeviceId),
			] as const,
	)();
	if (!peer || !peerKeyReady(store, peer, opts)) return;
	if (syncsOverExchange(store.db, peerDeviceId)) return startOverWithPeer(store, peer, opts);
	const pairing = {
		peerDeviceId,
		pinnedFingerprint: String(peer.pinned_fingerprint),
		pairingInstanceId,
	};
	const keysDir = opts.keysDir ?? undefined;
	const [deviceId] = ensureDeviceIdentity(store.db, { keysDir });
	const addresses = JSON.parse(String(peer.addresses_json ?? "[]")) as string[];
	if (!addresses.length) {
		const message = "Peer has no known addresses. Run a sync first or add addresses.";
		reportError(opts, "no_peer_addresses", message);
		return;
	}
	const execute = bootstrapExecutor(store, { peerDeviceId, deviceId }, opts);
	const context = { store, opts, peerDeviceId, deviceId, keysDir, pairing, execute };
	const found = await findStatus(context, peer, addresses);
	if (!found.status || !found.baseUrl) {
		reportUnreachable(opts, found.addressResults);
		return;
	}
	await copyFromPeer(context, peer, found.status, found.baseUrl);
}

export async function runSyncBootstrap(
	peerArg: string | undefined,
	opts: SyncBootstrapOptions,
): Promise<void> {
	// Resolve peer from positional or hidden --peer alias
	const peerDeviceId = (peerArg || opts.peer || "").trim();
	if (!peerDeviceId) {
		reportError(opts, "usage_error", "missing required argument: <peer-device-id>", 2);
		return;
	}
	const store = new MemoryStore(resolveDbPath(resolveDbOpt(opts)));
	try {
		await bootstrapStore(store, peerDeviceId, opts);
	} catch (error) {
		const code = error instanceof DeviceIdentityError ? error.code : "bootstrap_failed";
		reportError(opts, code, error instanceof Error ? error.message : "Bootstrap failed");
	} finally {
		store.close();
	}
}

export function buildSyncBootstrapCommand(): Command {
	const command = new Command("bootstrap")
		.configureHelp(helpStyle)
		.description("Copy a peer's memories again and merge them with yours")
		.argument("[peer-device-id]", "peer device ID to bootstrap from")
		.option("--bootstrap-grant <grant-id>", "bootstrap grant id for seed-authorized bootstrap")
		.option("--page-size <n>", "items per snapshot page (default: 2000)", "2000")
		.option("--keys-dir <path>", "keys directory")
		// Accepted so that existing scripts keep working.
		.addOption(new Option("--force", "no longer needed").hideHelp());
	addDbOption(command);
	addJsonOption(command);
	// Hidden alias for backwards compat
	command.addOption(new Option("--peer <device-id>", "peer device ID").hideHelp());
	command.action((peerArg: string | undefined, opts: SyncBootstrapOptions) =>
		runSyncBootstrap(peerArg, opts),
	);
	return command;
}
