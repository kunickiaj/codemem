import {
	type AccessWarning,
	accessWarnings,
	ask,
	audiencePath,
	count,
	type Fields,
	filedProject,
	type LostSpaceDevice,
	list,
	lostSpaceDevice,
	object,
	type ReviewedInput,
	reviewedBody,
	SPACE_ERRORS,
	type SpaceAccessTarget,
	same,
	text,
	textOrNull,
	texts,
} from "./coordinator-access-edit-client.js";
import type { FiledProject } from "./coordinator-filed-projects.js";
import type { AccessAdminTarget } from "./coordinator-signed-admin-request.js";

/** A device that an admin can give the Space back, as it is enrolled now. */
export interface ReturnableSpaceDevice extends LostSpaceDevice {
	readonly identityId: string | null;
	readonly keyFingerprint: string;
	readonly ownershipBindingId: string | null;
}

export interface SpaceGiveBackPreview extends SpaceAccessTarget {
	readonly revision: number;
	readonly devices: readonly ReturnableSpaceDevice[];
	/** Devices that the audience admits, and that still can't have the Space back. */
	readonly notReturnable: readonly {
		readonly deviceId: string;
		/** The coordinator can be newer than this device, and give a reason that it doesn't know. */
		readonly problem: string;
		/** For `not_included`, the Teams that have to include the device first. */
		readonly teamIds: readonly string[];
	}[];
	/** The Project records filed in the Space. The `digest` covers them. */
	readonly projects: readonly FiledProject[];
	/** Show each message before the admin confirms a device. */
	readonly warnings: readonly AccessWarning[];
	readonly digest: string;
}

export interface SpaceGiveBackInput extends SpaceAccessTarget, ReviewedInput {
	readonly revision: number;
	/** The devices that the admin confirmed, one by one. */
	readonly deviceIds: readonly string[];
}

const ERRORS = [...SPACE_ERRORS, "device_not_returnable"];

function returnableDevice(value: unknown): ReturnableSpaceDevice {
	const fields = object(value);
	return {
		...lostSpaceDevice(value),
		identityId: textOrNull(fields.identity_id),
		keyFingerprint: text(fields.key_fingerprint),
		ownershipBindingId: textOrNull(fields.ownership_binding_id),
	};
}

function targetOf(fields: Fields, { groupId, scopeId }: SpaceAccessTarget): SpaceAccessTarget {
	return { groupId: same(fields.group_id, groupId), scopeId: same(fields.scope_id, scopeId) };
}

/** Lists which devices can get the Space back. The coordinator stores nothing. */
export function coordinatorPreviewSpaceGiveBackAction(
	target: AccessAdminTarget,
	space: SpaceAccessTarget,
): Promise<SpaceGiveBackPreview> {
	return ask(target, {
		method: "POST",
		path: `${audiencePath(space)}/give-back/preview`,
		body: {},
		errorCodes: ERRORS,
		read: (fields) => ({
			...targetOf(fields, space),
			revision: count(fields.revision),
			devices: list(fields.devices, returnableDevice),
			notReturnable: list(fields.not_returnable, (value) => {
				const device = object(value);
				return {
					deviceId: text(device.device_id),
					problem: text(device.problem),
					teamIds: texts(device.team_ids),
				};
			}),
			projects: list(fields.projects, filedProject),
			warnings: accessWarnings(fields.warnings),
			digest: text(fields.digest),
		}),
	});
}

/** Gives the Space back to these devices, exactly as the preview with this digest showed them. */
export function coordinatorCommitSpaceGiveBackAction(
	target: AccessAdminTarget,
	input: SpaceGiveBackInput,
): Promise<{ commitId: string }> {
	const { revision, deviceIds, digest } = input;
	return ask(target, {
		method: "POST",
		path: `${audiencePath(input)}/give-back`,
		body: { revision, device_ids: deviceIds, ...reviewedBody(input) },
		write: true,
		errorCodes: ERRORS,
		read: (fields) => {
			targetOf(fields, input);
			same(fields.digest, digest);
			same(JSON.stringify(texts(fields.device_ids)), JSON.stringify(deviceIds));
			return { commitId: text(fields.commit_id) };
		},
	});
}
