import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { requireRestoredAccessAdmitted, shellWord } from "./restored-access-local-check.js";
import { initTestSchema } from "./test-utils.js";

/** Runs after each look at this device's rule, with the Space that was asked about. */
const lookedAt = vi.hoisted(() => ({ after: (_scopeId: string) => {} }));

vi.mock("./scope-device-admission.js", async (load) => {
	const real = await load<typeof import("./scope-device-admission.js")>();
	return {
		...real,
		scopeDeviceRefusals: (...args: Parameters<typeof real.scopeDeviceRefusals>) => {
			const refusals = [...real.scopeDeviceRefusals(...args)];
			lookedAt.after(args[1].scopeId);
			return refusals;
		},
	};
});

const exclude = (db: InstanceType<typeof Database>, scopeId: string) =>
	db
		.prepare(
			`INSERT INTO recipient_policy_deny_overlays (canonical_project_identity, scope_id,
			 device_id, generation, reason_code, created_at, updated_at)
			 VALUES ('project', ?, 'device-1', 1, 'revoked', 'then', 'then')`,
		)
		.run(scopeId);

it("judges from the records that it looked through last, whatever another process saves", async () => {
	const directory = mkdtempSync(join(tmpdir(), "codemem-judgment-"));
	const path = join(directory, "device.sqlite");
	const db = new Database(path);
	const other = new Database(path);
	try {
		db.pragma("journal_mode = WAL");
		initTestSchema(db);
		exclude(db, "scope-a");
		let read = false;
		// After the last look for Spaces to read, the exclusion moves to a Space that wasn't read.
		lookedAt.after = (scopeId) => {
			if (!read || scopeId !== "scope-b") return;
			read = false;
			other.exec("DELETE FROM recipient_policy_deny_overlays");
			exclude(other, "scope-b");
		};
		const readers = {
			cliOption: "",
			isAdopted: async () => false,
			listSpaces: async () =>
				["scope-a", "scope-b"].map((scope_id) => ({ scope_id, label: scope_id, status: "active" })),
			listMembers: async () => {
				read = true;
				return [{ device_id: "device-1", status: "active" }];
			},
		};

		await expect(
			requireRestoredAccessAdmitted(db, readers as never, {
				groupId: "group",
				restores: () => true,
				deviceId: "device-1",
			}),
		).rejects.toMatchObject({ code: "device_refused_here" });
	} finally {
		lookedAt.after = () => {};
		db.close();
		other.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

/** Fish reads backslashes inside single quotes, so it is asked too, where it is installed. */
const shells = ["sh", "fish"].filter((shell) => spawnSync(shell, ["-c", "true"]).status === 0);

it.each([String.raw`a\\b`, "ends with\\", "it's $HOME; true", "/plain/path.sqlite"])(
	"gives a shell the suggested value as written: %s",
	(value) => {
		for (const shell of shells) {
			const received = execFileSync(shell, ["-c", `printf %s ${shellWord(value)}`]);
			expect(received.toString()).toBe(value);
		}
	},
);

it("writes a backslash outside the quotes, where every shell reads it the same", () => {
	expect(shellWord(String.raw`a\b`)).toBe(String.raw`'a'\\'b'`);
});
