import { expect, test } from "vitest";
import { assertOwnPort, DEFAULT_SERVICE_PORTS, dropCoordinatorVariables, ownPort } from "./own-ports.mjs";

test("a smoke run refuses the default ports and an unset one", () => {
	for (const port of [...DEFAULT_SERVICE_PORTS, "7337", "38888", undefined, 0])
		expect(() => assertOwnPort(port, "a device")).toThrow("a port of its own");
	expect(assertOwnPort("41000", "a device")).toBe(41000);
});

test("gives a port that isn't a default one", async () => {
	expect(DEFAULT_SERVICE_PORTS).not.toContain(await ownPort());
});

test("drops the coordinator variables", () => {
	const env = { CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET: "x", CODEMEM_SYNC_COORDINATOR_URL: "y", PATH: "z" };
	dropCoordinatorVariables(env);
	expect(env).toEqual({ PATH: "z" });
});
