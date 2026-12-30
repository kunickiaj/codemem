import * as core from "@codemem/core";
import { Command } from "commander";
import { expect, it, vi } from "vitest";
import { useAdminSecretOptions } from "./admin-secret-options.js";

vi.mock("@codemem/core", () => ({
	allowTypedAdminSecret: vi.fn(),
	useAdminSecretConfig: vi.fn(),
}));

it("tells core about the config file and the typed admin secret before a command runs", async () => {
	const program = new Command().exitOverride();
	program
		.command("admin")
		.option("-c, --config <path>")
		.option("--admin-secret <secret>")
		.action(() => {});
	useAdminSecretOptions(program);

	await program.parseAsync(["admin", "--config", "given.json", "--admin-secret", "typed"], {
		from: "user",
	});

	expect(core.useAdminSecretConfig).toHaveBeenCalledWith("given.json");
	expect(core.allowTypedAdminSecret).toHaveBeenCalledWith("typed");
});
