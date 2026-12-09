/* Viewer calls for reviewing which of a set-up Team's member devices receive
 * its Projects. Answers are checked before use, and only known error codes
 * reach the UI. */

import { readJsonPayload } from "./internal";

export const TEAM_DEVICE_REVIEW_ERROR_CODES = [
	"invalid_input",
	"coordinator_admin_required",
	"team_not_found",
	"team_not_reviewable",
	"device_not_found",
	"device_assignment_changed",
	"device_left_out_by_recovery",
	"device_excluded_by_setup",
	"team_device_review_failed",
] as const;

export type TeamDeviceReviewErrorCode = (typeof TEAM_DEVICE_REVIEW_ERROR_CODES)[number];

const KNOWN_ERRORS = new Set<string>(TEAM_DEVICE_REVIEW_ERROR_CODES);

export class TeamDeviceReviewApiError extends Error {
	constructor(
		readonly statusCode: number,
		readonly errorCode: TeamDeviceReviewErrorCode,
	) {
		super(errorCode);
		this.name = "TeamDeviceReviewApiError";
	}
}

export interface TeamReviewDevice {
	deviceId: string;
	displayName: string | null;
	identityId: string;
	identityDisplayName: string | null;
	assignmentVersion: number;
	decision: "included" | "excluded" | "unresolved" | null;
	eligible: boolean;
	leftOutByRecovery: boolean;
}

const DECISIONS = new Set(["included", "excluded", "unresolved"]);

const isObject = (value: unknown): value is Record<string, unknown> =>
	Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isNullableText = (value: unknown) => value === null || typeof value === "string";

function parseDevice(value: unknown): TeamReviewDevice | null {
	if (!isObject(value)) return null;
	const { deviceId, displayName, identityId, identityDisplayName, assignmentVersion } = value;
	const { decision, eligible, leftOutByRecovery } = value;
	if (!isText(deviceId) || !isText(identityId)) return null;
	if (!isNullableText(displayName) || !isNullableText(identityDisplayName)) return null;
	if (!Number.isSafeInteger(assignmentVersion)) return null;
	if (decision !== null && !DECISIONS.has(String(decision))) return null;
	if (typeof eligible !== "boolean" || typeof leftOutByRecovery !== "boolean") return null;
	return {
		deviceId,
		displayName: displayName as string | null,
		identityId,
		identityDisplayName: identityDisplayName as string | null,
		assignmentVersion: assignmentVersion as number,
		decision: decision as TeamReviewDevice["decision"],
		eligible,
		leftOutByRecovery,
	};
}

/** Covers the request and reading its body, so a stalled server can't keep the dialog busy. */
const REQUEST_TIMEOUT_MS = 30_000;

async function request(path: string, init?: RequestInit): Promise<unknown> {
	let response: Response;
	let payload: unknown;
	try {
		response = await fetch(path, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
		({ payload } = await readJsonPayload<unknown>(response));
	} catch {
		throw new TeamDeviceReviewApiError(0, "team_device_review_failed");
	}
	if (!response.ok) {
		const code = isObject(payload) && typeof payload.error === "string" ? payload.error : "";
		throw new TeamDeviceReviewApiError(
			response.status,
			KNOWN_ERRORS.has(code) ? (code as TeamDeviceReviewErrorCode) : "team_device_review_failed",
		);
	}
	return payload;
}

const devicesPath = (teamId: string) =>
	`/api/sync/recipient-policy/v1/teams/${encodeURIComponent(teamId)}/devices`;

/** The Team's member devices, with whether each receives the Team now. */
export async function loadTeamReviewDevices(teamId: string): Promise<TeamReviewDevice[]> {
	const payload = await request(devicesPath(teamId));
	if (!isObject(payload) || !Array.isArray(payload.devices))
		throw new TeamDeviceReviewApiError(200, "team_device_review_failed");
	const devices = payload.devices.map(parseDevice);
	if (devices.some((device) => device === null))
		throw new TeamDeviceReviewApiError(200, "team_device_review_failed");
	return devices as TeamReviewDevice[];
}

/** Includes or excludes one device, for the binding version the reviewer saw. */
export async function saveTeamDeviceDecision(input: {
	teamId: string;
	deviceId: string;
	decision: "included" | "excluded";
	assignmentVersion: number;
}): Promise<TeamReviewDevice> {
	const payload = await request(
		`${devicesPath(input.teamId)}/${encodeURIComponent(input.deviceId)}/decision`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				decision: input.decision,
				assignmentVersion: input.assignmentVersion,
			}),
		},
	);
	const device = isObject(payload) ? parseDevice(payload.device) : null;
	if (!device) throw new TeamDeviceReviewApiError(200, "team_device_review_failed");
	return device;
}
