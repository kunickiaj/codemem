import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createArtifactDir, writeArtifact } from "./artifacts.js";
import { ComposeManager } from "./compose.js";

export interface ScenarioContext {
	artifactsDir: string;
	compose: ComposeManager;
	keepStackOnFailure: boolean;
	recordNote(name: string, contents: string): void;
	captureFailure(error: unknown): void;
}

export function handleScenarioFailure(ctx: ScenarioContext, error: unknown): void {
	ctx.captureFailure(error);
	ctx.compose.logs("99-compose-logs-on-failure", true);
	if (ctx.keepStackOnFailure) {
		ctx.compose.captureDetachedLogs("99");
		return;
	}
	ctx.compose.down("98-compose-down-on-failure", true);
}

function projectNameForScenario(name: string): string {
	return `codemem-e2e-${name.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}`;
}

export function createScenarioContext(name: string): ScenarioContext {
	const quiescenceOnly = name === "projectMoves" && process.env.CODEMEM_E2E_PROJECT_MOVE_QUIESCENCE === "1";
	const localSources = name === "projectMoves" && process.env.CODEMEM_E2E_PROJECT_MOVE_LOCAL_SOURCES === "1";
	const useLocalFixture = quiescenceOnly || localSources;
	if (useLocalFixture && process.env.CODEMEM_E2E_BUILD === "1")
		throw new Error("Project move rehearsal requires a prebuilt local fixture image");
	const projectName = localSources ? `${name}-upgrade` : name;
	const artifactsDir = createArtifactDir(name);
	mkdirSync(resolve(artifactsDir, "db"), { recursive: true });
	const compose = new ComposeManager({
		composeFiles: [
			resolve("docker-compose.e2e.yml"),
			...(useLocalFixture ? [resolve("docker-compose.e2e-quiescence.yml")] : []),
			...(name === "spaceMigration" ? [resolve("docker-compose.e2e-space-migration.yml")] : []),
		],
		artifactsDir,
		projectName: projectNameForScenario(quiescenceOnly ? `${name}-quiescence` : projectName),
	});
	return {
		artifactsDir,
		compose,
		keepStackOnFailure: process.env.CODEMEM_E2E_KEEP_STACK === "1",
		recordNote(noteName: string, contents: string) {
			writeArtifact(artifactsDir, noteName, contents);
		},
		captureFailure(error: unknown) {
			const message = error instanceof Error ? `${error.stack ?? error.message}` : String(error);
			writeArtifact(artifactsDir, "failure.txt", message);
		},
	};
}
