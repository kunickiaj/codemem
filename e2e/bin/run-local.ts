import type { ComposeTimingSummary } from "../lib/compose.js";
import { createScenarioContext, handleScenarioFailure } from "../lib/scenario-context.js";
import { runBootstrapScenario } from "../scenarios/bootstrap.js";
import { runCoordinatorScenario } from "../scenarios/coordinator.js";
import { runCoordinatorFreeScenario } from "../scenarios/coordinator-free.js";
import { runDirectSyncScenario } from "../scenarios/direct-sync.js";
import { runFleetCleanupScenario } from "../scenarios/fleet-cleanup.js";
import { runFleetReadyScenario } from "../scenarios/fleet-ready.js";
import { runFleetSmokeScenario } from "../scenarios/fleet-smoke.js";
import { runLegacyTeamMigrationScenario } from "../scenarios/legacy-team-migration.js";
import { runPreSyncShareScenario } from "../scenarios/pre-sync-share.js";
import { runProjectMovesScenario } from "../scenarios/project-moves.js";
import { runProjectSharingScenario } from "../scenarios/project-sharing.js";
import { runProjectWithdrawalScenario } from "../scenarios/project-withdrawal.js";
import { runSharingDomainsScenario } from "../scenarios/sharing-domains.js";
import { runSmokeScenario } from "../scenarios/smoke.js";
import {
	runTeamInvitationScenario,
	TEAM_INVITATION_COMPOSE,
	TEAM_INVITATION_WORKER_COMPOSE,
} from "../scenarios/team-invitation.js";
import { runTeamInvitationRepeatsScenario } from "../scenarios/team-invitation-repeats.js";
import { runViewerOnboardingScenario } from "../scenarios/viewer-onboarding.js";

const scenarios = {
	bootstrap: runBootstrapScenario,
	coordinator: runCoordinatorScenario,
	coordinatorFree: runCoordinatorFreeScenario,
	directSync: runDirectSyncScenario,
	fleetCleanup: runFleetCleanupScenario,
	fleetReady: runFleetReadyScenario,
	fleetSmoke: runFleetSmokeScenario,
	legacyTeamMigration: runLegacyTeamMigrationScenario,
	preSyncShare: runPreSyncShareScenario,
	projectMoves: runProjectMovesScenario,
	projectSharing: runProjectSharingScenario,
	projectWithdrawal: runProjectWithdrawalScenario,
	sharingDomains: runSharingDomainsScenario,
	smoke: runSmokeScenario,
	teamInvitation: runTeamInvitationScenario,
	teamInvitationWorker: runTeamInvitationScenario,
	teamInvitationRepeats: runTeamInvitationRepeatsScenario,
	teamInvitationRepeatsWorker: runTeamInvitationRepeatsScenario,
	viewerOnboarding: runViewerOnboardingScenario,
} as const;

/** Compose files that change the stack for one scenario. */
const extraComposeFiles: Partial<Record<ScenarioName, readonly string[]>> = {
	teamInvitation: [TEAM_INVITATION_COMPOSE],
	teamInvitationWorker: [TEAM_INVITATION_COMPOSE, TEAM_INVITATION_WORKER_COMPOSE],
	teamInvitationRepeats: [TEAM_INVITATION_COMPOSE],
	teamInvitationRepeatsWorker: [TEAM_INVITATION_COMPOSE, TEAM_INVITATION_WORKER_COMPOSE],
};

const processRef = globalThis as typeof globalThis & {
	process: { env: Record<string, string | undefined>; argv: string[]; exitCode?: number };
};

type ScenarioName = keyof typeof scenarios;

interface CliOptions {
	scenarioName: ScenarioName | "list" | "--help" | "-h";
	json: boolean;
}

function parseCliArgs(argv: string[]): CliOptions {
	let scenarioName: CliOptions["scenarioName"] = "smoke";
	let json = processRef.process.env.CODEMEM_E2E_JSON === "1";
	let sawScenarioName = false;
	for (const arg of argv) {
		if (arg === "--") {
			continue;
		}
		if (arg === "--json") {
			json = true;
			continue;
		}
		if (arg === "--help" || arg === "-h" || arg === "list") {
			if (sawScenarioName) {
				throw new Error(`Unexpected extra scenario: ${arg}`);
			}
			scenarioName = arg as CliOptions["scenarioName"];
			sawScenarioName = true;
			continue;
		}
		if (arg.startsWith("-")) {
			throw new Error(`Unknown option: ${arg}`);
		}
		if (!arg.startsWith("-")) {
			if (sawScenarioName) {
				throw new Error(`Unexpected extra scenario: ${arg}`);
			}
			scenarioName = arg as CliOptions["scenarioName"];
			sawScenarioName = true;
		}
	}
	return { scenarioName, json };
}

function printUsage(): void {
	console.log("Usage: pnpm run e2e -- <scenario>");
	console.log("Scenarios:");
	for (const name of Object.keys(scenarios)) {
		console.log(`  - ${name}`);
	}
}

function printTimings(timings: ComposeTimingSummary, options: { failed?: boolean } = {}): void {
	const slowest = timings.slowest
		.map(
			({ artifactName, durationMs, status }) =>
				`${artifactName}: ${durationMs}ms (status ${status})`,
		)
		.join(", ");
	const message = `Command timings: ${timings.count} commands, ${timings.totalCommandMs}ms summed (excludes waits). Slowest: ${slowest || "none"}`;
	if (options.failed) {
		console.error(message);
		return;
	}
	console.log(message);
}

async function main(): Promise<void> {
	const { scenarioName, json } = parseCliArgs(processRef.process.argv.slice(2));
	if (scenarioName === "list") {
		printUsage();
		return;
	}
	if (scenarioName === "--help" || scenarioName === "-h") {
		printUsage();
		return;
	}
	const scenario = scenarios[scenarioName as ScenarioName];
	if (!scenario) {
		printUsage();
		throw new Error(`Unknown scenario: ${scenarioName}`);
	}

	const ctx = createScenarioContext(scenarioName, extraComposeFiles[scenarioName]);
	if (json) {
		console.log(
			JSON.stringify({
				status: "starting",
				scenario: scenarioName,
				artifactsDir: ctx.artifactsDir,
			}),
		);
	} else {
		console.log(`Running E2E scenario '${scenarioName}'`);
		console.log(`Artifacts: ${ctx.artifactsDir}`);
	}
	try {
		await scenario(ctx);
		ctx.compose.captureDetachedLogs("99");
		if (json) {
			console.log(
				JSON.stringify({
					status: "passed",
					scenario: scenarioName,
					artifactsDir: ctx.artifactsDir,
					timings: ctx.compose.getTimingSummary(),
				}),
			);
		} else {
			console.log(`Scenario '${scenarioName}' passed. Artifacts: ${ctx.artifactsDir}`);
			printTimings(ctx.compose.getTimingSummary());
		}
	} catch (error) {
		handleScenarioFailure(ctx, error);
		if (json) {
			console.error(
				JSON.stringify({
					status: "failed",
					scenario: scenarioName,
					artifactsDir: ctx.artifactsDir,
					error: error instanceof Error ? error.message : String(error),
					timings: ctx.compose.getTimingSummary(),
				}),
			);
		} else {
			console.error(`Scenario '${scenarioName}' failed. Artifacts: ${ctx.artifactsDir}`);
			printTimings(ctx.compose.getTimingSummary(), { failed: true });
		}
		throw error;
	}
}

void main().catch((error) => {
	console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
	processRef.process.exitCode = 1;
});
