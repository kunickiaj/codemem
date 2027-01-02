/**
 * Coordinator CLI commands — manage coordinator invites, join requests, and relay server.
 *
 * Extracted from sync.ts to give coordinator admin its own top-level group
 * per cli-design-conventions.md (operator/admin surfaces belong in their own group).
 *
 * buildCoordinatorCommand() is a factory that creates a fresh command tree.
 * Each tree owns its resource groups and actions. Commander re-parents commands
 * on addCommand, so instances cannot be shared between parents.
 */

import { readFileSync } from "node:fs";

import * as p from "@clack/prompts";
import {
	ADMIN_SECRET_REMOVED_MESSAGE,
	COORDINATOR_FREE_BINDING_UNVERIFIED,
	COORDINATOR_FREE_WITNESS_UNAVAILABLE,
	COORDINATOR_JOIN_CONFIRMATION_REQUIRED,
	CoordinatorJoinConfirmationRequiredError,
	type CoordinatorJoinPairedPreview,
	coordinatorCreateGroupAction,
	coordinatorCreateScopeAction,
	coordinatorDisableDeviceAction,
	coordinatorImportInviteAction,
	coordinatorListBootstrapGrantsAction,
	coordinatorListGroupsAction,
	coordinatorListJoinRequestsAction,
	coordinatorListScopeMembershipsAction,
	coordinatorListScopesAction,
	coordinatorRemoveDeviceAction,
	coordinatorRenameDeviceAction,
	coordinatorReviewInviteAction,
	coordinatorRevokeBootstrapGrantAction,
	coordinatorRevokeScopeMembershipAction,
	createBetterSqliteCoordinatorApp,
	DEFAULT_COORDINATOR_DB_PATH,
	fingerprintPublicKey,
	INVITE_ADMIN_SECRET_VARIABLE_SET,
	PERSON_INVITATION_LINKS_ACCEPTED,
	parsePersonInvitationLink,
	RestoredAccessRefusedError,
} from "@codemem/core";
import { serve as honoServe } from "@hono/node-server";
import { Command, Option } from "commander";
import { helpStyle } from "../help-style.js";
import {
	addConfigOption,
	addDbOption,
	addJsonOption,
	emitJsonError,
	resolveDbOpt,
} from "../shared-options.js";
import { buildCoordinatorAdoptCommand } from "./coordinator-adopt.js";
import {
	buildCoordinatorAccountSchemaCommand,
	buildCoordinatorAuthSchemaCommand,
} from "./coordinator-auth-schema.js";
import { buildCoordinatorD1BaselineCommand } from "./coordinator-d1-baseline.js";
import { buildCoordinatorDiagnoseTeamSetupCommand } from "./coordinator-diagnose-team-setup.js";
import { buildCoordinatorDomainAccessCommand } from "./coordinator-domain-access.js";
import { buildCoordinatorDomainGiveBackCommand } from "./coordinator-domain-give-back.js";
import { buildCoordinatorEnableDeviceCommand } from "./coordinator-enable-device.js";
import { buildCoordinatorEnrollOwnerCommand } from "./coordinator-enroll-owner.js";
import { buildCoordinatorExportRefusalsCommand } from "./coordinator-export-refusals.js";
import { buildCoordinatorFillIdCommand } from "./coordinator-fill-id.js";
import { buildCoordinatorGrantIdentityGroupCommand } from "./coordinator-grant-identity-group.js";
import { acceptInvitationLink } from "./coordinator-invitation-accept-link.js";
import { buildCoordinatorInvitationCreateCommand } from "./coordinator-invitation-create.js";
import { COORDINATOR_JOIN_WARNING, pairedDeliveryLossLines } from "./coordinator-join-preview.js";
import { buildCoordinatorLinkAccountCommand } from "./coordinator-link-account.js";
import { buildCoordinatorDeviceListCommand } from "./coordinator-list-removed.js";
import { buildCoordinatorPreviewAdoptionCommand } from "./coordinator-preview-adoption.js";
import { buildCoordinatorProjectCommand } from "./coordinator-project.js";
import { buildCoordinatorQualifyOwnerCommand } from "./coordinator-qualify-owner.js";
import { buildCoordinatorRecordTokenFloorCommand } from "./coordinator-record-token-floor.js";
import { buildCoordinatorReviewDeviceOwnerCommand } from "./coordinator-review-device-owner.js";
import { buildCoordinatorRevokeDeviceCommand } from "./coordinator-revoke-device.js";
import { buildCoordinatorTeamConnectCommand } from "./coordinator-team-connect.js";
import { buildCoordinatorTeamDeviceCommands } from "./coordinator-team-devices.js";
import { buildCoordinatorTeamRemovePersonCommand } from "./coordinator-team-remove-person.js";
import { buildCoordinatorTeamShareCommand } from "./coordinator-team-share.js";
import {
	enrollDeviceHere,
	grantDeviceHere,
	reviewJoinRequestHere,
	updateScopeHere,
} from "./this-device-db.js";

function readCoordinatorPublicKey(opts: { publicKey?: string; publicKeyFile?: string }): string {
	const inline = String(opts.publicKey ?? "").trim();
	const filePath = String(opts.publicKeyFile ?? "").trim();
	if (inline && filePath) throw new Error("Use only one of --public-key or --public-key-file");
	if (filePath) {
		const text = readFileSync(filePath, "utf8").trim();
		if (!text) throw new Error(`Public key file is empty: ${filePath}`);
		return text;
	}
	if (!inline) throw new Error("Public key required via --public-key or --public-key-file");
	return inline;
}

function parseOptionalInteger(value: string | undefined, name: string): number | null {
	if (value == null || !String(value).trim()) return null;
	const parsed = Number.parseInt(String(value), 10);
	if (!Number.isFinite(parsed)) throw new Error(`${name} must be an integer`);
	return parsed;
}

function formatImportInviteError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const recipientInviteReviewGuidance =
		"Review this invitation with codemem coordinator invitation accept <invite> --review, then accept with --reviewed-onboarding-digest <digest> using the same profile and device name. You can also review and accept through the Viewer with codemem service start.";
	switch (message) {
		case "invite_already_bound":
			return "This invite was already used. Ask the sender for a new one.";
		case "invite_expired":
			return "This invite has expired. Ask the sender for a new one.";
		case "invite_invalid":
			return "This invite is invalid. Copy the full invite and try again.";
		case "recipient_display_name_invalid":
			return "Recipient Identity name is invalid. Rerun with --recipient-name <name>.";
		case "recipient_display_name_required":
			return "Recipient Identity name is required. Rerun with --recipient-name <name>.";
		case "recipient_display_name_too_long":
			return "Recipient Identity name is too long. Rerun with --recipient-name <name> using 120 characters or fewer.";
		case "recipient_identity_in_use":
			return "Another device already uses this Identity. On that device, run codemem coordinator invitation create --add-device and accept that invitation here. Then accept this invitation again.";
		case "invite_coordinator_url_refused":
			return "This invitation points to a coordinator address codemem does not use. Ask the owner for an invitation from an https:// coordinator.";
		case INVITE_ADMIN_SECRET_VARIABLE_SET:
			return "CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET is set, but this device has no saved coordinator address. Unset the variable, then run this command again.";
		case "device_disabled":
			return "An admin turned this device off in this coordinator group. Ask them to turn it on with codemem coordinator device enable.";
		case "device_display_name_invalid":
			return "Device name is invalid. Rerun with --device-name <name>.";
		case "device_display_name_required":
			return "Device name is required. Rerun with --device-name <name>.";
		case "device_display_name_too_long":
			return "Device name is too long. Rerun with --device-name <name> using 120 characters or fewer.";
		case "add_device_invite_self_acceptance_forbidden":
		case "invite_identity_conflict":
		case "recipient_invite_intent_mismatch":
		case "recipient_invite_review_unavailable":
		case "reviewed_onboarding_digest_required":
		case "reviewed_onboarding_stale":
			return recipientInviteReviewGuidance;
		case "invite_review_profile_required":
			return "Invite review needs an initialized device and matching keys. Run codemem sync pair --payload-only with the intended --db-path, --config, and CODEMEM_KEYS_DIR first, then review that profile with --keys-dir.";
		case "recipient_invite_review_required":
			return "Only Team/add-device recipient invitations need --review. Import this legacy invitation without --review.";
		case "invite_inspection_transport_failed":
			return "Could not inspect the invitation at its coordinator. Check network access and use the original coordinator URL; redirects are not accepted.";
		case "invite_coordinator_conflict":
			return "This profile already uses another coordinator. Use the intended device profile and review again.";
		default:
			return message;
	}
}

interface ImportInviteOptions {
	db?: string;
	dbPath?: string;
	keysDir?: string;
	config?: string;
	recipientName?: string;
	deviceName?: string;
	review?: boolean;
	reviewedOnboardingDigest?: string;
	confirmCoordinatorJoin?: boolean;
	json?: boolean;
}

function inviteImportProfile(invite: string, opts: ImportInviteOptions) {
	return {
		inviteValue: invite,
		dbPath: resolveDbOpt(opts) ?? null,
		keysDir: opts.keysDir ?? null,
		configPath: opts.config ?? null,
		recipientDisplayName: opts.recipientName?.trim() || null,
		deviceDisplayName: opts.deviceName?.trim() || null,
		confirmCoordinatorJoin: opts.confirmCoordinatorJoin === true,
	};
}

async function acceptInviteWithProfileCheck(
	profile: ReturnType<typeof inviteImportProfile>,
	reviewedOnboardingDigest: string | undefined,
) {
	const digest = reviewedOnboardingDigest?.trim() || null;
	if (digest) {
		const review = await coordinatorReviewInviteAction(profile);
		if (review.reviewed_onboarding_digest !== digest) throw new Error("reviewed_onboarding_stale");
	}
	return coordinatorImportInviteAction({ ...profile, reviewedOnboardingDigest: digest });
}

/** A refusal by this device's own rule keeps its code. */
const failureCode = (error: unknown, fallback: string) =>
	error instanceof RestoredAccessRefusedError ? error.code : fallback;

/** A local coordinator names the refusal alone, and a remote one after its status. */
function joinReviewFailure(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	if (/(^|: )device_id_invalid$/u.test(message))
		return "The device ID in this request contains hidden or control characters, or is longer than 256 characters. Deny the request and ask the person to join again.";
	if (!/(^|: )device_disabled$/u.test(message)) return message;
	return "An admin turned this device, or another device with the same key, off in this group. Turn it on first, then approve the request.";
}

function enrollFailure(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return ENROLL_FAILURES.get(message) ?? message;
}

function reportFailure(opts: { json?: boolean }, code: string, message: string): void {
	if (opts.json) {
		emitJsonError(code, message);
		return;
	}
	p.log.error(message);
	process.exitCode = 1;
}

const ENROLL_DEVICE_OFF =
	"This device, or another device with the same key, is turned off in this group. Find it with codemem coordinator device list <group> --include-disabled, then turn it on with codemem coordinator device enable <group> <device-id>.";

const ENROLL_FAILURES = new Map([
	["device_disabled", ENROLL_DEVICE_OFF],
	[
		"display_name_invalid",
		"The device name contains hidden or control characters. Use another name with --name.",
	],
	[
		"display_name_too_long",
		"The device name is longer than 120 characters. Use a shorter one with --name.",
	],
	[
		"device_id_invalid",
		"The device ID contains hidden or control characters, or is longer than 256 characters. Copy it again from that device.",
	],
]);

function addInviteAcceptOptions(command: Command): void {
	addDbOption(command);
	addConfigOption(command);
	addJsonOption(command);
	command.option(
		"--confirm-coordinator-join",
		"Join even though it permanently turns off syncing without a coordinator for this device's key",
	);
}

/** The invitation is fine; this device couldn't record the join before sending it. */
function explainRecordFailure(error: unknown): never {
	if (error instanceof Error && error.message === COORDINATOR_FREE_WITNESS_UNAVAILABLE) {
		throw new Error(
			"codemem couldn't save this device's coordinator record. Unlock or repair the keychain, or make the codemem keys folder writable, then try again.",
		);
	}
	if (error instanceof Error && error.message === COORDINATOR_FREE_BINDING_UNVERIFIED) {
		throw new Error(
			"codemem couldn't check this device's coordinator record because a file in the codemem keys folder is missing or damaged. Restore the keys folder that belongs with this database, then try again.",
		);
	}
	throw error;
}

/** A join that needs confirmation it didn't get, with what paired devices would lose. */
class JoinNotConfirmedError extends Error {
	constructor(
		message: string,
		readonly preview: CoordinatorJoinPairedPreview,
	) {
		super(message);
	}
}

/** Accepts after the user confirms a join that turns off syncing without a coordinator. */
async function acceptInviteWithJoinConfirmation(
	profile: ReturnType<typeof inviteImportProfile>,
	opts: Pick<ImportInviteOptions, "json" | "reviewedOnboardingDigest">,
) {
	const accept = (accepted: typeof profile) =>
		acceptInviteWithProfileCheck(accepted, opts.reviewedOnboardingDigest).catch(
			explainRecordFailure,
		);
	try {
		return await accept(profile);
	} catch (error) {
		if (!(error instanceof Error) || error.message !== COORDINATOR_JOIN_CONFIRMATION_REQUIRED)
			throw error;
		const preview =
			error instanceof CoordinatorJoinConfirmationRequiredError
				? error.preview
				: { paired_devices: [] };
		const losses = pairedDeliveryLossLines(preview);
		if (opts.json || !process.stdin.isTTY) {
			const hint = `${COORDINATOR_JOIN_WARNING} To join, run the command again with --confirm-coordinator-join.`;
			throw new JoinNotConfirmedError([...losses, hint].join("\n"), preview);
		}
		if (losses.length > 0) p.log.warn(losses.join("\n"));
		const confirmed = await p.confirm({
			message: `${COORDINATOR_JOIN_WARNING} Join this coordinator?`,
			initialValue: false,
		});
		if (confirmed !== true) throw new Error("Invitation not accepted.");
		return accept({ ...profile, confirmCoordinatorJoin: true });
	}
}

function reportInviteAcceptFailure(err: unknown, opts: { json?: boolean }): void {
	const message = formatImportInviteError(err);
	if (opts.json && err instanceof JoinNotConfirmedError) {
		// Scripts read the paired devices that would stop receiving memories from this device.
		console.log(JSON.stringify({ error: "import_invite_failed", message, ...err.preview }));
		process.exitCode = 1;
		return;
	}
	if (opts.json) {
		emitJsonError("import_invite_failed", message);
		return;
	}
	p.log.error(message);
	process.exitCode = 1;
}

function rejectConflictingInviteReviewOptions(opts: {
	review?: boolean;
	reviewedOnboardingDigest?: string;
	json?: boolean;
}): boolean {
	if (!opts.review || opts.reviewedOnboardingDigest === undefined) return false;
	const message = "Use --review or --reviewed-onboarding-digest, not both.";
	if (opts.json) emitJsonError("usage_error", message);
	else p.log.error(message);
	process.exitCode = 2;
	return true;
}

/** Acceptance alone gives no access where an admin manages it, and this device can't tell. */
const ACCEPTED_NEXT_STEPS = new Map<unknown, string>([
	[
		"team_member",
		"If an admin manages access, sign in on this device next (codemem coordinator account link <group>). Then the admin adds you to the Team.",
	],
	[
		"add_device",
		"If an admin manages access, sign in on this device next (codemem coordinator account link <group>). The admin may also need to include it.",
	],
]);

function printInviteAccepted(result: Awaited<ReturnType<typeof coordinatorImportInviteAction>>) {
	p.intro("codemem coordinator invitation accept");
	p.log.success(`Invitation accepted for ${result.group_id}`);
	p.log.message(`- coordinator: ${result.coordinator_url}`);
	p.log.message(`- status: ${result.status}`);
	if (result.admin_secret_removed) p.log.warn(ADMIN_SECRET_REMOVED_MESSAGE);
	const nextSteps = ACCEPTED_NEXT_STEPS.get(result.invite_kind);
	if (nextSteps) p.log.message(nextSteps);
	p.outro("Coordinator config updated");
}

function printInviteReview(
	review: Awaited<ReturnType<typeof coordinatorReviewInviteAction>>,
	opts: { json?: boolean },
): void {
	// The reviewed list holds only a Team's direct Projects. A Space can give its members more.
	const team = review.journey === "team";
	console.log(
		JSON.stringify(team ? { ...review, projects_may_be_incomplete: true } : review, null, 2),
	);
	if (opts.json) return;
	const incomplete = team
		? " The Project list may be incomplete. Where an admin manages access, Team members also get Projects in Spaces shared with the Team, and those aren't listed."
		: "";
	p.outro(
		`Review only: no invitation accepted or local profile changed. To accept, rerun with --reviewed-onboarding-digest <digest> and the same profile and device name. A Team recipient display name is cosmetic and may be changed before acceptance. Accepting may not give access right away: where an admin manages access, sign in on this device after accepting, and the admin then adds you.${incomplete}`,
	);
}

/**
 * Build a fresh coordinator command tree. Each call returns independent
 * Commander instances so the tree can be mounted under multiple parents.
 */
function coordinatorResource(name: string, description: string): Command {
	return new Command(name).configureHelp(helpStyle).description(description);
}

function buildTeamResource(): Command {
	const team = coordinatorResource("team", "Manage a Team's people and its coordinator group")
		.addCommand(buildCoordinatorTeamRemovePersonCommand())
		.addCommand(buildCoordinatorTeamConnectCommand())
		.addCommand(buildCoordinatorTeamShareCommand());
	for (const command of buildCoordinatorTeamDeviceCommands()) team.addCommand(command);
	return team;
}

function buildDomainResource(): Command {
	return coordinatorResource("domain", "Manage Sharing domains and device access")
		.addCommand(buildCoordinatorDomainAccessCommand())
		.addCommand(buildCoordinatorDomainGiveBackCommand());
}

function createCoordinatorResources() {
	const cmd = coordinatorResource("coordinator", "Manage coordinator accounts and access");
	const account = coordinatorResource("account", "Link accounts to existing Identities");
	account.addCommand(buildCoordinatorLinkAccountCommand());
	const owner = coordinatorResource("owner", "Manage device ownership")
		.addCommand(buildCoordinatorEnrollOwnerCommand())
		.addCommand(buildCoordinatorReviewDeviceOwnerCommand())
		.addCommand(buildCoordinatorQualifyOwnerCommand());
	const group = coordinatorResource("group", "Manage coordinator groups and enrollment grants");
	group.addCommand(buildCoordinatorGrantIdentityGroupCommand());
	group.addCommand(buildCoordinatorExportRefusalsCommand());
	group.addCommand(buildCoordinatorPreviewAdoptionCommand());
	group.addCommand(buildCoordinatorAdoptCommand());
	const device = coordinatorResource("device", "Manage device enrollment and revocation")
		.addCommand(buildCoordinatorRevokeDeviceCommand())
		.addCommand(buildCoordinatorEnableDeviceCommand());
	const domain = buildDomainResource();
	const team = buildTeamResource();
	const invitation = coordinatorResource(
		"invitation",
		"Create, review, and accept coordinator invitations",
	);
	const request = coordinatorResource(
		"request",
		"List, approve, and deny coordinator join requests",
	);
	const grant = coordinatorResource("grant", "List and revoke bootstrap grants");
	const project = buildCoordinatorProjectCommand();
	const schema = coordinatorResource(
		"schema",
		"Diagnose Team setup and upgrade coordinator schemas",
	)
		.addCommand(buildCoordinatorDiagnoseTeamSetupCommand())
		.addCommand(buildCoordinatorAuthSchemaCommand())
		.addCommand(buildCoordinatorAccountSchemaCommand())
		.addCommand(buildCoordinatorD1BaselineCommand());
	cmd.addCommand(account);
	cmd.addCommand(owner);
	cmd.addCommand(group);
	cmd.addCommand(device);
	cmd.addCommand(domain);
	cmd.addCommand(team);
	cmd.addCommand(invitation);
	cmd.addCommand(request);
	cmd.addCommand(grant);
	cmd.addCommand(project);
	cmd.addCommand(schema);
	return { cmd, group, device, domain, invitation, request, grant };
}

function registerCoordinatorCompatibilityAliases(cmd: Command): void {
	// Older deployed coordinators include these spellings in consent pages and
	// schema-upgrade errors. Keep those instructions usable during upgrades.
	cmd.addCommand(buildCoordinatorLinkAccountCommand().name("link-account"), { hidden: true });
	cmd.addCommand(buildCoordinatorAuthSchemaCommand().name("upgrade-auth-schema"), { hidden: true });
	cmd.addCommand(buildCoordinatorAccountSchemaCommand().name("upgrade-account-schema"), {
		hidden: true,
	});
}

/** A served coordinator takes Space-to-Project moves only when CODEMEM_PROJECT_MOVES_ENABLED is "true". */
interface ServeOptions {
	db?: string;
	dbPath?: string;
	coordinatorHost?: string;
	coordinatorPort?: string;
	coordinatorId?: string;
	host?: string;
	port?: string;
}

function addServeOptions(command: Command): void {
	command
		.option("--coordinator-host <host>", "bind host")
		.option("--coordinator-port <port>", "bind port")
		.option(
			"--coordinator-id <id>",
			"the URL devices use for this coordinator, written on Sharing domains created without an ID",
		);
}

function serveErrorMessage(error: NodeJS.ErrnoException, port: number): string {
	if (error.code === "EADDRINUSE") return `Port ${port} is already in use`;
	return error instanceof Error ? error.message : String(error);
}

function servedCoordinatorOptions(dbPath: string, spaceCoordinatorId?: string) {
	const projectMoves = process.env.CODEMEM_PROJECT_MOVES_ENABLED === "true";
	return {
		dbPath,
		spaceCoordinatorId,
		sourceAttachmentAck: projectMoves,
		sourceAttachmentAdmin: projectMoves,
	};
}

async function acceptInvitation(invite: string, opts: ImportInviteOptions): Promise<void> {
	const link = PERSON_INVITATION_LINKS_ACCEPTED ? parsePersonInvitationLink(invite) : null;
	if (link) return acceptInvitationLink(link, opts);
	try {
		if (rejectConflictingInviteReviewOptions(opts)) return;
		const profile = inviteImportProfile(invite, opts);
		if (opts.review) {
			const review = await coordinatorReviewInviteAction(profile);
			printInviteReview(review, opts);
			return;
		}
		const result = await acceptInviteWithJoinConfirmation(profile, opts);
		if (opts.json) {
			console.log(JSON.stringify(result, null, 2));
			return;
		}
		printInviteAccepted(result);
	} catch (err) {
		reportInviteAcceptFailure(err, opts);
	}
}

export function buildCoordinatorCommand(): Command {
	const { cmd, group, device, domain, invitation, request, grant } = createCoordinatorResources();

	// ---- group-create ----

	const groupCreateCmd = new Command("create")
		.configureHelp(helpStyle)
		.description("Create a local coordinator group")
		.argument("<group>", "group id")
		.option("--name <name>", "display name override");
	addDbOption(groupCreateCmd);
	addJsonOption(groupCreateCmd);
	groupCreateCmd.action(
		async (
			groupId: string,
			opts: { name?: string; db?: string; dbPath?: string; json?: boolean },
		) => {
			try {
				const group = await coordinatorCreateGroupAction({
					groupId,
					displayName: opts.name?.trim() || null,
					dbPath: resolveDbOpt(opts) ?? null,
				});
				if (opts.json) {
					console.log(JSON.stringify(group, null, 2));
					return;
				}
				p.intro("codemem coordinator group create");
				p.log.success(`Group ready: ${groupId.trim()}`);
				p.outro(String(group.display_name ?? group.group_id ?? groupId.trim()));
			} catch (err) {
				if (opts.json) {
					emitJsonError("group_create_failed", err instanceof Error ? err.message : String(err));
					return;
				}
				p.log.error(err instanceof Error ? err.message : String(err));
				process.exitCode = 1;
			}
		},
	);
	group.addCommand(groupCreateCmd);

	// ---- list-groups ----

	const listGroupsCmd = new Command("list")
		.configureHelp(helpStyle)
		.description("List local coordinator groups");
	addDbOption(listGroupsCmd);
	addJsonOption(listGroupsCmd);
	listGroupsCmd.action(async (opts: { db?: string; dbPath?: string; json?: boolean }) => {
		try {
			const groups = await coordinatorListGroupsAction({ dbPath: resolveDbOpt(opts) ?? null });
			if (opts.json) {
				console.log(JSON.stringify(groups, null, 2));
				return;
			}
			p.intro("codemem coordinator group list");
			if (groups.length === 0) {
				p.outro("No coordinator groups found");
				return;
			}
			for (const group of groups) {
				p.log.message(
					`- ${String(group.group_id ?? "")}${group.display_name ? ` (${String(group.display_name)})` : ""}`,
				);
			}
			p.outro(`${groups.length} group(s)`);
		} catch (err) {
			if (opts.json) {
				emitJsonError("list_groups_failed", err instanceof Error ? err.message : String(err));
				return;
			}
			p.log.error(err instanceof Error ? err.message : String(err));
			process.exitCode = 1;
		}
	});
	group.addCommand(listGroupsCmd);

	// ---- enroll-device ----

	const enrollDeviceCmd = new Command("enroll")
		.configureHelp(helpStyle)
		.description("Enroll a device in a local coordinator group")
		.argument("<group>", "group id")
		.argument("<device-id>", "device id")
		.option("--fingerprint <fingerprint>", "device fingerprint")
		.option("--public-key <key>", "device public key")
		.option("--public-key-file <path>", "path to device public key")
		.option("--name <name>", "display name");
	addDbOption(enrollDeviceCmd);
	addJsonOption(enrollDeviceCmd);
	enrollDeviceCmd.action(
		async (
			groupId: string,
			deviceId: string,
			opts: {
				fingerprint?: string;
				publicKey?: string;
				publicKeyFile?: string;
				name?: string;
				db?: string;
				dbPath?: string;
				json?: boolean;
			},
		) => {
			try {
				const publicKey = readCoordinatorPublicKey(opts);
				const fingerprint = String(opts.fingerprint ?? "").trim();
				if (!fingerprint) {
					if (opts.json) {
						emitJsonError("usage_error", "Fingerprint required via --fingerprint", 2);
						return;
					}
					p.log.error("Fingerprint required via --fingerprint");
					process.exitCode = 1;
					return;
				}
				const actualFingerprint = fingerprintPublicKey(publicKey);
				if (actualFingerprint !== fingerprint) {
					if (opts.json) {
						emitJsonError(
							"fingerprint_mismatch",
							"Fingerprint does not match the provided public key",
						);
						return;
					}
					p.log.error("Fingerprint does not match the provided public key");
					process.exitCode = 1;
					return;
				}
				const enrollment = await enrollDeviceHere({
					groupId,
					deviceId,
					fingerprint,
					publicKey,
					displayName: opts.name?.trim() || null,
					dbPath: resolveDbOpt(opts) ?? null,
				});
				if (opts.json) {
					console.log(JSON.stringify(enrollment, null, 2));
					return;
				}
				p.intro("codemem coordinator device enroll");
				p.log.success(`Enrolled ${deviceId.trim()} in ${groupId.trim()}`);
				p.outro(String(enrollment.display_name ?? enrollment.device_id ?? deviceId.trim()));
			} catch (err) {
				reportFailure(opts, failureCode(err, "enroll_failed"), enrollFailure(err));
			}
		},
	);
	device.addCommand(enrollDeviceCmd);

	// ---- list-devices ----

	device.addCommand(buildCoordinatorDeviceListCommand());

	// ---- list-scopes ----

	const listScopesCmd = new Command("list")
		.configureHelp(helpStyle)
		.description("List coordinator Sharing domains for a group")
		.argument("<group>", "group id")
		.option("--include-inactive", "include inactive Sharing domains")
		.option("--remote-url <url>", "remote coordinator URL override")
		.option("--admin-secret <secret>", "remote coordinator admin secret override");
	addDbOption(listScopesCmd);
	addJsonOption(listScopesCmd);
	listScopesCmd.action(
		async (
			groupId: string,
			opts: {
				includeInactive?: boolean;
				remoteUrl?: string;
				adminSecret?: string;
				db?: string;
				dbPath?: string;
				json?: boolean;
			},
		) => {
			try {
				const rows = await coordinatorListScopesAction({
					groupId,
					includeInactive: opts.includeInactive === true,
					dbPath: resolveDbOpt(opts) ?? null,
					remoteUrl: opts.remoteUrl?.trim() || null,
					adminSecret: opts.adminSecret?.trim() || null,
				});
				if (opts.json) {
					console.log(JSON.stringify(rows, null, 2));
					return;
				}
				p.intro("codemem coordinator domain list");
				if (rows.length === 0) {
					p.outro(`No Sharing domains for ${groupId.trim()}`);
					return;
				}
				for (const row of rows) {
					p.log.message(
						`- ${row.label} (${row.scope_id}) status=${row.status} epoch=${row.membership_epoch}`,
					);
				}
				p.outro(`${rows.length} Sharing domain(s)`);
			} catch (err) {
				if (opts.json) {
					emitJsonError("list_scopes_failed", err instanceof Error ? err.message : String(err));
					return;
				}
				p.log.error(err instanceof Error ? err.message : String(err));
				process.exitCode = 1;
			}
		},
	);
	domain.addCommand(listScopesCmd);

	// ---- create-scope ----

	const createScopeCmd = new Command("create")
		.configureHelp(helpStyle)
		.description("Create a coordinator Sharing domain")
		.argument("<group>", "group id")
		.argument("<scope-id>", "Sharing domain ID")
		.requiredOption("--label <label>", "Sharing domain label")
		.option("--kind <kind>", "Sharing domain kind")
		.option("--authority-type <type>", "authority type")
		.option("--coordinator-id <id>", "coordinator id assertion")
		.option("--membership-epoch <epoch>", "membership epoch")
		.option("--manifest-hash <hash>", "membership manifest hash")
		.option("--status <status>", "Sharing domain status")
		.option("--remote-url <url>", "remote coordinator URL override")
		.option("--admin-secret <secret>", "remote coordinator admin secret override");
	addDbOption(createScopeCmd);
	addJsonOption(createScopeCmd);
	createScopeCmd.action(
		async (
			groupId: string,
			scopeId: string,
			opts: {
				label: string;
				kind?: string;
				authorityType?: string;
				coordinatorId?: string;
				membershipEpoch?: string;
				manifestHash?: string;
				status?: string;
				remoteUrl?: string;
				adminSecret?: string;
				db?: string;
				dbPath?: string;
				json?: boolean;
			},
		) => {
			try {
				const scope = await coordinatorCreateScopeAction({
					groupId,
					scopeId,
					label: opts.label.trim(),
					kind: opts.kind?.trim() || null,
					authorityType: opts.authorityType?.trim() || null,
					coordinatorId: opts.coordinatorId?.trim() || null,
					membershipEpoch: parseOptionalInteger(opts.membershipEpoch, "membership epoch"),
					manifestHash: opts.manifestHash?.trim() || null,
					status: opts.status?.trim() || null,
					dbPath: resolveDbOpt(opts) ?? null,
					remoteUrl: opts.remoteUrl?.trim() || null,
					adminSecret: opts.adminSecret?.trim() || null,
				});
				if (opts.json) {
					console.log(JSON.stringify(scope, null, 2));
					return;
				}
				p.intro("codemem coordinator domain create");
				p.log.success(`Sharing domain ready: ${scope.scope_id}`);
				p.outro(scope.label);
			} catch (err) {
				if (opts.json) {
					emitJsonError("create_scope_failed", err instanceof Error ? err.message : String(err));
					return;
				}
				p.log.error(err instanceof Error ? err.message : String(err));
				process.exitCode = 1;
			}
		},
	);
	domain.addCommand(createScopeCmd);

	// ---- update-scope ----

	const updateScopeCmd = new Command("update")
		.configureHelp(helpStyle)
		.description("Update coordinator Sharing domain metadata")
		.argument("<group>", "group id")
		.argument("<scope-id>", "Sharing domain ID")
		.option("--label <label>", "Sharing domain label")
		.option("--kind <kind>", "Sharing domain kind")
		.option("--authority-type <type>", "authority type")
		.option("--coordinator-id <id>", "coordinator id assertion")
		.option("--membership-epoch <epoch>", "membership epoch")
		.option("--manifest-hash <hash>", "membership manifest hash")
		.option("--status <status>", "Sharing domain status")
		.option("--remote-url <url>", "remote coordinator URL override")
		.option("--admin-secret <secret>", "remote coordinator admin secret override");
	addDbOption(updateScopeCmd);
	addJsonOption(updateScopeCmd);
	updateScopeCmd.action(
		async (
			groupId: string,
			scopeId: string,
			opts: {
				label?: string;
				kind?: string;
				authorityType?: string;
				coordinatorId?: string;
				membershipEpoch?: string;
				manifestHash?: string;
				status?: string;
				remoteUrl?: string;
				adminSecret?: string;
				db?: string;
				dbPath?: string;
				json?: boolean;
			},
		) => {
			try {
				const scope = await updateScopeHere({
					groupId,
					scopeId,
					label: opts.label?.trim(),
					kind: opts.kind?.trim(),
					authorityType: opts.authorityType?.trim(),
					coordinatorId: opts.coordinatorId?.trim(),
					membershipEpoch: parseOptionalInteger(opts.membershipEpoch, "membership epoch"),
					manifestHash: opts.manifestHash?.trim(),
					status: opts.status?.trim(),
					dbPath: resolveDbOpt(opts) ?? null,
					remoteUrl: opts.remoteUrl?.trim() || null,
					adminSecret: opts.adminSecret?.trim() || null,
				});
				if (!scope) {
					if (opts.json) {
						emitJsonError("scope_not_found", `Sharing domain not found: ${scopeId.trim()}`);
						return;
					}
					p.log.error(`Sharing domain not found: ${scopeId.trim()}`);
					process.exitCode = 1;
					return;
				}
				if (opts.json) {
					console.log(JSON.stringify(scope, null, 2));
					return;
				}
				p.intro("codemem coordinator domain update");
				p.log.success(`Updated Sharing domain: ${scope.scope_id}`);
				p.outro(scope.label);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				reportFailure(opts, failureCode(err, "update_scope_failed"), message);
			}
		},
	);
	domain.addCommand(updateScopeCmd);
	domain.addCommand(buildCoordinatorFillIdCommand());

	// ---- list-scope-members ----

	const listScopeMembersCmd = new Command("members")
		.configureHelp(helpStyle)
		.description("List explicit members of a Sharing domain")
		.argument("<group>", "group id")
		.argument("<scope-id>", "Sharing domain ID")
		.option("--include-revoked", "include revoked memberships")
		.option("--remote-url <url>", "remote coordinator URL override")
		.option("--admin-secret <secret>", "remote coordinator admin secret override");
	addDbOption(listScopeMembersCmd);
	addJsonOption(listScopeMembersCmd);
	listScopeMembersCmd.action(
		async (
			groupId: string,
			scopeId: string,
			opts: {
				includeRevoked?: boolean;
				remoteUrl?: string;
				adminSecret?: string;
				db?: string;
				dbPath?: string;
				json?: boolean;
			},
		) => {
			try {
				const rows = await coordinatorListScopeMembershipsAction({
					groupId,
					scopeId,
					includeRevoked: opts.includeRevoked === true,
					dbPath: resolveDbOpt(opts) ?? null,
					remoteUrl: opts.remoteUrl?.trim() || null,
					adminSecret: opts.adminSecret?.trim() || null,
				});
				if (opts.json) {
					console.log(JSON.stringify(rows, null, 2));
					return;
				}
				p.intro("codemem coordinator domain members");
				if (rows.length === 0) {
					p.outro(`No members for Sharing domain ${scopeId.trim()}`);
					return;
				}
				for (const row of rows) {
					p.log.message(
						`- ${row.device_id} role=${row.role} status=${row.status} epoch=${row.membership_epoch}`,
					);
				}
				p.outro(`${rows.length} member(s)`);
			} catch (err) {
				if (opts.json) {
					emitJsonError(
						"list_scope_members_failed",
						err instanceof Error ? err.message : String(err),
					);
					return;
				}
				p.log.error(err instanceof Error ? err.message : String(err));
				process.exitCode = 1;
			}
		},
	);
	domain.addCommand(listScopeMembersCmd);

	// ---- grant-scope-member ----

	const grantScopeMemberCmd = new Command("grant")
		.configureHelp(helpStyle)
		.description("Grant a device explicit access to a Sharing domain")
		.argument("<group>", "group id")
		.argument("<scope-id>", "Sharing domain ID")
		.argument("<device-id>", "device id")
		.requiredOption("--effect-id <id>", "deterministic mutation effect id")
		.option("--role <role>", "membership role")
		.option("--membership-epoch <epoch>", "membership epoch")
		.option("--manifest-hash <hash>", "membership manifest hash")
		.option("--remote-url <url>", "remote coordinator URL override")
		.option("--admin-secret <secret>", "remote coordinator admin secret override");
	addDbOption(grantScopeMemberCmd);
	addJsonOption(grantScopeMemberCmd);
	grantScopeMemberCmd.action(
		async (
			groupId: string,
			scopeId: string,
			deviceId: string,
			opts: {
				effectId: string;
				role?: string;
				membershipEpoch?: string;
				manifestHash?: string;
				remoteUrl?: string;
				adminSecret?: string;
				db?: string;
				dbPath?: string;
				json?: boolean;
			},
		) => {
			try {
				const membership = await grantDeviceHere({
					effectId: opts.effectId,
					groupId,
					scopeId,
					deviceId,
					role: opts.role?.trim() || null,
					membershipEpoch: parseOptionalInteger(opts.membershipEpoch, "membership epoch"),
					manifestHash: opts.manifestHash?.trim() || null,
					dbPath: resolveDbOpt(opts) ?? null,
					remoteUrl: opts.remoteUrl?.trim() || null,
					adminSecret: opts.adminSecret?.trim() || null,
				});
				if (opts.json) {
					console.log(JSON.stringify(membership, null, 2));
					return;
				}
				p.intro("codemem coordinator domain grant");
				p.log.success(`Granted ${deviceId.trim()} to Sharing domain ${scopeId.trim()}`);
				p.outro(membership.role);
			} catch (err) {
				if (opts.json) {
					emitJsonError(
						"grant_scope_member_failed",
						err instanceof Error ? err.message : String(err),
					);
					return;
				}
				p.log.error(err instanceof Error ? err.message : String(err));
				process.exitCode = 1;
			}
		},
	);
	domain.addCommand(grantScopeMemberCmd);

	// ---- revoke-scope-member ----

	const revokeScopeMemberCmd = new Command("revoke")
		.configureHelp(helpStyle)
		.description("Revoke a device from a Sharing domain")
		.argument("<group>", "group id")
		.argument("<scope-id>", "Sharing domain ID")
		.argument("<device-id>", "device id")
		.requiredOption("--effect-id <id>", "deterministic mutation effect id")
		.option("--membership-epoch <epoch>", "membership epoch")
		.option("--manifest-hash <hash>", "membership manifest hash")
		.option("--remote-url <url>", "remote coordinator URL override")
		.option("--admin-secret <secret>", "remote coordinator admin secret override");
	addDbOption(revokeScopeMemberCmd);
	addJsonOption(revokeScopeMemberCmd);
	revokeScopeMemberCmd.action(
		async (
			groupId: string,
			scopeId: string,
			deviceId: string,
			opts: {
				effectId: string;
				membershipEpoch?: string;
				manifestHash?: string;
				remoteUrl?: string;
				adminSecret?: string;
				db?: string;
				dbPath?: string;
				json?: boolean;
			},
		) => {
			try {
				const ok = await coordinatorRevokeScopeMembershipAction({
					effectId: opts.effectId,
					groupId,
					scopeId,
					deviceId,
					membershipEpoch: parseOptionalInteger(opts.membershipEpoch, "membership epoch"),
					manifestHash: opts.manifestHash?.trim() || null,
					dbPath: resolveDbOpt(opts) ?? null,
					remoteUrl: opts.remoteUrl?.trim() || null,
					adminSecret: opts.adminSecret?.trim() || null,
				});
				if (!ok) {
					if (opts.json) {
						emitJsonError("scope_membership_not_found", "Sharing domain membership not found");
						return;
					}
					p.log.error("Sharing domain membership not found");
					process.exitCode = 1;
					return;
				}
				if (opts.json) {
					console.log(
						JSON.stringify(
							{ ok: true, scope_id: scopeId.trim(), device_id: deviceId.trim() },
							null,
							2,
						),
					);
					return;
				}
				p.intro("codemem coordinator domain revoke");
				p.log.success(`Revoked ${deviceId.trim()} from Sharing domain ${scopeId.trim()}`);
				p.outro("revoked");
			} catch (err) {
				if (opts.json) {
					emitJsonError(
						"revoke_scope_member_failed",
						err instanceof Error ? err.message : String(err),
					);
					return;
				}
				p.log.error(err instanceof Error ? err.message : String(err));
				process.exitCode = 1;
			}
		},
	);
	domain.addCommand(revokeScopeMemberCmd);

	// ---- rename-device ----

	const renameDeviceCmd = new Command("rename")
		.configureHelp(helpStyle)
		.description("Rename an enrolled device in the local coordinator store")
		.argument("<group>", "group id")
		.argument("<device-id>", "device id")
		.requiredOption("--name <name>", "display name");
	addDbOption(renameDeviceCmd);
	addJsonOption(renameDeviceCmd);
	renameDeviceCmd.action(
		async (
			groupId: string,
			deviceId: string,
			opts: { name: string; db?: string; dbPath?: string; json?: boolean },
		) => {
			try {
				const result = await coordinatorRenameDeviceAction({
					groupId,
					deviceId,
					displayName: opts.name.trim(),
					dbPath: resolveDbOpt(opts) ?? null,
				});
				if (!result) {
					if (opts.json) {
						emitJsonError("device_not_found", `Device not found: ${deviceId.trim()}`);
						return;
					}
					p.log.error(`Device not found: ${deviceId.trim()}`);
					process.exitCode = 1;
					return;
				}
				if (opts.json) {
					console.log(JSON.stringify(result, null, 2));
					return;
				}
				p.intro("codemem coordinator device rename");
				p.log.success(`Renamed ${deviceId.trim()} in ${groupId.trim()}`);
				p.outro(String(result.display_name ?? result.device_id ?? deviceId.trim()));
			} catch (err) {
				if (opts.json) {
					emitJsonError("rename_failed", err instanceof Error ? err.message : String(err));
					return;
				}
				p.log.error(err instanceof Error ? err.message : String(err));
				process.exitCode = 1;
			}
		},
	);
	device.addCommand(renameDeviceCmd);

	// ---- disable-device ----

	const disableDeviceCmd = new Command("disable")
		.configureHelp(helpStyle)
		.description("Disable a device enrollment in one local coordinator group")
		.argument("<group>", "group id")
		.argument("<device-id>", "device id");
	addDbOption(disableDeviceCmd);
	addJsonOption(disableDeviceCmd);
	disableDeviceCmd.action(
		async (
			groupId: string,
			deviceId: string,
			opts: { db?: string; dbPath?: string; json?: boolean },
		) => {
			try {
				const ok = await coordinatorDisableDeviceAction({
					groupId,
					deviceId,
					dbPath: resolveDbOpt(opts) ?? null,
				});
				if (!ok) {
					if (opts.json) {
						emitJsonError("device_not_found", `Device not found: ${deviceId.trim()}`);
						return;
					}
					p.log.error(`Device not found: ${deviceId.trim()}`);
					process.exitCode = 1;
					return;
				}
				if (opts.json) {
					console.log(
						JSON.stringify(
							{ ok: true, group_id: groupId.trim(), device_id: deviceId.trim() },
							null,
							2,
						),
					);
					return;
				}
				p.intro("codemem coordinator device disable");
				p.log.success(`Disabled ${deviceId.trim()} in ${groupId.trim()}`);
				p.outro("disabled");
			} catch (err) {
				if (opts.json) {
					emitJsonError("disable_failed", err instanceof Error ? err.message : String(err));
					return;
				}
				p.log.error(err instanceof Error ? err.message : String(err));
				process.exitCode = 1;
			}
		},
	);
	device.addCommand(disableDeviceCmd);

	// ---- remove-device ----

	const removeDeviceCmd = new Command("remove")
		.configureHelp(helpStyle)
		.description("Remove a device enrollment from one local coordinator group")
		.argument("<group>", "group id")
		.argument("<device-id>", "device id");
	addDbOption(removeDeviceCmd);
	addJsonOption(removeDeviceCmd);
	removeDeviceCmd.action(
		async (
			groupId: string,
			deviceId: string,
			opts: { db?: string; dbPath?: string; json?: boolean },
		) => {
			try {
				const ok = await coordinatorRemoveDeviceAction({
					groupId,
					deviceId,
					dbPath: resolveDbOpt(opts) ?? null,
				});
				if (!ok) {
					if (opts.json) {
						emitJsonError("device_not_found", `Device not found: ${deviceId.trim()}`);
						return;
					}
					p.log.error(`Device not found: ${deviceId.trim()}`);
					process.exitCode = 1;
					return;
				}
				if (opts.json) {
					console.log(
						JSON.stringify(
							{ ok: true, group_id: groupId.trim(), device_id: deviceId.trim() },
							null,
							2,
						),
					);
					return;
				}
				p.intro("codemem coordinator device remove");
				p.log.success(`Removed ${deviceId.trim()} from ${groupId.trim()}`);
				p.outro("removed");
			} catch (err) {
				if (opts.json) {
					emitJsonError("remove_failed", err instanceof Error ? err.message : String(err));
					return;
				}
				p.log.error(err instanceof Error ? err.message : String(err));
				process.exitCode = 1;
			}
		},
	);
	device.addCommand(removeDeviceCmd);

	// ---- serve (coordinator relay) ----

	const coordServeCmd = new Command("serve")
		.configureHelp(helpStyle)
		.description("Run the coordinator relay HTTP server");
	addServeOptions(coordServeCmd);
	// Coordinator serve uses its own DB, not the main codemem DB
	coordServeCmd.addOption(new Option("-d, --db-path <path>", "coordinator database path"));
	coordServeCmd.addOption(new Option("--db <path>", "coordinator database path").hideHelp());
	// Hidden host/port aliases for backwards compat
	coordServeCmd.addOption(new Option("--host <host>", "bind host").hideHelp());
	coordServeCmd.addOption(new Option("--port <port>", "bind port").hideHelp());
	coordServeCmd.action(async (opts: ServeOptions) => {
		try {
			// Prefer canonical flags; fall back to hidden aliases; then defaults.
			// Defaults must NOT be set on the Option definitions, otherwise Commander
			// populates them and ?? cannot distinguish "explicitly passed" from "default".
			const host = String(opts.coordinatorHost ?? opts.host ?? "127.0.0.1").trim() || "127.0.0.1";
			const port = Number.parseInt(String(opts.coordinatorPort ?? opts.port ?? "7347"), 10);
			// Allow port 0 (ask the OS for a free ephemeral port; the listening
			// callback reports the actual bound port). Reject negative/out-of-range.
			if (!Number.isFinite(port) || port < 0 || port > 65535) {
				p.log.error(`Invalid port: ${opts.coordinatorPort ?? opts.port}`);
				process.exitCode = 1;
				return;
			}
			const dbPath = resolveDbOpt(opts) ?? DEFAULT_COORDINATOR_DB_PATH;
			const app = createBetterSqliteCoordinatorApp(
				servedCoordinatorOptions(dbPath, opts.coordinatorId?.trim()),
			);
			p.intro("codemem coordinator serve");
			const server = honoServe({ fetch: app.fetch, hostname: host, port }, (info) => {
				// Announce success only after the socket is actually bound.
				p.log.success(`Coordinator listening at http://${host}:${info.port}`);
				p.log.info(`DB: ${dbPath}`);
			});
			// honoServe binds asynchronously; bind failures (EADDRINUSE/EACCES)
			// surface on the server's "error" event, not as a throw the
			// try/catch could catch. Handle them so the process reports a clean
			// error instead of crashing with an unhandled exception.
			server.on("error", (error: NodeJS.ErrnoException) => {
				p.log.error(serveErrorMessage(error, port));
				process.exitCode = 1;
			});
		} catch (error) {
			p.log.error(error instanceof Error ? error.message : String(error));
			process.exitCode = 1;
		}
	});
	cmd.addCommand(coordServeCmd);

	// ---- list-bootstrap-grants ----

	const listBootstrapGrantsCmd = new Command("list")
		.configureHelp(helpStyle)
		.description("List bootstrap grants for a coordinator group")
		.argument("<group>", "group id")
		.option("--remote-url <url>", "remote coordinator URL override")
		.option("--admin-secret <secret>", "remote coordinator admin secret override");
	addDbOption(listBootstrapGrantsCmd);
	addJsonOption(listBootstrapGrantsCmd);
	listBootstrapGrantsCmd.action(
		async (
			groupId: string,
			opts: {
				db?: string;
				dbPath?: string;
				remoteUrl?: string;
				adminSecret?: string;
				json?: boolean;
			},
		) => {
			try {
				const rows = await coordinatorListBootstrapGrantsAction({
					groupId,
					dbPath: resolveDbOpt(opts) ?? null,
					remoteUrl: opts.remoteUrl?.trim() || null,
					adminSecret: opts.adminSecret?.trim() || null,
				});
				if (opts.json) {
					console.log(JSON.stringify(rows, null, 2));
					return;
				}
				p.intro("codemem coordinator grant list");
				if (rows.length === 0) {
					p.outro(`No bootstrap grants for ${groupId.trim()}`);
					return;
				}
				for (const row of rows) {
					p.log.message(
						`- ${row.grant_id} seed=${row.seed_device_id} worker=${row.worker_device_id} expires=${row.expires_at} revoked=${row.revoked_at ?? "no"}`,
					);
				}
				p.outro(`${rows.length} bootstrap grant(s)`);
			} catch (err) {
				if (opts.json) {
					emitJsonError(
						"list_bootstrap_grants_failed",
						err instanceof Error ? err.message : String(err),
					);
					return;
				}
				p.log.error(err instanceof Error ? err.message : String(err));
				process.exitCode = 1;
			}
		},
	);
	grant.addCommand(listBootstrapGrantsCmd);

	// ---- revoke-bootstrap-grant ----

	const revokeBootstrapGrantCmd = new Command("revoke")
		.configureHelp(helpStyle)
		.description("Revoke a bootstrap grant")
		.argument("<grant-id>", "bootstrap grant id")
		.option("--remote-url <url>", "remote coordinator URL override")
		.option("--admin-secret <secret>", "remote coordinator admin secret override");
	addDbOption(revokeBootstrapGrantCmd);
	addJsonOption(revokeBootstrapGrantCmd);
	revokeBootstrapGrantCmd.action(
		async (
			grantId: string,
			opts: {
				db?: string;
				dbPath?: string;
				remoteUrl?: string;
				adminSecret?: string;
				json?: boolean;
			},
		) => {
			try {
				const ok = await coordinatorRevokeBootstrapGrantAction({
					grantId,
					dbPath: resolveDbOpt(opts) ?? null,
					remoteUrl: opts.remoteUrl?.trim() || null,
					adminSecret: opts.adminSecret?.trim() || null,
				});
				if (!ok) {
					if (opts.json) {
						emitJsonError("grant_not_found", `Bootstrap grant not found: ${grantId.trim()}`);
						return;
					}
					p.log.error(`Bootstrap grant not found: ${grantId.trim()}`);
					process.exitCode = 1;
					return;
				}
				if (opts.json) {
					console.log(JSON.stringify({ ok: true, grant_id: grantId.trim() }, null, 2));
					return;
				}
				p.intro("codemem coordinator grant revoke");
				p.log.success(`Revoked ${grantId.trim()}`);
				p.outro("revoked");
			} catch (err) {
				if (opts.json) {
					emitJsonError("revoke_failed", err instanceof Error ? err.message : String(err));
					return;
				}
				p.log.error(err instanceof Error ? err.message : String(err));
				process.exitCode = 1;
			}
		},
	);
	grant.addCommand(revokeBootstrapGrantCmd);

	// ---- invitation create ----

	invitation.addCommand(buildCoordinatorInvitationCreateCommand());

	// ---- import-invite ----

	const importInviteCmd = new Command("accept")
		.configureHelp(helpStyle)
		.description("Accept a coordinator invitation or review recipient access")
		.argument("<invite>", "invite value or link")
		.option("-R, --recipient-name <name>", "recipient Identity display name")
		.option("-N, --device-name <name>", "device display name")
		.option("--review", "Review recipient access without accepting")
		.option("--reviewed-onboarding-digest <digest>", "Accept the reviewed recipient access")
		.option("--keys-dir <path>", "keys directory");
	addInviteAcceptOptions(importInviteCmd);
	importInviteCmd.action(acceptInvitation);
	invitation.addCommand(importInviteCmd).addCommand(buildCoordinatorRecordTokenFloorCommand());

	// ---- list-join-requests ----

	const listJoinRequestsCmd = new Command("list")
		.configureHelp(helpStyle)
		.description("List pending coordinator join requests")
		.argument("[group]", "group id")
		.option("--group <group>", "group id")
		.option("--remote-url <url>", "remote coordinator URL override")
		.option("--admin-secret <secret>", "remote coordinator admin secret override");
	addDbOption(listJoinRequestsCmd);
	addJsonOption(listJoinRequestsCmd);
	listJoinRequestsCmd.action(
		async (
			groupArg: string | undefined,
			opts: {
				group?: string;
				db?: string;
				dbPath?: string;
				remoteUrl?: string;
				adminSecret?: string;
				json?: boolean;
			},
		) => {
			try {
				const groupId = String(opts.group ?? "").trim() || String(groupArg ?? "").trim();
				const rows = await coordinatorListJoinRequestsAction({
					groupId,
					dbPath: resolveDbOpt(opts) ?? null,
					remoteUrl: opts.remoteUrl?.trim() || null,
					adminSecret: opts.adminSecret?.trim() || null,
				});
				if (opts.json) {
					console.log(JSON.stringify(rows, null, 2));
					return;
				}
				p.intro("codemem coordinator request list");
				if (rows.length === 0) {
					p.outro(`No pending join requests for ${groupId}`);
					return;
				}
				for (const row of rows) {
					const displayName = row.display_name || row.device_id;
					p.log.message(`- ${displayName} (${row.device_id}) request_id=${row.request_id}`);
				}
				p.outro(`${rows.length} pending join request(s)`);
			} catch (err) {
				if (opts.json) {
					emitJsonError(
						"list_join_requests_failed",
						err instanceof Error ? err.message : String(err),
					);
					return;
				}
				p.log.error(err instanceof Error ? err.message : String(err));
				process.exitCode = 1;
			}
		},
	);
	request.addCommand(listJoinRequestsCmd);

	// ---- approve-join-request / deny-join-request ----

	function addReviewJoinRequestCommand(name: "approve" | "deny", approve: boolean) {
		const reviewCmd = new Command(name)
			.configureHelp(helpStyle)
			.description(`${approve ? "Approve" : "Deny"} a coordinator join request`)
			.argument("<request-id>", "join request id")
			.option("--remote-url <url>", "remote coordinator URL override")
			.option("--admin-secret <secret>", "remote coordinator admin secret override");
		addDbOption(reviewCmd);
		addJsonOption(reviewCmd);
		reviewCmd.action(
			async (
				requestId: string,
				opts: {
					db?: string;
					dbPath?: string;
					remoteUrl?: string;
					adminSecret?: string;
					json?: boolean;
				},
			) => {
				try {
					const request = await reviewJoinRequestHere({
						requestId: requestId.trim(),
						approve,
						reviewedBy: null,
						dbPath: resolveDbOpt(opts) ?? null,
						remoteUrl: opts.remoteUrl?.trim() || null,
						adminSecret: opts.adminSecret?.trim() || null,
					});
					if (!request) {
						if (opts.json) {
							emitJsonError(
								"join_request_not_found",
								`Join request not found: ${requestId.trim()}`,
							);
							return;
						}
						p.log.error(`Join request not found: ${requestId.trim()}`);
						process.exitCode = 1;
						return;
					}
					if (opts.json) {
						console.log(JSON.stringify(request, null, 2));
						return;
					}
					p.intro(`codemem coordinator request ${name}`);
					p.log.success(`${approve ? "Approved" : "Denied"} join request ${requestId.trim()}`);
					p.outro(String(request.status ?? "updated"));
				} catch (err) {
					reportFailure(opts, failureCode(err, "review_failed"), joinReviewFailure(err));
				}
			},
		);
		request.addCommand(reviewCmd);
	}

	addReviewJoinRequestCommand("approve", true);
	addReviewJoinRequestCommand("deny", false);

	registerCoordinatorCompatibilityAliases(cmd);

	return cmd;
}

/** Canonical top-level coordinator command for registration in index.ts. */
export const coordinatorCommand = buildCoordinatorCommand();
