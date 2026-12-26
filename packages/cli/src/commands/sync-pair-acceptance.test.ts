import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	connect,
	fingerprintPublicKey,
	initTestSchema,
	MemoryStore,
	pairAccepted,
	updatePeerAddresses,
} from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "../../../core/src/coordinator-ed25519-key-id-test-fixtures.js";
import { syncCommand } from "./sync.js";

const PEER = "peer-1";
const PAYLOAD = JSON.stringify({
	device_id: PEER,
	fingerprint: fingerprintPublicKey(CANONICAL_PUBLIC_KEY),
	public_key: CANONICAL_PUBLIC_KEY,
	addresses: ["127.0.0.1:1"],
	transports: ["noise1"],
});

let dir: string;
let dbPath: string;
let db: ReturnType<typeof connect>;
let output: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-sync-pair-acceptance-"));
	dbPath = join(dir, "mem.sqlite");
	writeFileSync(join(dir, "config.json"), "{}");
	writeFileSync(join(dir, "payload.json"), PAYLOAD);
	vi.stubEnv("CODEMEM_CONFIG", join(dir, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(dir, "keys"));
	for (const name of ["CODEMEM_SYNC_COORDINATOR_URL", "CODEMEM_SYNC_COORDINATOR_GROUP"])
		vi.stubEnv(name, undefined);
	db = connect(dbPath);
	initTestSchema(db);
	new MemoryStore(dbPath).close();
	output = "";
	vi.spyOn(console, "log").mockImplementation((line) => {
		output += `${line}\n`;
	});
	vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		output += String(chunk);
		return true;
	});
});

afterEach(() => {
	db.close();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

async function run(name: "pair" | "doctor", ...args: string[]) {
	const command = syncCommand.commands.find((candidate) => candidate.name() === name);
	if (!command) throw new Error(`sync ${name} command missing`);
	for (const option of command.options)
		command.setOptionValueWithSource(option.attributeName(), undefined, "default");
	output = "";
	await command.parseAsync([...args, "--db-path", dbPath], { from: "user" });
	return output;
}

function savePairingOnly() {
	updatePeerAddresses(db, PEER, ["127.0.0.1:1"], {
		pinnedFingerprint: fingerprintPublicKey(CANONICAL_PUBLIC_KEY),
		publicKey: CANONICAL_PUBLIC_KEY,
		replaceTrust: true,
	});
}

it.each([
	["--accept", () => PAYLOAD],
	["--accept-file", () => join(dir, "payload.json")],
])("sync pair %s records the acceptance and says what it allows", async (flag, value) => {
	const printed = await run("pair", flag, value());

	expect(pairAccepted(db, PEER)).toBe(true);
	expect(printed).toContain("Only pair devices you own.");
});

it("sync doctor lists a pairing that waits to be accepted, and no longer once it is", async () => {
	savePairingOnly();
	const waiting = JSON.parse(await run("doctor", "--json")) as Record<string, unknown>;
	expect(waiting.pairings_awaiting_acceptance).toEqual([PEER]);
	expect(await run("doctor")).toContain("Waiting for you to accept: peer-1.");

	await run("pair", "--accept", PAYLOAD);

	const done = JSON.parse(await run("doctor", "--json")) as Record<string, unknown>;
	expect(done.pairings_awaiting_acceptance).toEqual([]);
});
