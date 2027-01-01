/**
 * Accepting a Team invitation on this device: sign in with the invited account, wait for an admin,
 * and for someone new, sign in once more to join. The Viewer and the CLI both use these steps.
 * Each can be repeated, because the coordinator decides what has happened and this device asks it.
 */
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createPersonInvitationReceiver } from "./coordinator-account-link-receiver.js";
import { readAccountLinkDevice } from "./coordinator-account-link-signer.js";
import { abortable } from "./coordinator-account-link-status-client.js";
import {
	assertInviteConfigCompatibility,
	assertJoinConfirmed,
	readInviteConfig,
} from "./coordinator-actions.js";
import { formatShortKeyFingerprint } from "./coordinator-auth-key-fingerprint.js";
import {
	encodeCoordinatorAuthProof32,
	hashCoordinatorAuthProofBytes32,
} from "./coordinator-auth-proof.js";
import type { FirstTimeJoinAccess } from "./coordinator-first-time-invitation-join-access.js";
import { PERSON_INVITATION_BROWSER_PATH } from "./coordinator-person-invitation-browser.js";
import { ensureLocalActorRecord } from "./local-actor-record.js";
import { assertNoLocalIdentityOverride } from "./local-identity-switch.js";
import { type PersonInvitationLink, personInvitationKey } from "./person-invitation-link.js";
import {
	type ApprovedPersonInvitation,
	type PersonInvitationFailure,
	type PersonInvitationJoinAnswer,
	type PersonInvitationRequestOptions,
	type PersonInvitationStatusAnswer,
	personInvitationRequests,
} from "./person-invitation-requests.js";
import {
	type InvitedInstallation,
	joiningDevice,
	prepareToJoin,
	setUpJoinedDevice,
} from "./person-invitation-setup.js";
import {
	type AcceptedInvitation,
	type AcceptedInvitationProgress,
	clearOldInvitations,
	readAcceptedInvitation,
	readOpenInvitation,
	saveAcceptedInvitation,
	updateAcceptedInvitation,
} from "./person-invitation-store.js";
import { friendlyDeviceName, normalizeIdentityDisplayName } from "./project-invite-identity.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { ensureDeviceIdentity } from "./sync-identity.js";

/** The coordinator ends a sign-in after this time. */
const SIGN_IN_MS = 600_000;

export interface InvitedDevice
	extends InvitedInstallation,
		Omit<PersonInvitationRequestOptions, "dbPath" | "keysDir" | "usedCoordinator"> {}

export type InvitationProblem =
	| PersonInvitationFailure["reason"]
	/** The person joined, but something on this device stopped the setup. Asking again retries it. */
	| "setup_failed"
	/** This device can't join right now, so nothing was sent. */
	| "device_not_ready";

export interface InvitationFailure {
	readonly kind: "failed";
	readonly reason: InvitationProblem;
}

export interface InvitationProgress {
	readonly invitation: AcceptedInvitation;
	/** Why the newest answer is missing. The invitation then shows the last one. */
	readonly problem: InvitationProblem | null;
}

const requests = (invitation: AcceptedInvitation, { store, ...device }: InvitedDevice) => {
	const { origin, token } = invitation;
	if (token === null) throw new Error("person_invitation_finished");
	const address = readInviteConfig(device.configPath).sync_coordinator_url;
	const usedCoordinator = typeof address === "string" ? address : null;
	const options = { ...device, dbPath: store.dbPath, usedCoordinator };
	return personInvitationRequests({ origin, token }, options);
};

export interface InvitationConfirmations {
	/**
	 * Starting the first sign-in permanently turns off sync without a coordinator for this device's
	 * key, even if nobody approves the person. Opening the link doesn't.
	 */
	readonly confirmCoordinatorJoin: boolean;
	/** The new link takes the place of the one that is open here. */
	readonly replaceOpen: boolean;
}

/**
 * Saves the link on this device and contacts nobody. Throws the same errors as accepting an older
 * invitation: another coordinator, or a join that the person has to confirm first. Also throws when
 * another invitation is open here and the person hasn't said that this one replaces it.
 */
export function openPersonInvitation(
	link: PersonInvitationLink,
	installation: InvitedInstallation,
	{ confirmCoordinatorJoin, replaceOpen }: InvitationConfirmations,
): AcceptedInvitation {
	assertNoLocalIdentityOverride();
	const config = readInviteConfig(installation.configPath);
	assertInviteConfigCompatibility(config, { coordinatorUrl: link.origin });
	const { store, keysDir } = installation;
	const { db } = store;
	// Nobody has to confirm the same link twice.
	const confirmed =
		confirmCoordinatorJoin || readAcceptedInvitation(db, personInvitationKey(link)) !== null;
	// Comes first, so that a person who says no leaves this device as it was.
	assertJoinConfirmed(db, { device: joiningDevice(installation), confirmed, config });
	// A codemem that never synced has no key and no person yet.
	const [deviceId] = ensureDeviceIdentity(db, { keysDir });
	store.adoptEnsuredDeviceIdentity(deviceId);
	if (!ensureLocalActorRecord(store)) throw new Error("device_adoption_actor_conflict");
	// Another process may have set this device up for another coordinator since the first check. That
	// happens in a transaction too.
	return db
		.transaction(() => {
			const current = readInviteConfig(installation.configPath);
			assertInviteConfigCompatibility(current, { coordinatorUrl: link.origin });
			return saveAcceptedInvitation(db, link, { replaceOpen });
		})
		.immediate();
}

/** What the browser and the admin show too, so that people can compare it. */
export function invitedDevice({ store, configPath }: InvitedInstallation) {
	const name = friendlyDeviceName({
		explicitName: String(readInviteConfig(configPath).sync_device_name ?? ""),
		osName: hostname(),
		fallbackSeed: store.deviceId,
	});
	const { publicKey } = readAccountLinkDevice(store.dbPath);
	return {
		name: normalizeIdentityDisplayName(name, "device_display_name"),
		shortKey: formatShortKeyFingerprint(fingerprintPublicKey(publicKey)),
	};
}

const browserUrl = (origin: string, path: string, attemptId: string, startCode: Uint8Array) => {
	const query = new URLSearchParams({
		attempt_id: attemptId,
		start_code: encodeCoordinatorAuthProof32(startCode),
	});
	return `${origin}${path}?${query}`;
};

/** The person may have removed or replaced it meanwhile, also in another process. */
const isStillOpen = ({ key }: AcceptedInvitation, { store }: InvitedDevice) =>
	Boolean(readAcceptedInvitation(store.db, key)?.token);

/** Prepares for a request that can add this device's key. Gives the reason when it must not be sent. */
function refusalBeforeJoining(
	invitation: AcceptedInvitation,
	device: InvitedDevice,
): InvitationFailure | null {
	if (!isStillOpen(invitation, device)) return { kind: "failed", reason: "sign_in_again" };
	try {
		prepareToJoin(device, invitation);
		return null;
	} catch {
		return { kind: "failed", reason: "device_not_ready" };
	}
}

/**
 * The first sign-in. The browser finishes it alone, and `refresh` then says what came of it. Someone
 * whom the coordinator already knows joins with it.
 */
export async function startInvitationSignIn(
	invitation: AcceptedInvitation,
	device: InvitedDevice,
): Promise<{ readonly kind: "open_browser"; readonly url: string } | InvitationFailure> {
	const refusal = refusalBeforeJoining(invitation, device);
	if (refusal) return refusal;
	const startCode = randomBytes(32);
	const answer = await (await requests(invitation, device)).startSignIn({
		deviceName: invitedDevice(device).name,
		browserStartHash: await hashCoordinatorAuthProofBytes32(startCode),
	});
	if (answer.kind === "failed") return answer;
	// The person went on to something else meanwhile.
	if (device.signal?.aborted) return { kind: "failed", reason: "sign_in_again" };
	// An earlier sign-in with another account no longer counts.
	updateAcceptedInvitation(device.store.db, invitation.key, { state: "sign_in_needed" });
	const { origin } = invitation;
	const url = browserUrl(origin, PERSON_INVITATION_BROWSER_PATH, answer.signInId, startCode);
	return { kind: "open_browser", url };
}

/** The coordinator gives cancelled, expired and unknown one answer. This device knows a bit more. */
function endedState(
	{ state, expiresAt }: AcceptedInvitation,
	now: number,
): AcceptedInvitationProgress["state"] {
	if (expiresAt && Date.parse(expiresAt) <= now) return "expired";
	if (state === "waiting" || state === "approved" || state === "cancelled") return "cancelled";
	return "unavailable";
}

function progressFrom(
	answer: Exclude<PersonInvitationStatusAnswer, { kind: "joined" }>,
): AcceptedInvitationProgress {
	if (answer.kind === "sign_in_needed")
		return { state: answer.tried ? "wrong_account" : "sign_in_needed" };
	const { kind: state, coordinatorId, invitationId, expiresAt } = answer;
	return { state, coordinatorId, invitationId, expiresAt };
}

/** Asks the coordinator how far the invitation is. Once the person joined, this sets up the device. */
export async function refreshInvitation(
	invitation: AcceptedInvitation,
	device: InvitedDevice,
): Promise<InvitationProgress> {
	const { key } = invitation;
	const { db } = device.store;
	const save = (progress: AcceptedInvitationProgress): InvitationProgress => ({
		invitation: updateAcceptedInvitation(db, key, progress) ?? invitation,
		problem: null,
	});
	if (invitation.token === null) return { invitation, problem: null };
	const answer = await (await requests(invitation, device)).status();
	// Meanwhile, the person may have given the invitation up or gone on to the next step, or another
	// process may have ended it.
	const current = readAcceptedInvitation(db, key);
	if (!current?.token || device.signal?.aborted)
		return { invitation: current ?? invitation, problem: null };
	if (answer.kind === "failed")
		return answer.reason === "invitation_unavailable"
			? save({ state: endedState(current, (device.now ?? Date.now)()) })
			: { invitation: current, problem: answer.reason };
	if (answer.kind !== "joined") return save(progressFrom(answer));
	try {
		setUpJoinedDevice(device, current, answer);
	} catch {
		const left = readAcceptedInvitation(db, key);
		return left?.token
			? { invitation: left, problem: "setup_failed" }
			: { invitation: left ?? current, problem: null };
	}
	return save({ state: "joined" });
}

/**
 * For the start of codemem. An expired link is asked about once more, because its person may have
 * joined while this device was off. Any answer ends it, and after 30 days without one it is deleted.
 * `ask` is for a caller that can also do something else about the invitation meanwhile.
 */
export async function settleExpiredInvitation(
	device: InvitedDevice,
	ask: (
		invitation: AcceptedInvitation,
		device: InvitedDevice,
	) => Promise<unknown> = refreshInvitation,
): Promise<void> {
	const { db } = device.store;
	const now = (device.now ?? Date.now)();
	clearOldInvitations(db, now);
	const open = readOpenInvitation(db);
	if (!open?.expiresAt || Date.parse(open.expiresAt) > now) return;
	await ask(open, device);
}

export type JoinInvitationResult =
	| {
			readonly kind: "joined";
			/** For this answer only. Nothing stores it. Null when the answer got lost. */
			readonly teamName: string | null;
			readonly access: FirstTimeJoinAccess | null;
			readonly progress: InvitationProgress;
	  }
	| { readonly kind: "joined_but_ended" | "browser_stopped" }
	| InvitationFailure;

type Requests = Awaited<ReturnType<typeof requests>>;

/** Repeats the same request while nobody knows whether it was saved and the link is still open here. */
async function joinUntilAnswered(
	send: Requests["join"],
	isOpen: () => boolean,
	...proof: Parameters<Requests["join"]>
): Promise<PersonInvitationJoinAnswer | PersonInvitationFailure> {
	let answer = await send(...proof);
	for (const pause of [1000, 3000]) {
		if (answer.kind !== "failed") break;
		if (answer.reason !== "unknown" && answer.reason !== "try_again_later") break;
		await delay(pause);
		if (!isOpen()) break;
		answer = await send(...proof);
	}
	return answer;
}

async function confirmInBrowser(
	invitation: AcceptedInvitation & ApprovedPersonInvitation,
	device: InvitedDevice,
	openBrowser: (url: string) => void | Promise<void>,
): Promise<PersonInvitationJoinAnswer | InvitationFailure | { kind: "browser_stopped" }> {
	const refusal = refusalBeforeJoining(invitation, device);
	if (refusal) return refusal;
	const verifier = randomBytes(32);
	const startCode = randomBytes(32);
	const signal = AbortSignal.any([
		AbortSignal.timeout(SIGN_IN_MS),
		...(device.signal ? [device.signal] : []),
	]);
	const receiver = await createPersonInvitationReceiver({ signal });
	try {
		const ask = await requests(invitation, device);
		const started = await ask.startJoin(invitation, {
			runtimeVerifierHash: await hashCoordinatorAuthProofBytes32(verifier),
			browserStartHash: await hashCoordinatorAuthProofBytes32(startCode),
			loopbackRedirect: receiver.destination,
		});
		if (started.kind === "failed") return started;
		const { attemptId } = started;
		receiver.expect(attemptId);
		const url = browserUrl(invitation.origin, "/auth/link/start", attemptId, startCode);
		let completionSecret: string;
		try {
			await openBrowser(url);
			completionSecret = await abortable(receiver.completion, signal);
		} catch {
			return { kind: "browser_stopped" };
		}
		const late = refusalBeforeJoining(invitation, device);
		if (late) return late;
		const runtimeVerifier = encodeCoordinatorAuthProof32(verifier);
		const isOpen = () => isStillOpen(invitation, device);
		return await joinUntilAnswered(ask.join, isOpen, invitation, {
			attemptId,
			runtimeVerifier,
			completionSecret,
		});
	} finally {
		await receiver.close().catch(() => {});
	}
}

/** The second sign-in of someone new, after an admin approved. It ends with the person on the Team. */
export async function joinApprovedInvitation(
	invitation: AcceptedInvitation,
	device: InvitedDevice,
	openBrowser: (url: string) => void | Promise<void>,
): Promise<JoinInvitationResult> {
	const { coordinatorId, invitationId } = invitation;
	if (!coordinatorId || !invitationId) return { kind: "failed", reason: "approval_needed" };
	const approved = { ...invitation, coordinatorId, invitationId };
	const answer = await confirmInBrowser(approved, device, openBrowser);
	if (answer.kind === "browser_stopped") return answer;
	// Also after a failure: the join may have been saved although its answer got lost.
	const progress = await refreshInvitation(invitation, device);
	if (answer.kind === "joined") {
		const { teamName, access } = answer;
		return { kind: "joined", teamName, access, progress };
	}
	if (progress.invitation.state === "joined" || progress.problem === "setup_failed")
		return { kind: "joined", teamName: null, access: null, progress };
	return answer;
}
