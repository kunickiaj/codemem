import { resolveProject } from "../../core/src/project.js";

export function projectFromDirectory(directory: string): string | null {
	return resolveProject(directory) || null;
}

function cleanProject(value: string | null | undefined): string | null {
	const trimmed = value?.trim();
	return trimmed ? trimmed : null;
}

/**
 * The project label a stdio MCP server would use for `directory`:
 * CODEMEM_PROJECT wins, then the default inferred from the directory.
 */
export function resolveCallerProject(
	directory: string,
	env: NodeJS.ProcessEnv = process.env,
): string | null {
	return cleanProject(env.CODEMEM_PROJECT) ?? projectFromDirectory(directory);
}
