import { expect, it } from "vitest";
import { withCoordinatorAddress } from "./coordinator-address-config.js";
import { ADMIN_SECRET_BINDINGS_KEY } from "./coordinator-admin-secret-binding.js";

const SECRET = "test-admin-secret";

it.each([
	["the same address", "https://coord.example.test", "https://coord.example.test"],
	["a trailing slash", "https://coord.example.test", "https://coord.example.test/"],
	["capital letters in the host", "https://Coord.Example.test", "https://coord.example.test"],
	["the default port", "https://coord.example.test:443", "https://coord.example.test"],
	["surrounding spaces", " https://coord.example.test ", "https://coord.example.test"],
	[
		"the same address with a query",
		"https://coord.example.test/?a=1",
		"https://coord.example.test/?a=1",
	],
	["no scheme", "192.168.1.5:7347", "http://192.168.1.5:7347"],
])("keeps the admin secret for the same coordinator: %s", (_name, saved, next) => {
	const result = withCoordinatorAddress(
		{ sync_coordinator_url: saved, sync_coordinator_admin_secret: SECRET, sync_port: 7337 },
		next,
	);

	expect(result).toEqual({
		config: {
			sync_coordinator_url: next,
			sync_coordinator_admin_secret: SECRET,
			sync_port: 7337,
		},
		adminSecretRemoved: false,
	});
});

it.each([
	["another host", "https://coord.example.test", "https://other.example.test"],
	["another port", "https://coord.example.test", "https://coord.example.test:8443"],
	["another path", "https://coord.example.test/a", "https://coord.example.test/b"],
	["another scheme", "https://coord.example.test", "http://coord.example.test"],
	["an added fragment", "https://coord.example.test/a", "https://coord.example.test/a#"],
	["a removed fragment", "https://coord.example.test/a#b", "https://coord.example.test/a"],
	["an added question mark", "https://coord.example.test/a", "https://coord.example.test/a?"],
	["a removed question mark", "https://coord.example.test/a?", "https://coord.example.test/a"],
	["an added backslash", "https://coord.example.test", "https://coord.example.test\\"],
	["a cleared address", "https://coord.example.test", ""],
	["an empty saved address", "", "https://coord.example.test"],
	["no saved address", undefined, "https://coord.example.test"],
	["a saved address that is still empty", "", ""],
	["a saved address that can't be read", "ftp://coord.example.test", "ftp://coord.example.test"],
	["a saved address that isn't text", 7, "https://coord.example.test"],
])("removes the admin secret with the address change: %s", (_name, saved, next) => {
	const before = {
		sync_coordinator_url: saved,
		sync_coordinator_admin_secret: SECRET,
		sync_port: 7337,
	};

	const result = withCoordinatorAddress(before, next);

	const { [ADMIN_SECRET_BINDINGS_KEY]: _records, ...config } = result.config;
	expect({ ...result, config }).toEqual({
		config: { sync_coordinator_url: next, sync_port: 7337 },
		adminSecretRemoved: true,
	});
	expect(result.config).not.toHaveProperty("sync_coordinator_admin_secret");
	expect(before.sync_coordinator_admin_secret).toBe(SECRET);
});

it("removes a secret that is saved as a number", () => {
	const result = withCoordinatorAddress(
		{ sync_coordinator_admin_secret: 12345 },
		"https://coord.example.test",
	);

	expect(result).toEqual({
		config: { sync_coordinator_url: "https://coord.example.test" },
		adminSecretRemoved: true,
	});
});

it.each([[undefined], [""], ["  "], [null]])(
	"reports nothing removed when the saved secret is %j",
	(secret) => {
		const result = withCoordinatorAddress(
			{
				sync_coordinator_url: "https://coord.example.test",
				sync_coordinator_admin_secret: secret,
			},
			"https://other.example.test",
		);

		expect(result.adminSecretRemoved).toBe(false);
	},
);

it("records the old address of a secret that the address change removes", () => {
	const result = withCoordinatorAddress(
		{
			sync_coordinator_url: "https://coord.example.test",
			sync_coordinator_admin_secret: SECRET,
		},
		"https://other.example.test",
	);

	expect(result.config[ADMIN_SECRET_BINDINGS_KEY]).toEqual([
		expect.objectContaining({ url: "https://coord.example.test" }),
	]);
});
