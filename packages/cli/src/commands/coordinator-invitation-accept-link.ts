/** Accepts a Team invitation link in the terminal. The same command later continues where it stopped. */
import { setTimeout as delay } from "node:timers/promises";
import * as p from "@clack/prompts";
import {
	type AcceptedInvitation,
	CoordinatorJoinConfirmationRequiredError,
	type InvitationProgress,
	InvitationReplacementRequiredError,
	type InvitedDevice,
	invitedDevice,
	joinApprovedInvitation,
	LocalIdentitySwitchError,
	MemoryStore,
	openPersonInvitation,
	type PersonInvitationLink,
	refreshInvitation,
	resolveDbPath,
	startInvitationSignIn,
	TEAM_INVITATION_JOIN_WARNING,
	type TeamInvitationViewV1,
	teamInvitationProblemText,
	teamInvitationText,
} from "@codemem/core";
import { emitJsonError, resolveDbOpt } from "../shared-options.js";
import { pairedDeliveryLossLines } from "./coordinator-join-preview.js";

export interface AcceptLinkOptions {
	db?: string;
	dbPath?: string;
	keysDir?: string;
	config?: string;
	json?: boolean;
	confirmCoordinatorJoin?: boolean;
	/** These only mean something for the older invitation codes. */
	recipientName?: string;
	deviceName?: string;
	review?: boolean;
	reviewedOnboardingDigest?: string;
}

const STDERR = { output: process.stderr };
/** The coordinator answers ten of these questions per minute. */
const POLL_MS = 10_000;
/** The coordinator ends a sign-in after ten minutes. */
const POLLS = 60;
const AGAIN = "Run this command again to continue.";

const ask = async (message: string) =>
	(await p.confirm({ message, initialValue: false, ...STDERR })) === true;

type Answers = Parameters<typeof openPersonInvitation>[2];

/** The answers with the one that `error` asks for. Null when the person said no. */
async function answered(error: unknown, answers: Answers): Promise<Answers | null> {
	if (error instanceof CoordinatorJoinConfirmationRequiredError) {
		const losses = pairedDeliveryLossLines(error.preview);
		if (losses.length > 0) p.log.warn(losses.join("\n"), STDERR);
		const yes = await ask(`${TEAM_INVITATION_JOIN_WARNING} Accept this invitation?`);
		return yes ? { ...answers, confirmCoordinatorJoin: true } : null;
	}
	if (!(error instanceof InvitationReplacementRequiredError)) throw error;
	const yes = await ask(
		"This device already follows another invitation. Replace it? You can open its link again later.",
	);
	return yes ? { ...answers, replaceOpen: true } : null;
}

/** Saves the link after the person answered what it asks. Null when they said no. */
async function openWithAnswers(
	link: PersonInvitationLink,
	device: InvitedDevice,
	confirmCoordinatorJoin: boolean,
): Promise<AcceptedInvitation | null> {
	let answers: Answers | null = { confirmCoordinatorJoin, replaceOpen: false };
	while (answers) {
		try {
			return openPersonInvitation(link, device, answers);
		} catch (error) {
			answers = await answered(error, answers);
		}
	}
	return null;
}

function showBrowserLink(url: string): void {
	p.log.warn("Keep this link private. Open it in a browser on this device.", STDERR);
	p.log.message(url, STDERR);
}

/** Opens the first sign-in, and waits until the coordinator knows what came of it. */
async function signIn(
	invitation: AcceptedInvitation,
	device: InvitedDevice,
): Promise<InvitationProgress> {
	const started = await startInvitationSignIn(invitation, device);
	if (started.kind === "failed") return { invitation, problem: started.reason };
	showBrowserLink(started.url);
	let progress: InvitationProgress = { invitation, problem: null };
	for (let asked = 0; asked < POLLS; asked++) {
		await delay(POLL_MS, undefined, { signal: device.signal });
		progress = await refreshInvitation(invitation, device);
		if (progress.invitation.state !== "sign_in_needed") break;
	}
	return progress;
}

type Outcome = Pick<TeamInvitationViewV1, "joined" | "problem"> & {
	readonly invitation: AcceptedInvitation;
};

async function join(invitation: AcceptedInvitation, device: InvitedDevice): Promise<Outcome> {
	const result = await joinApprovedInvitation(invitation, device, showBrowserLink);
	if (result.kind === "joined") {
		const { teamName, access, progress } = result;
		return { ...progress, joined: { teamName, access } };
	}
	const problem = result.kind === "failed" ? result.reason : result.kind;
	return { invitation, joined: null, problem };
}

/** Goes as far as it can without an admin. */
async function advance(invitation: AcceptedInvitation, device: InvitedDevice): Promise<Outcome> {
	let progress = await refreshInvitation(invitation, device);
	const { state } = progress.invitation;
	if (!progress.problem && (state === "sign_in_needed" || state === "wrong_account"))
		progress = await signIn(progress.invitation, device);
	if (!progress.problem && progress.invitation.state === "approved")
		return join(progress.invitation, device);
	return { ...progress, joined: null };
}

function report({ invitation, joined, problem }: Outcome): void {
	const { key, origin: coordinator, state, expiresAt } = invitation;
	const shown = { key, coordinator, state, expiresAt };
	const text = teamInvitationText({ invitation: shown, joined, problem, restartNeeded: false });
	const lines = [problem ? teamInvitationProblemText(problem) : text?.text, text?.action && AGAIN];
	const message = [text?.title, ...lines].filter(Boolean).join("\n");
	if (!problem && state === "joined") {
		p.log.success(
			`${message}\nIf codemem is already running, restart it to start syncing.`,
			STDERR,
		);
		return;
	}
	if (!problem && state === "waiting") {
		p.log.info(message, STDERR);
		return;
	}
	p.log.error(message, STDERR);
	process.exitCode = 1;
}

function openFailure(error: unknown): string {
	if (error instanceof LocalIdentitySwitchError && error.code === "local_identity_override_set")
		return "CODEMEM_ACTOR_ID or CODEMEM_DEVICE_ID is set. Unset it, then run this command again.";
	return "This device can't accept the invitation. It may already use another coordinator, or codemem can't read its database, keys or config.";
}

/** Why the command can't run like this, with its code. */
function usageProblem(opts: AcceptLinkOptions): [string, string] | null {
	const { recipientName, deviceName, review, reviewedOnboardingDigest } = opts;
	if (review || [recipientName, deviceName, reviewedOnboardingDigest].some((o) => o !== undefined))
		return [
			"usage_error",
			"Invitation links don't use --recipient-name, --device-name, --review or --reviewed-onboarding-digest. Run the command without them.",
		];
	if (!opts.json && process.stdin.isTTY && process.stderr.isTTY) return null;
	return [
		"interactive_flow_only",
		"This invitation needs a sign-in in the browser. Run the command in a terminal, without --json.",
	];
}

function refuseUsage(opts: AcceptLinkOptions): boolean {
	const problem = usageProblem(opts);
	if (!problem) return false;
	if (opts.json) emitJsonError(...problem, 2);
	else p.log.error(problem[1], STDERR);
	process.exitCode = 2;
	return true;
}

export async function acceptInvitationLink(
	link: PersonInvitationLink,
	opts: AcceptLinkOptions,
): Promise<void> {
	if (refuseUsage(opts)) return;
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	let store: MemoryStore | null = null;
	let opened = false;
	try {
		const { keysDir, config: configPath } = opts;
		store = new MemoryStore(resolveDbPath(resolveDbOpt(opts)), { keysDir });
		const device = { store, keysDir, configPath, signal: controller.signal };
		const invitation = await openWithAnswers(link, device, opts.confirmCoordinatorJoin === true);
		if (!invitation) {
			p.log.info("Invitation not accepted.", STDERR);
			process.exitCode = 1;
			return;
		}
		opened = true;
		const { name, shortKey } = invitedDevice(device);
		const facts = [`Coordinator: ${new URL(link.origin).host}`, `Device name: ${name}`];
		p.log.info([...facts, `Device key: ${shortKey}`].join("\n"), STDERR);
		p.log.message(
			"Your browser shows this device name and key too. Only continue there if both match.",
			STDERR,
		);
		report(await advance(invitation, device));
	} catch (error) {
		p.log.error(
			opened ? `codemem stopped before it was done. ${AGAIN}` : openFailure(error),
			STDERR,
		);
		process.exitCode = 1;
	} finally {
		store?.close();
		process.removeListener("SIGINT", stop);
		process.removeListener("SIGTERM", stop);
	}
}
