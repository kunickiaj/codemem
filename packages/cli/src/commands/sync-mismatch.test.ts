import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordExchangePass } from "../../../core/src/exchange-pass-record.js";

const mocks = vi.hoisted(() => ({ pass: vi.fn(), recheck: vi.fn() }));
vi.mock("@codemem/core", async (original) => ({
	...(await original<typeof import("@codemem/core")>()),
	recheckRemovalFromSharing: mocks.recheck,
	runSyncPass: mocks.pass,
}));
const { collectStatusReport, renderStatusReport } = await import("./status.js");
const { syncCommand } = await import("./sync.js");

type Ended = "peer_off" | "other_pair_kind" | null;

let dir = "";
let dbPath = "";
let config = "";
const exitCode = process.exitCode;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sync-mismatch-"));
	dbPath = join(dir, "store.sqlite");
	config = join(dir, "config.json");
	writeFileSync(config, JSON.stringify({ sync_enabled: true }));
	vi.stubEnv("CODEMEM_CONFIG", config);
	const db = connect(dbPath);
	db.prepare(`INSERT INTO sync_peers(peer_device_id, name, pairing_instance_id, pinned_fingerprint,
		public_key, created_at) VALUES ('peer', 'Work\u001b laptop', 'now', 'pin', 'key', ?)`).run(
		new Date().toISOString(),
	);
	db.close();
});
afterEach(() => {
	process.exitCode = exitCode;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

const recordPass = (db: ReturnType<typeof connect>, ended: Ended) =>
	recordExchangePass(db, "peer", {
		pass: { ended, notices: null, spaces: [] },
		transport: "direct",
		pairingInstanceId: "now",
		pinnedFingerprint: "pin",
	});

async function cli(...args: string[]): Promise<string> {
	const lines: string[] = [];
	const log = vi.spyOn(console, "log").mockImplementation((...parts) => {
		lines.push(parts.map(String).join(" "));
	});
	const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		lines.push(String(chunk));
		return true;
	});
	await syncCommand.parseAsync([...args, "--db-path", dbPath], { from: "user" });
	write.mockRestore();
	log.mockRestore();
	return lines.join("\n");
}

/** What each command says after a pass that ended like this. */
async function outputs(ended: Ended) {
	mocks.pass.mockImplementation(async (db) => {
		recordPass(db, ended);
		return ended
			? { ok: false, error: `exchange_pass_${ended}`, opsIn: 0, opsOut: 0, addressErrors: [] }
			: { ok: true, opsIn: 0, opsOut: 0, addressErrors: [] };
	});
	return {
		once: await cli("once"),
		onceJson: await cli("once", "--json"),
		peers: await cli("peers"),
		peersJson: await cli("peers", "--json"),
		doctor: await cli("doctor", "--config", config),
		status: renderStatusReport(await collectStatusReport({ dbPath, config })),
	};
}

it.each([
	["peer_off", "Set `sync_exchange` to the same value on both."],
	["other_pair_kind", "Check that both use the same coordinator URL and group."],
] as const)("says what to do about %s in every output, until a pass works", async (ended, next) => {
	for (const [name, text] of Object.entries(await outputs(ended))) {
		expect(text, name).toContain(next);
		expect(text, name).not.toContain("\u001b laptop");
	}

	for (const [name, text] of Object.entries(await outputs(null)))
		expect(text, name).not.toContain(next);
});
