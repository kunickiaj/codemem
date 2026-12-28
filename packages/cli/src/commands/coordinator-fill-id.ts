/**
 * `codemem coordinator domain fill-coordinator-id`: writes the coordinator's own ID on a Sharing
 * domain that was created without one, and on its members. It shows the rows first, and writes
 * only what was shown: a terminal asks, and any other caller passes the preview's digest back.
 */
import * as p from "@clack/prompts";
import {
	CoordinatorUrlRefusedError,
	coordinatorRemoteTarget,
	coordinatorSpaceCoordinatorIdAction,
	readCodememConfigFile,
	readCodememConfigFileAtPath,
	SpaceCoordinatorIdError,
	type SpaceCoordinatorIdPreview,
} from "@codemem/core";
import { Command } from "commander";
import { helpStyle } from "../help-style.js";
import { addConfigOption, addJsonOption, emitJsonError } from "../shared-options.js";

interface Options {
	config?: string;
	digest?: string;
	json?: boolean;
	undo?: boolean;
}

const MESSAGES: Record<string, string> = {
	configuration_unavailable:
		"Set the coordinator URL and the admin secret in the codemem config. CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET also sets the secret.",
	coordinator_id_not_configured:
		"This coordinator has no ID in its configuration. Set one, restart it, then try again.",
	group_not_found: "The coordinator has no such group.",
	group_archived: "The group is archived.",
	scope_not_found: "The group has no such Sharing domain.",
	group_access_frozen: "The group's access is being moved to the coordinator.",
	scope_membership_managed: "The coordinator already manages this Sharing domain's access.",
	scope_membership_authority_unavailable:
		"The coordinator can't read who manages this Sharing domain's access.",
	scope_has_coordinator_id: "This Sharing domain already has a coordinator ID.",
	scope_coordinator_id_differs: "This Sharing domain doesn't have this coordinator's ID.",
	group_coordinator_id_differs: "Other Sharing domains of the group have a different ID",
	current_devices_would_change: "The change would add or end access for these devices",
	member_has_coordinator_id: "These members already have a coordinator ID",
	preview_changed: "The Sharing domain, its members or its group changed after the preview.",
	invalid_admin_secret: "The coordinator didn't accept the admin secret.",
	coordinator_outdated: "Update the coordinator. This version can't fill in a coordinator ID.",
};
const UNKNOWN =
	"Couldn't confirm whether the ID was changed. Run the command again to see the current state.";

const canPrompt = (options: Options) =>
	!options.json && Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY);

function target(options: Options) {
	const config = options.config
		? readCodememConfigFileAtPath(options.config)
		: readCodememConfigFile();
	const { remoteUrl, adminSecret } = coordinatorRemoteTarget(config);
	if (!remoteUrl || !adminSecret)
		throw new SpaceCoordinatorIdError("configuration_unavailable", []);
	return { remoteUrl, adminSecret };
}

const safe = (value: unknown) =>
	String(value ?? "none").replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " ");

function previewLines({ before, after, current_devices }: SpaceCoordinatorIdPreview): string[] {
	const { scope, members } = before;
	return [
		`Sharing domain: ${safe(scope.label)} (${safe(scope.scope_id)})`,
		`Coordinator ID: ${safe(scope.coordinator_id)} -> ${safe(after.scope.coordinator_id)}`,
		`Members: ${members.length}. Their coordinator ID changes the same way.`,
		...members.map(
			(member) =>
				`  ${safe(member.device_id)}: ${safe(member.role)}, ${safe(member.status)}, epoch ${safe(member.membership_epoch)}`,
		),
		`Current members, before and after: ${current_devices.map(safe).join(", ") || "none"}`,
	];
}

function fail(options: Options, error: unknown, writing: boolean): void {
	const known = error instanceof SpaceCoordinatorIdError ? error : null;
	const refusedUrl = error instanceof CoordinatorUrlRefusedError ? error : null;
	const code = refusedUrl?.refusal ?? known?.code ?? "coordinator_id_change_unavailable";
	const reason = refusedUrl?.message ?? MESSAGES[code];
	const ids = known?.ids.length ? `: ${known.ids.map(safe).join(", ")}.` : "";
	const unread = writing ? UNKNOWN : "Couldn't reach the coordinator, or it couldn't answer.";
	const message = reason ? `${reason}${ids} Nothing was changed.` : unread;
	if (options.json) {
		emitJsonError(code, message);
		return;
	}
	p.log.error(message);
	process.exitCode = 1;
}

async function confirmed(options: Options, preview: SpaceCoordinatorIdPreview) {
	console.log(previewLines(preview).join("\n"));
	if (!canPrompt(options)) {
		p.log.info(`Nothing was changed. To write this, run it again with --digest ${preview.digest}`);
		return false;
	}
	const approved = await p.confirm({
		message: options.undo ? "Take the ID out?" : "Fill in the ID?",
		initialValue: false,
	});
	if (approved === true) return true;
	p.log.info("Nothing was changed.");
	return false;
}

async function fillCoordinatorId(group: string, domain: string, options: Options) {
	let writing = false;
	try {
		const undo = options.undo === true;
		const change = { ...target(options), groupId: group.trim(), scopeId: domain.trim(), undo };
		let digest = options.digest?.trim();
		if (digest === undefined) {
			const preview = await coordinatorSpaceCoordinatorIdAction(change);
			if (options.json) {
				console.log(JSON.stringify({ applied: false, ...preview }, null, 2));
				return;
			}
			if (!(await confirmed(options, preview))) return;
			digest = preview.digest;
		}
		writing = true;
		const applied = await coordinatorSpaceCoordinatorIdAction({ ...change, digest });
		if (options.json) console.log(JSON.stringify({ applied: true, ...applied }, null, 2));
		else
			p.log.success(
				undo ? "The coordinator ID was taken out." : "The coordinator ID was filled in.",
			);
	} catch (error) {
		fail(options, error, writing);
	}
}

export function buildCoordinatorFillIdCommand(): Command {
	const command = new Command("fill-coordinator-id")
		.configureHelp(helpStyle)
		.description("Fill in the coordinator's ID on a Sharing domain that has none")
		.argument("<group>", "group id")
		.argument("<scope-id>", "Sharing domain ID")
		.option("--undo", "take the coordinator's ID out again")
		.option("--digest <digest>", "write the preview that has this digest, without asking");
	addConfigOption(command);
	addJsonOption(command);
	return command.action(fillCoordinatorId);
}
