import { afterEach, expect, it, vi } from "vitest";
import {
	FORGETTABLE,
	forgettableAtEachPoint,
	REASSIGNED_REFUSAL,
} from "../../core/src/reassigned-device-test-fixtures.js";
import { callCodememToolLocally } from "./local-call.js";

const check = vi.hoisted(() => ({ on: true }));
vi.mock("../../core/src/memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

afterEach(() => vi.restoreAllMocks());

it.each([false, true])(
	"forgets the same memories at every point, with the check %s",
	{
		timeout: 20_000,
	},
	async (on) => {
		check.on = on;
		const refusals = new Set<string>();
		const answers = await forgettableAtEachPoint(async (store, memory_id) => {
			const result = await callCodememToolLocally(store, "memory_forget", { memory_id });
			if (!result.ok) refusals.add(JSON.stringify(result));
			return result.ok;
		});
		expect(answers).toEqual(FORGETTABLE);
		if (!on) return;
		expect(refusals.size).toBe(1);
		expect([...refusals][0]).toContain(REASSIGNED_REFUSAL.message);
		expect([...refusals][0]).toContain(REASSIGNED_REFUSAL.code);
	},
);
