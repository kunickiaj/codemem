import { afterEach, expect, it, vi } from "vitest";
import {
	FORGETTABLE,
	forgettableAtEachPoint,
	REASSIGNED_REFUSAL,
} from "../../../core/src/reassigned-device-test-fixtures.js";
import { forgetMemoryCommand } from "./memory.js";

const check = vi.hoisted(() => ({ on: true }));
vi.mock("../../../core/src/memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

const exitCode = process.exitCode;
afterEach(() => {
	process.exitCode = exitCode;
	vi.restoreAllMocks();
});

it.each([false, true])(
	"forgets the same memories at every point, with the check %s",
	{
		timeout: 20_000,
	},
	async (on) => {
		check.on = on;
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const refusals = new Set<unknown>();
		const answers = await forgettableAtEachPoint(async (store, id) => {
			const args = [String(id), "--db-path", store.dbPath, "--json"];
			await forgetMemoryCommand.parseAsync(args, { from: "user" });
			const { status, ...refusal } = JSON.parse(String(log.mock.lastCall?.[0]));
			if (status !== "forgotten") refusals.add(JSON.stringify(refusal));
			return status === "forgotten";
		});
		expect(answers).toEqual(FORGETTABLE);
		const { code, message } = REASSIGNED_REFUSAL;
		if (on) expect([...refusals]).toEqual([JSON.stringify({ error: code, message })]);
	},
);
