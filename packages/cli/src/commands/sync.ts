/**
 * Sync CLI commands — enable/disable/peers/connect.
 */

import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";

import * as p from "@clack/prompts";
import {
	ADMIN_SECRET_REMOVED_MESSAGE,
	ADMIN_SECRET_VARIABLE_MESSAGE,
	assertCoordinatorUrlAccepted,
	authorTriggerWarning,
	canChooseOneOf,
	changesHeldBack,
	coordinatorJoinPairedPreview,
	DeviceIdentityError,
	describeCoordinatorUrlRefusal,
	ensureDeviceIdentity,
	expandUserPath,
	getCodememConfigPath,
	isIncomplete,
	isWaiting,
	listPerPeerScopeSyncState,
	listProjectsKeptLocal,
	listSetAsideCopies,
	loadRuntimeSigningPublicKey,
	MemoryStore,
	type MismatchedPeer,
	mdnsEnabled,
	mismatchedPeers,
	missingMemoryAuthorTriggers,
	mutateCodememConfigFile,
	type PeerRemovalResult,
	pairingsAwaitingAcceptance,
	readCodememConfigFile,
	readCodememConfigFileAtPath,
	readCoordinatorSyncConfig,
	readUnappliedChanges,
	readUndeliveredRemovals,
	readUnsentMemories,
	readViewerPidFile,
	readWaitingChanges,
	readWaitingSpaces,
	recheckRemovalFromSharing,
	releaseSpaceMovePauses,
	rememberPeerProjectFilterManagement,
	removePeerFromThisDevice,
	resolveDbPath,
	runSyncPass,
	schema,
	secretVariableGetsNewAddress,
	staleGroups,
	syncPassPreflight,
	type UnappliedReport,
	unappliedLines,
	undeliveredRemovalLines,
	unsentMemoryLines,
	type WaitingDevice,
	type WaitingReport,
	waitingLines,
	waitingSpacesLines,
	withCoordinatorAddress,
	writeKeptSyncAttempts,
} from "@codemem/core";
import { Command, Option } from "commander";
import { desc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { keepSecretChecked } from "../admin-secret-options.js";
import { DATABASE_BUSY_MESSAGE, isDatabaseBusyError } from "../database-busy.js";
import { helpStyle } from "../help-style.js";
import { isPortOpen } from "../port-probe.js";
import {
	addConfigOption,
	addDbOption,
	addJsonOption,
	addLegacyServiceFlags,
	addViewerHostOptions,
	emitDeprecationWarning,
	emitJsonError,
	passOptionsToSubcommands,
	resolveDbOpt,
} from "../shared-options.js";
import { buildCoordinatorCommand } from "./coordinator.js";
import { pairedDeliveryLossLines } from "./coordinator-join-preview.js";
import { buildSyncBootstrapCommand } from "./sync-bootstrap.js";
import { buildDeviceQuestionCommands } from "./sync-device-questions.js";
import { printWithheldText, readWithheldText, withheldTextJson } from "./sync-doctor-hidden.js";
import { printKeptLocal } from "./sync-doctor-kept-local.js";
import {
	printRefusedAccess,
	readRefusedAccess,
	refusedAccessJson,
} from "./sync-doctor-refused-access.js";
import { staleGroupLines, staleGroupsJson } from "./sync-doctor-stale-groups.js";
import { directSyncPeerIssues } from "./sync-doctor-transport.js";
import { buildSyncDuplicatesCommand, printable } from "./sync-duplicates.js";
import { setAsideLines } from "./sync-duplicates-text.js";
import {
	buildServeLifecycleArgs,
	formatSyncAttempt,
	formatSyncOnceResult,
	type SyncLifecycleOptions,
} from "./sync-helpers.js";
import { buildSyncPairCommand } from "./sync-pair.js";
import { buildSyncRejoinCommand } from "./sync-rejoin.js";
import { approveRelayKeyCommand, relayKeysCommand } from "./sync-relay-keys.js";
import { buildSyncUnappliedCommand } from "./sync-unapplied.js";

function readCliConfig(configPath?: string): Record<string, unknown> {
	return configPath ? readCodememConfigFileAtPath(configPath) : readCodememConfigFile();
}

function mutateCliConfig(
	mutator: (config: Record<string, unknown>) => Record<string, unknown>,
	configPath?: string,
): Record<string, unknown> {
	return mutateCodememConfigFile(mutator, configPath || undefined).data;
}

function parseAttemptsLimit(value: string): number {
	if (!/^\d+$/.test(value.trim())) {
		throw new Error(`Invalid --limit: ${value}`);
	}
	return Number.parseInt(value, 10);
}

function parsePositiveIntegerOption(
	value: string | undefined,
	flagName: string,
): number | undefined {
	if (value == null) return undefined;
	const trimmed = value.trim();
	if (!/^\d+$/.test(trimmed)) {
		throw new Error(`Invalid ${flagName}: ${value}`);
	}
	return Number.parseInt(trimmed, 10);
}

function resolvePeerMatch(
	db: ReturnType<typeof drizzle>,
	peerRef: string,
): { peer_device_id: string; name: string | null } | null | "ambiguous" {
	const trimmed = peerRef.trim();
	if (!trimmed) return null;
	const byId = db
		.select({ peer_device_id: schema.syncPeers.peer_device_id, name: schema.syncPeers.name })
		.from(schema.syncPeers)
		.where(eq(schema.syncPeers.peer_device_id, trimmed))
		.get();
	if (byId) return byId;
	const byName = db
		.select({ peer_device_id: schema.syncPeers.peer_device_id, name: schema.syncPeers.name })
		.from(schema.syncPeers)
		.where(eq(schema.syncPeers.name, trimmed))
		.all();
	if (byName.length > 1) return "ambiguous";
	return byName[0] ?? null;
}

function readViewerBinding(dbPath: string): { host: string; port: number } | null {
	try {
		// The current location, then where a Viewer from an earlier release wrote it.
		const raw = readViewerPidFile(dbPath);
		if (raw === null) return null;
		const parsed = JSON.parse(raw) as Partial<{ host: string; port: number }>;
		if (typeof parsed.host === "string" && typeof parsed.port === "number") {
			return { host: parsed.host, port: parsed.port };
		}
	} catch {
		// ignore malformed or missing pidfile
	}
	return null;
}

function parseStoredAddressEndpoint(value: string): { host: string; port: number } | null {
	try {
		const normalized = value.includes("://") ? value : `http://${value}`;
		const url = new URL(normalized);
		const port = url.port ? Number.parseInt(url.port, 10) : url.protocol === "https:" ? 443 : 80;
		if (!url.hostname || !Number.isFinite(port)) return null;
		return { host: url.hostname, port };
	} catch {
		return null;
	}
}

async function runServeLifecycle(
	action: "start" | "stop" | "restart",
	opts: SyncLifecycleOptions,
): Promise<void> {
	if (opts.user === false || opts.system === true) {
		p.log.warn(
			"TS sync lifecycle currently manages the local viewer process, not separate user/system services.",
		);
	}
	if (action === "start") {
		const config = readCoordinatorSyncConfig(readCliConfig(opts.config));
		if (config.syncEnabled !== true) {
			p.log.error("Sync is disabled. Run `codemem sync enable` first.");
			process.exitCode = 1;
			return;
		}
		// Don't pass sync_host/sync_port as viewer bind values.
		// The viewer binds its own host/port (default 127.0.0.1:38888)
		// and the sync protocol listener reads sync_host/sync_port
		// internally from readCoordinatorSyncConfig().
	}
	const dbResolved = resolveDbOpt(opts);
	const args = buildServeLifecycleArgs(action, opts, process.argv[1] ?? "", process.execArgv);
	await new Promise<void>((resolve, reject) => {
		const child = spawn(process.execPath, args, {
			cwd: process.cwd(),
			stdio: "inherit",
			env: {
				...process.env,
				...(dbResolved ? { CODEMEM_DB: dbResolved } : {}),
				...(opts.config ? { CODEMEM_CONFIG: opts.config } : {}),
			},
		});
		child.once("error", reject);
		child.once("exit", (code: number | null) => {
			if (code && code !== 0) {
				process.exitCode = code;
			}
			resolve();
		});
	});
}

export const syncCommand = new Command("sync")
	.configureHelp(helpStyle)
	.description("Configure sync and manage peers");

// ---- sync attempts ----

const attemptsCmd = new Command("attempts")
	.configureHelp(helpStyle)
	.description("Show recent sync attempts")
	.option("--limit <n>", "max attempts", "10");
addDbOption(attemptsCmd);
addJsonOption(attemptsCmd);
attemptsCmd.action((opts: { db?: string; dbPath?: string; limit: string; json?: boolean }) => {
	const store = new MemoryStore(resolveDbPath(resolveDbOpt(opts)));
	try {
		const d = drizzle(store.db);
		const limit = parseAttemptsLimit(opts.limit);
		const rows = d
			.select({
				peer_device_id: schema.syncAttempts.peer_device_id,
				ok: schema.syncAttempts.ok,
				ops_in: schema.syncAttempts.ops_in,
				ops_out: schema.syncAttempts.ops_out,
				error: schema.syncAttempts.error,
				finished_at: schema.syncAttempts.finished_at,
			})
			.from(schema.syncAttempts)
			.orderBy(desc(schema.syncAttempts.finished_at))
			.limit(limit)
			.all();

		if (opts.json) {
			console.log(JSON.stringify(rows, null, 2));
			return;
		}

		for (const row of rows) {
			console.log(formatSyncAttempt(row));
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : "Failed to read sync attempts";
		if (opts.json) {
			emitJsonError("invalid_input", message);
		} else {
			p.log.error(message);
			process.exitCode = 1;
		}
		return;
	} finally {
		store.close();
	}
});
syncCommand.addCommand(attemptsCmd);

// ---- sync start/stop/restart [deprecated] ----

function addDeprecatedLifecycleCommand(action: "start" | "stop" | "restart") {
	const cmd = new Command(action)
		.configureHelp(helpStyle)
		.description(`[deprecated] use 'codemem service ${action}'`);
	addDbOption(cmd);
	addConfigOption(cmd);
	addViewerHostOptions(cmd);
	addLegacyServiceFlags(cmd);
	cmd.action(async (opts: SyncLifecycleOptions) => {
		emitDeprecationWarning(`codemem sync ${action}`, `codemem serve ${action}`);
		await runServeLifecycle(action, opts);
	});
	syncCommand.addCommand(cmd, { hidden: true });
}

addDeprecatedLifecycleCommand("start");
addDeprecatedLifecycleCommand("stop");
addDeprecatedLifecycleCommand("restart");

// ---- sync once ----

/** The peers `sync once` targets: the named peer by device ID or unique name, or all of them. */
function selectSyncOncePeers(
	store: MemoryStore,
	opts: { peer?: string; json?: boolean },
): Array<{ peer_device_id: string }> {
	const d = drizzle(store.db);
	if (!opts.peer) {
		return d
			.select({ peer_device_id: schema.syncPeers.peer_device_id })
			.from(schema.syncPeers)
			.all();
	}
	const deviceMatches = d
		.select({ peer_device_id: schema.syncPeers.peer_device_id })
		.from(schema.syncPeers)
		.where(eq(schema.syncPeers.peer_device_id, opts.peer))
		.all();
	if (deviceMatches.length > 0) return deviceMatches;
	const nameMatches = d
		.select({ peer_device_id: schema.syncPeers.peer_device_id })
		.from(schema.syncPeers)
		.where(eq(schema.syncPeers.name, opts.peer))
		.all();
	if (nameMatches.length > 1) {
		if (opts.json) {
			emitJsonError("ambiguous_peer", `Peer name is ambiguous: ${opts.peer}`);
			return [];
		}
		p.log.error(`Peer name is ambiguous: ${opts.peer}`);
		process.exitCode = 1;
		return [];
	}
	return nameMatches;
}

/** With --json the whole result. Otherwise only why Spaces wait, after the line for each peer. */
function printSyncOnceSummary(
	store: MemoryStore,
	outcome: { ok: boolean; results: unknown[] },
	opts: { json?: boolean },
) {
	// Settings that only the background service has leave this command without a coordinator.
	const waitingSpaces = readWaitingSpaces(store.db);
	if (opts.json) {
		const waiting = waitingSpaces.length > 0 ? { waiting_spaces: waitingSpaces } : {};
		console.log(JSON.stringify({ ...outcome, ...waiting }, null, 2));
		return;
	}
	for (const line of waitingSpacesLines(waitingSpaces, "command")) console.log(line);
}

/** A peer that keeps saying there is more gets this many passes. Each pass takes 90 s at most. */
const PASSES_PER_PEER = 30;

/** Passes with one peer until one doesn't say that there is more. */
async function syncPeerUntilDone(
	store: MemoryStore,
	peerDeviceId: string,
	keysDir: string | undefined,
) {
	for (let passes = 1; ; passes++) {
		const result = await runSyncPass(store.db, peerDeviceId, {
			keysDir,
			dbPath: store.dbPath,
			scanner: store.scanner,
			wholeLog: true,
		});
		if (!result.more || passes === PASSES_PER_PEER) return result;
	}
}

/** One call with each peer. Without --json it also prints a line for each. */
async function syncPeersOnce(
	store: MemoryStore,
	peerDeviceIds: string[],
	{ keysDir, json }: { keysDir: string | undefined; json: boolean | undefined },
) {
	const results = [];
	for (const peerDeviceId of peerDeviceIds) {
		const result = await syncPeerUntilDone(store, peerDeviceId, keysDir);
		const heldBack = changesHeldBack(result);
		const mismatch = result.ok
			? undefined
			: mismatchedPeers(store.db).find((device) => device.peer_device_id === peerDeviceId);
		results.push({
			peer_device_id: peerDeviceId,
			ok: result.ok,
			...(result.error ? { error: result.error } : {}),
			...(mismatch ? { mismatch } : {}),
			...(heldBack ? { held_back: true } : {}),
		});
		if (!json)
			console.log(
				formatSyncOnceResult(
					peerDeviceId,
					mismatch ? { ok: false, error: mismatch.message } : result,
					{ heldBack },
				),
			);
	}
	return results;
}

/** For an error that isn't about one peer, such as a store that can't be used. */
function reportSyncStopped(error: unknown, opts: { json?: boolean }) {
	const stopped = error instanceof Error ? error.message : "Sync stopped";
	const message = isDatabaseBusyError(error) ? DATABASE_BUSY_MESSAGE : stopped;
	if (opts.json) emitJsonError("sync_failed", message);
	else p.log.error(message);
	process.exitCode = 1;
}

const onceCmd = new Command("once")
	.configureHelp(helpStyle)
	.description("Run a single sync pass")
	.option("--peer <peer>", "peer device id or name");
addDbOption(onceCmd);
addJsonOption(onceCmd);
onceCmd.action(async (opts: { db?: string; dbPath?: string; peer?: string; json?: boolean }) => {
	const store = new MemoryStore(resolveDbPath(resolveDbOpt(opts)));
	try {
		const keysDir = process.env.CODEMEM_KEYS_DIR?.trim() || undefined;
		syncPassPreflight(store.db);
		const rows = selectSyncOncePeers(store, opts);

		if (rows.length === 0) {
			if (process.exitCode) return; // already set by ambiguous peer
			if (opts.json) {
				emitJsonError("no_peers", "No peers available for sync");
				return;
			}
			p.log.warn("No peers available for sync");
			process.exitCode = 1;
			return;
		}

		releaseSpaceMovePauses(store.db);
		const peerDeviceIds = rows.map((row) => row.peer_device_id);
		await recheckRemovalFromSharing(store, readCoordinatorSyncConfig(), { peerDeviceIds, keysDir });
		const results = await syncPeersOnce(store, peerDeviceIds, { keysDir, json: opts.json });
		const hadFailure = results.some((result) => !result.ok);
		printSyncOnceSummary(store, { ok: !hadFailure, results }, opts);
		if (hadFailure) {
			process.exitCode = 1;
		}
	} catch (error) {
		reportSyncStopped(error, opts);
	} finally {
		// This process has no next write. It may wait here, because nothing else runs in it.
		writeKeptSyncAttempts(store.db);
		store.close();
	}
});
syncCommand.addCommand(onceCmd);

// ---- sync pair ----

syncCommand.addCommand(buildSyncPairCommand());

// ---- sync doctor ----

/** Where sync doctor reads the mDNS setting from: the environment wins over the config. */
function doctorMdnsSource(config: Record<string, unknown>): "env" | "config" | null {
	if (process.env.CODEMEM_SYNC_MDNS) return "env";
	return config.sync_mdns ? "config" : null;
}

function doctorMdnsLabel(source: "env" | "config" | null): string {
	if (!mdnsEnabled()) return "disabled";
	return source === "env" ? "enabled (env)" : "enabled (config)";
}

/** Records an issue when this device refuses the configured coordinator URL. */
function checkCoordinatorTransport(
	config: Record<string, unknown>,
	issues: string[],
): { transport: "ok" | "https_required"; refusal: string | null } {
	const { syncCoordinatorUrlRefusal } = readCoordinatorSyncConfig(config);
	if (!syncCoordinatorUrlRefusal) return { transport: "ok", refusal: null };
	const refusal = describeCoordinatorUrlRefusal(syncCoordinatorUrlRefusal);
	issues.push(refusal);
	return { transport: "https_required", refusal };
}

/** Probes each peer's first address and records an issue for an unreachable or unpinned one. */
async function checkDoctorPeers(
	peers: Array<{
		peer_device_id: string;
		addresses_json: string | null;
		pinned_fingerprint: string | null;
		public_key: string | null;
	}>,
	issues: string[],
) {
	const details: Array<{
		peer_device_id: string;
		addresses: number;
		reachable: string;
		pinned: boolean;
		has_public_key: boolean;
	}> = [];
	for (const peer of peers) {
		const addresses = peer.addresses_json ? (JSON.parse(peer.addresses_json) as string[]) : [];
		const reach = await doctorPeerReach(addresses[0] ?? "");
		const pinned = Boolean(peer.pinned_fingerprint);
		const hasKey = Boolean(peer.public_key);
		details.push({
			peer_device_id: peer.peer_device_id,
			addresses: addresses.length,
			reachable: reach,
			pinned,
			has_public_key: hasKey,
		});
		if (reach !== "ok") issues.push(`peer ${peer.peer_device_id} unreachable`);
		if (!pinned || !hasKey) issues.push(`peer ${peer.peer_device_id} not pinned`);
	}
	return details;
}

async function doctorPeerReach(address: string): Promise<"ok" | "unreachable" | "unknown"> {
	const endpoint = parseStoredAddressEndpoint(address);
	if (!endpoint) return "unknown";
	return (await isPortOpen(endpoint.host, endpoint.port)) ? "ok" : "unreachable";
}

/** The last lines of the text report: transport problems, then the verdict. */
function printDoctorVerdict(report: {
	transportIssues: readonly string[];
	coordinator: { refusal: string | null };
	issues: readonly string[];
}): void {
	// The direct sync lines name peers, and a peer chose its name.
	for (const issue of report.transportIssues) console.log(`- Direct sync: ${printable(issue)}`);
	if (report.coordinator.refusal) console.log(`- Coordinator: ${report.coordinator.refusal}`);
	if (report.issues.length > 0) {
		console.log(`WARN: ${printable([...new Set(report.issues)].slice(0, 3).join(", "))}`);
	} else {
		console.log("OK: sync looks healthy");
	}
}

/** What sync is holding back: pairings, changes, hidden text and groups that kept an old list. */
async function readDoctorWaiting(
	store: MemoryStore,
	config: ReturnType<typeof readCliConfig>,
	issues: string[],
	configPath: string | undefined,
) {
	const waitingSpaces = readWaitingSpaces(store.db, {
		config: readCoordinatorSyncConfig(config),
		settingsPath: configPath,
	});
	if (waitingSpaces.length > 0) issues.push("changes waiting to sync");
	const unapplied = readUnappliedChanges(store.db, {
		visibleScopeIds: () => store.visibleScopeIds(),
	});
	if (isIncomplete(unapplied)) issues.push("changes not applied");
	const waitingChanges = readWaitingChanges(store.db, {
		visibleScopeIds: () => store.visibleScopeIds(),
		deviceId: store.deviceId,
	});
	if (isWaiting(waitingChanges)) issues.push("changes from paired devices waiting");
	const undelivered = readUndeliveredRemovals(store.db, {
		visibleScopeIds: () => store.visibleScopeIds(),
	});
	if (undelivered.length > 0) issues.push("removals not delivered");
	const unsent = readUnsentMemories(store.db, { visibleScopeIds: () => store.visibleScopeIds() });
	if (unsent.length > 0) issues.push("memories too large to send");
	const lost = missingMemoryAuthorTriggers(store.db);
	const triggerMissing = lost.length > 0;
	if (triggerMissing) issues.push("database trigger missing");
	const withheld = readWithheldText(store, config);
	// A group that refuses this device is already named there.
	const stale = staleGroups(store.db, readCoordinatorSyncConfig(config), withheld.groups);
	if (stale.length > 0) issues.push("group member list not refreshed");
	const keptLocal = listProjectsKeptLocal(store, readCoordinatorSyncConfig(config));
	if (keptLocal.length > 0) issues.push("new memories stay on this device");
	const refused = await readRefusedAccess({ db: store.db, dbPath: store.dbPath, config }, issues);
	return {
		keptLocal,
		setAside: listSetAsideCopies(store),
		refused,
		triggerAdvice: triggerMissing ? authorTriggerWarning(lost, store.db.name) : null,
		awaiting: pairingsAwaitingAcceptance(store.db, {
			config: readCoordinatorSyncConfig(config),
			keysDir: process.env.CODEMEM_KEYS_DIR?.trim() || undefined,
		}),
		waitingSpaces,
		unapplied,
		waitingChanges,
		undelivered,
		unsent,
		withheld,
		stale,
	};
}

function printWaiting(
	waiting: Awaited<ReturnType<typeof readDoctorWaiting>>,
	opts: Parameters<typeof printRefusedAccess>[1],
) {
	// The verdict after these lines lists only a few issues, so each is said here.
	if (waiting.triggerAdvice) console.log(`- ${waiting.triggerAdvice}`);
	printAwaitingPairings(waiting.awaiting);
	for (const line of waitingSpacesLines(waiting.waitingSpaces, "command")) console.log(`- ${line}`);
	const incomplete = isIncomplete(waiting.unapplied) || isWaiting(waiting.waitingChanges);
	// The verdict below lists only a few issues, so this is said here.
	if (incomplete) console.log("- Sync is incomplete.");
	printChangesFromDevices(waiting);
	for (const line of undeliveredRemovalLines(waiting.undelivered)) console.log(`- ${line}`);
	for (const line of unsentMemoryLines(waiting.unsent))
		console.log(line.startsWith(" ") ? line : `- ${line}`);
	printWithheldText(waiting.withheld);
	printStaleGroups(waiting.stale, incomplete);
	printKeptLocal(waiting.keptLocal);
	for (const line of setAsideLines(waiting.setAside))
		console.log(line.startsWith(" ") ? line : `- ${line}`);
	printRefusedAccess(waiting.refused, opts);
}

function waitingJson({
	awaiting,
	waitingSpaces,
	unapplied,
	waitingChanges,
	undelivered,
	unsent,
	withheld,
	stale,
	keptLocal,
	setAside,
	refused,
}: Awaited<ReturnType<typeof readDoctorWaiting>>) {
	return {
		pairings_awaiting_acceptance: awaiting.map((peer) => peer.peer_device_id),
		waiting_spaces: waitingSpaces,
		unapplied_changes: { ...unapplied, entries: undefined },
		...(isWaiting(waitingChanges) && { waiting_changes: waitingChanges }),
		...(undelivered.length > 0 && { undelivered_removals: undelivered }),
		...(unsent.length > 0 && { unsent_memories: unsent }),
		...withheldTextJson(withheld),
		stale_groups: staleGroupsJson(stale),
		projects_kept_local: keptLocal,
		...(setAside.length > 0 && { set_aside_copies: setAside.length }),
		...refusedAccessJson(refused),
	};
}

function printStaleGroups(groups: ReturnType<typeof staleGroups>, saidIncomplete: boolean) {
	if (groups.length > 0 && !saidIncomplete) console.log("- Sync is incomplete.");
	for (const line of staleGroupLines(groups)) console.log(`- ${line}`);
}

function printChangesFromDevices({
	unapplied,
	waitingChanges,
}: {
	unapplied: UnappliedReport;
	waitingChanges: WaitingReport;
}) {
	const lines = [...waitingLines(waitingChanges), ...unappliedLines(unapplied)];
	for (const line of lines) console.log(line.startsWith(" ") ? `  ${line}` : `- ${line}`);
	if (lines.length > 0) console.log("  Run `codemem sync unapplied` to see them.");
}

function printAwaitingPairings(awaiting: Array<{ peer_device_id: string; name: string | null }>) {
	for (const peer of awaiting) {
		console.log(
			`- Waiting for you to accept: ${printable(peer.name || peer.peer_device_id)}. Sync without a coordinator isn't running yet. To allow it for this device, run \`codemem sync pair --accept-file\` with its pairing payload.`,
		);
	}
}

/** The daemon's last error with its time, unless it has worked since. */
function currentDaemonError(
	state: typeof schema.syncDaemonState.$inferSelect | undefined,
): string | null {
	if (!state?.last_error) return null;
	if (state.last_ok_at && state.last_ok_at >= (state.last_error_at ?? "")) return null;
	return `${state.last_error} (at ${state.last_error_at ?? "unknown"})`;
}

const doctorCmd = new Command("doctor")
	.configureHelp(helpStyle)
	.description("Check sync configuration and connectivity");
addDbOption(doctorCmd);
addConfigOption(doctorCmd);
addJsonOption(doctorCmd);
doctorCmd.action(
	async (opts: { db?: string; dbPath?: string; config?: string; json?: boolean }) => {
		const config = keepSecretChecked(readCliConfig(opts.config));
		const dbPath = resolveDbPath(resolveDbOpt(opts));
		const store = new MemoryStore(dbPath);
		try {
			const d = drizzle(store.db);
			const device = d
				.select({ device_id: schema.syncDevice.device_id })
				.from(schema.syncDevice)
				.limit(1)
				.get();
			const daemonState = d
				.select()
				.from(schema.syncDaemonState)
				.where(eq(schema.syncDaemonState.id, 1))
				.get();
			const peers = d
				.select({
					peer_device_id: schema.syncPeers.peer_device_id,
					addresses_json: schema.syncPeers.addresses_json,
					pinned_fingerprint: schema.syncPeers.pinned_fingerprint,
					public_key: schema.syncPeers.public_key,
				})
				.from(schema.syncPeers)
				.all();

			const issues: string[] = [];
			let identityError: string | null = null;
			const syncHost = typeof config.sync_host === "string" ? config.sync_host : "0.0.0.0";
			const syncPort = typeof config.sync_port === "number" ? config.sync_port : 7337;
			const viewerBinding = readViewerBinding(dbPath);

			const reachable = viewerBinding
				? await isPortOpen(viewerBinding.host, viewerBinding.port)
				: false;

			if (!reachable) issues.push("daemon not running");
			if (!device) issues.push("identity missing");
			if (device) {
				try {
					ensureDeviceIdentity(store.db, {
						keysDir: process.env.CODEMEM_KEYS_DIR?.trim() || undefined,
					});
				} catch (error) {
					identityError = error instanceof Error ? error.message : "device_identity_unavailable";
					issues.push(identityError);
				}
			}
			const daemonError = currentDaemonError(daemonState);
			if (daemonError) issues.push("daemon error");
			if (peers.length === 0) issues.push("no peers");
			const transportIssues = directSyncPeerIssues(store.db, readCoordinatorSyncConfig(config));
			issues.push(...transportIssues);
			if (!config.sync_enabled) issues.push("sync is disabled");
			const coordinator = checkCoordinatorTransport(config, issues);
			const waiting = await readDoctorWaiting(store, config, issues, opts.config);

			const peerDetails = await checkDoctorPeers(peers, issues);

			const mdnsSource = doctorMdnsSource(config);
			const mdnsLabel = doctorMdnsLabel(mdnsSource);

			if (opts.json) {
				console.log(
					JSON.stringify({
						enabled: config.sync_enabled === true,
						listen: `${syncHost}:${syncPort}`,
						mdns: mdnsLabel,
						mdns_source: mdnsSource,
						daemon: reachable ? "running" : "not running",
						identity: device?.device_id ?? null,
						identity_error: identityError,
						daemon_error: daemonState?.last_error ?? null,
						peers: peerDetails,
						coordinator_transport: coordinator.transport,
						...waitingJson(waiting),
						issues: [...new Set(issues)],
						ok: issues.length === 0,
					}),
				);
				return;
			}

			console.log("Sync doctor");
			console.log(`- Enabled: ${config.sync_enabled === true}`);
			console.log(`- Listen: ${syncHost}:${syncPort}`);
			console.log(`- mDNS: ${mdnsLabel}`);
			console.log(`- Daemon: ${reachable ? "running" : "not running"}`);

			if (!device) {
				console.log("- Identity: missing (run `codemem sync enable`)");
			} else {
				console.log(`- Identity: ${device.device_id}`);
				if (identityError) console.log(`- Identity error: ${identityError}`);
			}

			if (daemonError) console.log(`- Daemon error: ${daemonError}`);

			if (peers.length === 0) {
				console.log("- Peers: none (pair a device first)");
			} else {
				console.log(`- Peers: ${peers.length}`);
				for (const detail of peerDetails) {
					console.log(
						`  - ${detail.peer_device_id}: addresses=${detail.addresses} reach=${detail.reachable} pinned=${detail.pinned} public_key=${detail.has_public_key}`,
					);
				}
			}

			printWaiting(waiting, opts);
			printDoctorVerdict({ transportIssues, coordinator, issues });
		} catch (error) {
			const code = error instanceof DeviceIdentityError ? error.code : "doctor_failed";
			const message = error instanceof Error ? error.message : "Sync diagnostics failed";
			if (opts.json) {
				emitJsonError(code, message);
				return;
			}
			p.log.error(message);
			process.exitCode = 1;
		} finally {
			store.close();
		}
	},
);
syncCommand.addCommand(doctorCmd);
syncCommand.addCommand(buildSyncDuplicatesCommand());
syncCommand.addCommand(buildSyncUnappliedCommand());

// ---- sync peer diagnostics ----

function syncPeersWithScopes(store: MemoryStore) {
	const d = drizzle(store.db);
	const deviceRow = d
		.select({
			device_id: schema.syncDevice.device_id,
		})
		.from(schema.syncDevice)
		.limit(1)
		.get();
	const peers = d
		.select({
			peer_device_id: schema.syncPeers.peer_device_id,
			name: schema.syncPeers.name,
			last_sync_at: schema.syncPeers.last_sync_at,
			last_error: schema.syncPeers.last_error,
			public_key: schema.syncPeers.public_key,
			addresses: schema.syncPeers.addresses_json,
		})
		.from(schema.syncPeers)
		.orderBy(desc(schema.syncPeers.last_sync_at))
		.all();
	// Signing keys are authorization inputs only, not status output fields.
	const localDeviceId = deviceRow?.device_id ?? null;
	const hasManagedCandidates =
		localDeviceId &&
		peers.length > 0 &&
		store.db
			.prepare(
				`SELECT 1 FROM scope_memberships m
		 JOIN replication_scopes s ON s.scope_id = m.scope_id
		 WHERE m.device_id = ? AND m.status = 'active'
		 AND s.authority_type = 'coordinator' LIMIT 1`,
			)
			.get(localDeviceId);
	const localSigningPublicKey = hasManagedCandidates
		? loadRuntimeSigningPublicKey(store.db, {
				deviceId: localDeviceId,
				keysDir: process.env.CODEMEM_KEYS_DIR?.trim() || undefined,
			})
		: null;
	const peersWithScopes = peers.map((peer) => {
		const peerDeviceId = String(peer.peer_device_id ?? "").trim();
		const scopes = listPerPeerScopeSyncState(store.db, {
			localDeviceId,
			peerDeviceId,
			localSigningPublicKey,
			authenticatedPeerSigningKey: peer.public_key,
		});
		return { peer, scopes };
	});
	return peersWithScopes;
}

// ---- sync enable ----

const enableCmd = new Command("enable")
	.configureHelp(helpStyle)
	.description("Enable sync and initialize device identity")
	.option("--sync-host <host>", "sync listen host")
	.option("--sync-port <port>", "sync listen port")
	.option("--interval <seconds>", "sync interval in seconds");
addDbOption(enableCmd);
addConfigOption(enableCmd);
addJsonOption(enableCmd);
// Hidden aliases for backwards compat
enableCmd.addOption(new Option("--host <host>", "sync listen host").hideHelp());
enableCmd.addOption(new Option("--port <port>", "sync listen port").hideHelp());
enableCmd.action(
	(opts: {
		db?: string;
		dbPath?: string;
		config?: string;
		syncHost?: string;
		syncPort?: string;
		host?: string;
		port?: string;
		interval?: string;
		json?: boolean;
	}) => {
		// Emit deprecation warnings for legacy --host/--port
		if (opts.host && !opts.syncHost) {
			emitDeprecationWarning("--host on sync enable", "--sync-host");
		}
		if (opts.port && !opts.syncPort) {
			emitDeprecationWarning("--port on sync enable", "--sync-port");
		}
		const effectiveHost = opts.syncHost ?? opts.host;
		const effectivePort = opts.syncPort ?? opts.port;

		const store = new MemoryStore(resolveDbPath(resolveDbOpt(opts)));
		try {
			const keysDir = process.env.CODEMEM_KEYS_DIR?.trim() || undefined;
			const [deviceId, fingerprint] = ensureDeviceIdentity(store.db, { keysDir });
			const syncPort = parsePositiveIntegerOption(effectivePort, "--sync-port");
			const syncInterval = parsePositiveIntegerOption(opts.interval, "--interval");
			const config = mutateCliConfig((current) => {
				current.sync_enabled = true;
				if (effectiveHost) current.sync_host = effectiveHost;
				if (syncPort != null) current.sync_port = syncPort;
				if (syncInterval != null) current.sync_interval_s = syncInterval;
				return current;
			}, opts.config);

			if (opts.json) {
				console.log(
					JSON.stringify({
						ok: true,
						device_id: deviceId,
						fingerprint,
						host: config.sync_host ?? "0.0.0.0",
						port: config.sync_port ?? 7337,
						interval_s: config.sync_interval_s ?? 120,
					}),
				);
				return;
			}

			p.intro("codemem sync enable");
			p.log.success(
				[
					`Device ID:   ${deviceId}`,
					`Fingerprint: ${fingerprint}`,
					`Host:        ${config.sync_host ?? "0.0.0.0"}`,
					`Port:        ${config.sync_port ?? 7337}`,
					`Interval:    ${config.sync_interval_s ?? 120}s`,
				].join("\n"),
			);
			p.outro("Sync enabled — restart `codemem serve` to activate");
		} catch (error) {
			const message = error instanceof Error ? error.message : "Failed to enable sync";
			if (opts.json) {
				emitJsonError("invalid_input", message);
			} else {
				p.log.error(message);
				process.exitCode = 1;
			}
			return;
		} finally {
			store.close();
		}
	},
);
syncCommand.addCommand(enableCmd);

// ---- sync disable ----

const disableCmd = new Command("disable")
	.configureHelp(helpStyle)
	.description("Disable sync without deleting keys or peers");
addConfigOption(disableCmd);
disableCmd.action((opts: { config?: string }) => {
	try {
		mutateCliConfig((config) => ({ ...config, sync_enabled: false }), opts.config);
	} catch (error) {
		const message = error instanceof Error ? error.message : "Failed to disable sync";
		p.log.error(message);
		process.exitCode = 1;
		return;
	}
	p.intro("codemem sync disable");
	p.outro("Sync disabled — restart `codemem serve` to take effect");
});
syncCommand.addCommand(disableCmd);

// ---- sync peers ----

/** A peer that last synced without error is only ok when nothing it sent is missing. */
function peerStatusText({
	last_error,
	mismatch,
	unapplied,
	waiting,
}: {
	last_error: string | null;
	mismatch?: MismatchedPeer;
	unapplied?: UnappliedReport["devices"][number];
	waiting?: WaitingDevice;
}): string {
	if (mismatch) return mismatch.message;
	if (last_error) return last_error;
	const messages = waiting?.spaces.flatMap(({ changes }) => changes.map((each) => each.message));
	const texts = [
		waiting && [`${waiting.label}.`, ...(messages ?? [])].join(" "),
		unapplied && `${unapplied.label}. ${unapplied.message}`,
	];
	return texts.filter(Boolean).join(" ") || "ok";
}

const peersCommand = new Command("peers")
	.configureHelp(helpStyle)
	.description("Show peer health and sync progress");
addDbOption(peersCommand);
addJsonOption(peersCommand);
passOptionsToSubcommands(peersCommand);
peersCommand.action((opts: { db?: string; dbPath?: string; json?: boolean }) => {
	const store = new MemoryStore(resolveDbPath(resolveDbOpt(opts)));
	try {
		const access = { visibleScopeIds: () => store.visibleScopeIds() };
		const { devices } = readUnappliedChanges(store.db, access);
		const canChoose = (copyIds: readonly number[]) => canChooseOneOf(store, copyIds);
		const options = { ...access, deviceId: store.deviceId, canChoose };
		const waiting = readWaitingChanges(store.db, options).devices;
		const mismatched = mismatchedPeers(store.db);
		const peers = syncPeersWithScopes(store).map(({ peer, scopes }) => ({
			peer_device_id: peer.peer_device_id,
			name: peer.name,
			addresses: peer.addresses,
			last_sync_at: peer.last_sync_at,
			last_error: peer.last_error,
			mismatch: mismatched.find((device) => device.peer_device_id === peer.peer_device_id),
			unapplied: devices.find((device) => device.peer_device_id === peer.peer_device_id),
			waiting: waiting.find((device) => device.peer_device_id === peer.peer_device_id),
			scopes,
		}));

		if (opts.json) {
			console.log(JSON.stringify(peers, null, 2));
			return;
		}

		p.intro("codemem sync peers");
		if (peers.length === 0) {
			p.outro("No peers configured");
			return;
		}
		for (const peer of peers) {
			const label = printable(peer.name || peer.peer_device_id);
			const addrs = peer.addresses || "(no addresses)";
			p.log.message(
				`${label}\n  addresses: ${addrs}\n  last_sync: ${peer.last_sync_at ?? "never"}\n  status: ${printable(peerStatusText(peer))}`,
			);
			if (peer.scopes.length > 0) {
				const scopeLines = peer.scopes.map((scope) => {
					const state = scope.bootstrapped ? "received" : "pending";
					return `    - ${printable(scope.label)} (${printable(scope.scope_id)}): ${state}`;
				});
				p.log.message(["  Spaces:", ...scopeLines].join("\n"));
			}
		}
		p.outro(`${peers.length} peer(s)`);
	} finally {
		store.close();
	}
});

/**
 * What the user is told after unpairing. With a coordinator, codemem can pair the devices
 * again, so Remove device is named as the way to stop everywhere. Without one, nothing
 * pairs them again.
 */
function peerRemovalNotices(label: string, coordinatorConfigured: boolean): string[] {
	if (!coordinatorConfigured) {
		return [
			`This device stops syncing with ${label}. ${label} keeps syncing with your other devices.`,
		];
	}
	return [
		`This device stops syncing with ${label}. If both devices share a Team Project, codemem can pair them again automatically.`,
		`To stop syncing with ${label} on all your devices, use Remove device.`,
	];
}

function reportPeerRemoved(
	match: { peer_device_id: string; name: string | null },
	result: PeerRemovalResult,
	options: { json: boolean },
): void {
	const label = match.name || match.peer_device_id;
	const { binding, removed } = result;
	const notices = peerRemovalNotices(
		label,
		Boolean(readCoordinatorSyncConfig().syncCoordinatorUrl.trim()),
	);
	if (options.json) {
		const payload = {
			ok: true,
			peer_device_id: match.peer_device_id,
			name: match.name,
			removed: {
				sync_peers: removed.syncPeers,
				replication_cursors: removed.replicationCursors,
				replication_cursors_v2: removed.replicationCursorsV2,
				sync_channel_progress: removed.syncChannelProgress,
				identity_devices: removed.identityDevices,
			},
			binding,
			remove_from_projects: "needs_admin_device",
			notice: notices.join(" "),
		};
		console.log(JSON.stringify(payload, null, 2));
		return;
	}
	p.intro("codemem sync peers remove");
	p.log.success(`Unpaired this device from ${label}.`);
	const progressRows =
		removed.replicationCursors + removed.replicationCursorsV2 + removed.syncChannelProgress;
	p.log.message(
		[`  pairing: ${removed.syncPeers}`, `  sync progress rows: ${progressRows}`].join("\n"),
	);
	for (const notice of notices) p.log.warn(notice);
	p.outro(match.peer_device_id);
}

export async function removeSyncPeer(
	peerRef: string,
	opts: { db?: string; dbPath?: string; json?: boolean },
): Promise<void> {
	const store = new MemoryStore(resolveDbPath(resolveDbOpt(opts)));
	try {
		const d = drizzle(store.db);
		const match = resolvePeerMatch(d, peerRef);
		if (match === "ambiguous") {
			if (opts.json) {
				emitJsonError("ambiguous_peer", `Peer name is ambiguous: ${peerRef.trim()}`);
				return;
			}
			p.log.error(`Peer name is ambiguous: ${peerRef.trim()}`);
			process.exitCode = 1;
			return;
		}
		if (!match) {
			if (opts.json) {
				emitJsonError("peer_not_found", `Peer not found: ${peerRef.trim()}`);
				return;
			}
			p.log.error(`Peer not found: ${peerRef.trim()}`);
			process.exitCode = 1;
			return;
		}
		const label = match.name || match.peer_device_id;
		let result: PeerRemovalResult;
		try {
			result = removePeerFromThisDevice(store.db, {
				localDeviceId: store.deviceId,
				peerDeviceId: match.peer_device_id,
			});
		} catch {
			const message = `Could not remove peer ${label}. Nothing was changed.`;
			if (opts.json) {
				emitJsonError("peer_remove_failed", message);
				return;
			}
			p.log.error(message);
			process.exitCode = 1;
			return;
		}
		reportPeerRemoved(match, result, { json: opts.json === true });
	} finally {
		store.close();
	}
}

const peersRemoveCmd = new Command("remove")
	.configureHelp(helpStyle)
	.description("Unpair this device from a sync peer by device id or exact name")
	.argument("<peer>", "peer device id or exact name");
addDbOption(peersRemoveCmd);
addJsonOption(peersRemoveCmd);
peersRemoveCmd.action((peerRef: string, opts: { db?: string; dbPath?: string; json?: boolean }) =>
	removeSyncPeer(peerRef, opts),
);
peersCommand.addCommand(peersRemoveCmd);
for (const command of buildDeviceQuestionCommands()) peersCommand.addCommand(command);
syncCommand.addCommand(peersCommand);
syncCommand.addCommand(relayKeysCommand);
syncCommand.addCommand(approveRelayKeyCommand);

syncCommand.addCommand(buildSyncBootstrapCommand());

// ---- sync connect <coordinator-url> ----

interface SyncConnectOptions {
	group?: string;
	config?: string;
	dbPath?: string;
	db?: string;
	confirmCoordinatorJoin?: boolean;
}

/** The paired devices that stop receiving memories from this device once this store connects. */
function connectPairedLosses(opts: SyncConnectOptions): string[] {
	const dbPath = resolveDbPath(resolveDbOpt(opts));
	// A store that doesn't exist yet has no paired devices, and connecting shouldn't create it.
	if (!existsSync(dbPath)) return [];
	const store = new MemoryStore(dbPath);
	try {
		const preview = coordinatorJoinPairedPreview(store.db, {
			localDeviceId: store.deviceId,
			config: readCliConfig(opts.config),
			readContext: () => store.ownershipFilterContext(),
		});
		return pairedDeliveryLossLines(preview);
	} finally {
		store.close();
	}
}

/**
 * Connecting closes syncing without a coordinator, so when paired devices would stop receiving
 * memories the user confirms first: in a terminal by a prompt, otherwise with the flag.
 */
async function connectConfirmed(nextUrl: string, opts: SyncConnectOptions): Promise<boolean> {
	if (!nextUrl || opts.confirmCoordinatorJoin) return true;
	const losses = connectPairedLosses(opts);
	if (losses.length === 0) return true;
	if (!process.stdin.isTTY) {
		p.log.error(
			[...losses, "To connect, run the command again with --confirm-coordinator-join."].join("\n"),
		);
		process.exitCode = 1;
		return false;
	}
	p.log.warn(losses.join("\n"));
	const confirmed = await p.confirm({
		message: "Connect to this coordinator?",
		initialValue: false,
	});
	if (confirmed === true) return true;
	p.log.error("Coordinator not connected.");
	process.exitCode = 1;
	return false;
}

function targetsRuntimeConfig(path?: string): boolean {
	if (!path) return true;
	const runtime = getCodememConfigPath();
	return existsSync(runtime) && realpathSync(runtime) === realpathSync(expandUserPath(path));
}

function rememberCoordinatorBeforeDisconnect(
	config: Record<string, unknown>,
	opts: SyncConnectOptions,
): void {
	const previousUrl = config.sync_coordinator_url;
	if (typeof previousUrl !== "string" || !previousUrl.trim()) return;
	if (!targetsRuntimeConfig(opts.config)) return;
	const store = new MemoryStore(resolveDbPath(resolveDbOpt(opts)));
	try {
		rememberPeerProjectFilterManagement(store.db);
	} finally {
		store.close();
	}
}

const connectCmd = new Command("connect")
	.configureHelp(helpStyle)
	.description("Set the coordinator URL for sync")
	.argument("<url>", "coordinator URL (e.g. https://coordinator.example.com)")
	.option("--group <group>", "sync group ID")
	.option(
		"--confirm-coordinator-join",
		"Connect even though memories then stay on this device instead of syncing to paired devices",
	);
addConfigOption(connectCmd);
addDbOption(connectCmd);
connectCmd.action(async (url: string, opts: SyncConnectOptions) => {
	const nextUrl = url.trim();
	let adminSecretRemoved = false;
	let secretVariableMoved = false;
	try {
		// An empty URL disconnects. Any other must be one this device will use.
		if (nextUrl) assertCoordinatorUrlAccepted(nextUrl);
		if (!(await connectConfirmed(nextUrl, opts))) return;
		mutateCliConfig((config) => {
			if (!nextUrl) rememberCoordinatorBeforeDisconnect(config, opts);
			secretVariableMoved = secretVariableGetsNewAddress(config, nextUrl);
			const addressed = withCoordinatorAddress(config, nextUrl);
			adminSecretRemoved = addressed.adminSecretRemoved;
			if (opts.group) addressed.config.sync_coordinator_group = opts.group.trim();
			return addressed.config;
		}, opts.config);
	} catch (error) {
		const message = error instanceof Error ? error.message : "Failed to configure coordinator sync";
		p.log.error(message);
		process.exitCode = 1;
		return;
	}
	p.intro("codemem sync connect");
	p.log.success(`Coordinator: ${nextUrl}`);
	if (adminSecretRemoved) p.log.warn(ADMIN_SECRET_REMOVED_MESSAGE);
	if (secretVariableMoved) p.log.warn(ADMIN_SECRET_VARIABLE_MESSAGE);
	if (opts.group) p.log.info(`Group: ${opts.group.trim()}`);
	p.outro("Restart `codemem serve` to activate coordinator sync");
});
syncCommand.addCommand(connectCmd);
syncCommand.addCommand(buildSyncRejoinCommand());

// ---- Deprecation alias: sync coordinator → coordinator ----
// Build a separate coordinator command tree for the sync alias (Commander
// re-parents commands on addCommand, so sharing instances is not possible).
// The canonical coordinatorCommand lives in coordinator.ts and is registered
// at the top level by index.ts.

const syncCoordinatorAlias = buildCoordinatorCommand();

syncCoordinatorAlias.hook("preAction", (_thisCmd: Command, actionCmd: Command) => {
	if (actionCmd.optsWithGlobals().json) return;
	const path: string[] = [];
	for (
		let command: Command | null = actionCmd;
		command && command !== syncCoordinatorAlias;
		command = command.parent
	) {
		path.unshift(command.name());
	}
	const subName = path.join(" ");
	emitDeprecationWarning(`codemem sync coordinator ${subName}`, `codemem coordinator ${subName}`);
});

syncCommand.addCommand(syncCoordinatorAlias, { hidden: true });
