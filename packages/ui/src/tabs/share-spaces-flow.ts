import type { Follow } from "../lib/api/admin-work";
import {
	commitSpaceAccess,
	type DeviceLabel,
	loadSpaceAccess,
	type ManagedSpace,
	previewSpaceAccess,
	type SpaceAccess,
	type SpaceAccessEdit,
	SpaceAccessError,
	type SpaceAccessPreview,
	type TeamChoice,
} from "../lib/api/space-access";

/*
 * Shares several Spaces of one group with a Team. Each Space has its own review and is saved with
 * exactly that review, through the same requests as the dialog for one Space.
 */

export const shareCalls = {
	load: loadSpaceAccess,
	preview: previewSpaceAccess,
	commit: commitSpaceAccess,
};
export type ShareCalls = typeof shareCalls;

/** Runs one request, and can be waited for or stopped. */
export type RunRequest = <T>(send: (follow: Follow) => Promise<T>) => Promise<T>;

export interface ReadyShare {
	readonly state: "ready";
	readonly space: ManagedSpace;
	readonly edit: SpaceAccessEdit;
	readonly preview: SpaceAccessPreview;
	/** Devices with access whose direct access is removed, because the Team covers them. */
	readonly throughTeam: readonly DeviceLabel[];
	/** Why the review allows no save, or null. */
	readonly blocked: string | null;
}

export type SpaceShare =
	| ReadyShare
	| { readonly state: "already_shared"; readonly space: ManagedSpace }
	| { readonly state: "left_out"; readonly space: ManagedSpace; readonly reason: string };

export const spaceKey = ({ groupId, spaceId }: ManagedSpace) => JSON.stringify([groupId, spaceId]);

const TEAM_CHANGED = "The Team changed while you were reviewing the Spaces. Review them again.";
const REFUSED_HERE = "This device refuses to give access to one of the devices.";
const NEEDS_REVIEW =
	"A device hasn't been reviewed in its Team. Include it in the Team, or remove it from this Space.";

/** Refusals that are about one Space. Any other error ends the whole review. */
const ABOUT_ONE_SPACE: ReadonlySet<string> = new Set(
	[
		"space_not_found",
		"refused",
		"key_choice_needed",
		"changed",
		"device_unknown",
		"device_kept_out",
		"nothing_to_change",
	].map((refusal) => `space_access_${refusal}`),
);

const KEY_CHANGED =
	"A device's key or sign-in changed. Choose Change access on this Space to renew or remove its access.";
const reasonOf = ({ code, message }: SpaceAccessError) =>
	code === "space_access_key_choice_needed" ? KEY_CHANGED : message;

const isAboutOneSpace = (error: unknown): error is SpaceAccessError =>
	error instanceof SpaceAccessError && ABOUT_ONE_SPACE.has(error.code ?? "");

/** The Teams of the group. Every Space of the group lists them, so the first one that answers does. */
export async function loadTeams(
	spaces: readonly ManagedSpace[],
	{ calls, run }: { calls: ShareCalls; run: RunRequest },
): Promise<TeamChoice[]> {
	let missing: unknown = new SpaceAccessError("This device can't change access to any Space.");
	for (const space of spaces) {
		try {
			return (await run((follow) => calls.load(space, follow))).teams;
		} catch (error) {
			if (!isAboutOneSpace(error)) throw error;
			missing = error;
		}
	}
	throw missing;
}

/** Everything as the Space has it now, and the Team. */
const editWith = ({ revision, inventory, ...access }: SpaceAccess, teamId: string) => ({
	revision,
	inventory,
	deviceIds: access.devices.filter((row) => row.selected).map((row) => row.deviceId),
	addBack: [],
	removeOldEntries: [],
	keepDirect: [],
	teamIds: [...access.teams.filter((row) => row.selected).map((row) => row.teamId), teamId],
	identityIds: access.people.filter((row) => row.selected).map((row) => row.identityId),
});

function blockedBy({ refusedHere, needsReview }: SpaceAccessPreview): string | null {
	if (refusedHere.length > 0) return REFUSED_HERE;
	return needsReview.length > 0 ? NEEDS_REVIEW : null;
}

async function reviewSpace(
	space: ManagedSpace,
	teamId: string,
	{ calls, run }: { calls: ShareCalls; run: RunRequest },
): Promise<SpaceShare> {
	try {
		const access = await run((follow) => calls.load(space, follow));
		if (access.teams.some((team) => team.teamId === teamId && team.selected))
			return { state: "already_shared", space };
		const edit = editWith(access, teamId);
		const preview = await run((follow) => calls.preview(space, edit, follow));
		const withAccess = new Set(
			access.devices.filter((row) => row.hasAccess).map((row) => row.deviceId),
		);
		const throughTeam = preview.coveredNow.filter((row) => withAccess.has(row.deviceId));
		return { state: "ready", space, edit, preview, throughTeam, blocked: blockedBy(preview) };
	} catch (error) {
		if (!isAboutOneSpace(error)) throw error;
		return { state: "left_out", space, reason: reasonOf(error) };
	}
}

/** The people are shown once for all Spaces, so every review has to be about the same Team. */
function requireOneTeam(shares: readonly SpaceShare[]): void {
	const teams = shares.flatMap((share) =>
		share.state === "ready" ? [JSON.stringify(share.preview.addedTeams)] : [],
	);
	if (new Set(teams).size > 1) throw new SpaceAccessError(TEAM_CHANGED);
}

export async function reviewSpaces(
	{ spaces, teamId }: { spaces: readonly ManagedSpace[]; teamId: string },
	context: { calls: ShareCalls; run: RunRequest; onSpace: (index: number) => void },
): Promise<SpaceShare[]> {
	const shares: SpaceShare[] = [];
	for (const [index, space] of spaces.entries()) {
		context.onSpace(index);
		shares.push(await reviewSpace(space, teamId, context));
	}
	requireOneTeam(shares);
	return shares;
}

/** A device would lose access, which sharing with a Team rarely does. */
export const losesAccess = ({ preview }: ReadyShare) => preview.loses.length > 0;

/** The Spaces that a new review selects. The admin adds one that ends access on purpose. */
export const firstSelection = (shares: readonly SpaceShare[]): ReadonlySet<string> =>
	new Set(
		shares.flatMap((share) =>
			share.state === "ready" && !share.blocked && !losesAccess(share)
				? [spaceKey(share.space)]
				: [],
		),
	);

/** What the save sends. */
export const selectedShares = (
	shares: readonly SpaceShare[],
	selected: ReadonlySet<string>,
): ReadyShare[] =>
	shares.filter(
		(share): share is ReadyShare =>
			share.state === "ready" && !share.blocked && selected.has(spaceKey(share.space)),
	);

export interface ShareOutcome {
	readonly saved: readonly ManagedSpace[];
	/** The Space at which the save stopped. */
	readonly stopped: {
		readonly space: ManagedSpace;
		readonly message: string;
		/** False when the change may have been saved. */
		readonly isRefusal: boolean;
	} | null;
	readonly notStarted: readonly ManagedSpace[];
}

const UNCONFIRMED = "Couldn't confirm the change.";

/** Saves one Space after another, and stops at the first one that isn't confirmed. */
export async function saveShares(
	shares: readonly ReadyShare[],
	context: {
		calls: ShareCalls;
		run: RunRequest;
		adminDevicesUpgraded: boolean;
		onSpace: (index: number) => void;
	},
): Promise<ShareOutcome> {
	const { calls, run, adminDevicesUpgraded, onSpace } = context;
	const spaces = shares.map(({ space }) => space);
	for (const [index, { space, edit, preview }] of shares.entries()) {
		onSpace(index);
		const { digest, projectsDigest } = preview;
		const change = { ...edit, digest, projectsDigest, adminDevicesUpgraded };
		try {
			await run((follow) => calls.commit(space, change, follow));
		} catch (error) {
			const known = error instanceof SpaceAccessError ? error : null;
			const isRefusal = known?.isRefusal ?? false;
			return {
				saved: spaces.slice(0, index),
				stopped: { space, message: isRefusal && known ? known.message : UNCONFIRMED, isRefusal },
				notStarted: spaces.slice(index + 1),
			};
		}
	}
	return { saved: spaces, stopped: null, notStarted: [] };
}
