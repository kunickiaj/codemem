import { Command } from "commander";
import { helpStyle } from "../help-style.js";
import { buildSpaceMigrationCommands } from "./sync-migration-space.js";

export function buildSyncMigrationCommand(): Command {
	const migration = new Command("migration")
		.configureHelp(helpStyle)
		.description("Move older Spaces into Projects with the same people");
	for (const command of buildSpaceMigrationCommands()) migration.addCommand(command);
	return migration;
}
