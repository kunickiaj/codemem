import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DeviceHarness } from "./harness.js";

const dir = mkdtempSync(join(tmpdir(), "codemem-harness-"));

/** One setup for every command, because starting the devices takes longest. */
it("plants a second copy, filters a Project, and changes how devices connect", async () => {
	const harness = await DeviceHarness.open({
		dir,
		devices: ["ada", "bix"],
		spaces: { red: ["ada", "bix"], blue: ["ada", "bix"] },
		projects: { alpha: "red", beta: "red" },
	});
	try {
		await harness.write("ada", { title: "one", project: "alpha", text: "version 1" });
		expect(await harness.settle()).toBe(true);
		const received = (await harness.report("bix")).memories.one;
		expect(received).toMatchObject({ space: "red", live: true, readable: true, received: true });

		await harness.duplicate("bix", "one", "blue");

		const twice = await harness.report("bix");
		expect(twice.memories.one).toEqual(received);
		expect(twice.extraCopies).toEqual({ one: [{ ...received, space: "blue" }] });
		expect((await harness.report("ada")).extraCopies).toEqual({});
		await expect(harness.duplicate("bix", "one", "blue")).rejects.toThrow("already in blue");

		// The first copy goes, so what is left is the planted one.
		await harness.removeDuplicate("bix", "one", "red");

		const once = await harness.report("bix");
		expect(once.memories.one).toEqual({ ...received, space: "blue" });
		expect(once.extraCopies).toEqual({});
		await expect(harness.removeDuplicate("bix", "one", "blue")).rejects.toThrow("no second copy");

		await harness.filter("ada", "bix", "beta");
		await harness.write("ada", { title: "two", project: "beta", text: "version 1" });
		await harness.write("ada", { title: "three", project: "alpha", text: "version 1" });
		expect(await harness.settle()).toBe(true);

		expect(Object.keys((await harness.report("bix")).memories)).toEqual(["one", "three"]);

		// Relay carries one Space per pass, so each device needs one for each.
		await harness.connect("relay");
		await harness.write("ada", { title: "four", project: "alpha", text: "version 1" });
		expect(await harness.settle()).toBe(true);

		const overRelay = await harness.report("bix");
		expect(overRelay.attempts.ada).toEqual({ error: null, transport: "relay" });
		expect(overRelay.memories).toHaveProperty("four");

		await harness.connect("direct");
		await harness.coordinatorReachable(false);
		await harness.write("ada", { title: "five", project: "alpha", text: "version 1" });
		expect(await harness.settle()).toBe(true);
		const inOutage = await harness.report("bix");
		expect(inOutage.attempts.ada?.transport).toBe("direct");
		expect(inOutage.memories).not.toHaveProperty("five");

		await harness.coordinatorReachable(true);
		expect(await harness.settle()).toBe(true);
		expect((await harness.report("bix")).memories).toHaveProperty("five");
	} finally {
		await harness.close();
		rmSync(dir, { recursive: true, force: true });
	}
}, 120_000);
