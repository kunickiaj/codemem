import type { Context, Hono } from "hono";
import type { CoordinatorAudienceEntry } from "./coordinator-audience-derivation.js";
import { type CoordinatorSignedRouteDeps, signedCaller } from "./coordinator-signed-route.js";
import type { AudienceCommitRefusal } from "./coordinator-space-audience-commit.js";
import type {
	AudienceEdit,
	AudiencePlan,
	SpaceAudience,
	SpaceTarget,
} from "./coordinator-space-audience-plan.js";
import type { CoordinatorEnrollment, CoordinatorStore } from "./coordinator-store-contract.js";

const PATH = "/v1/admin/groups/:group_id/scopes/:scope_id/audience";
/** Room for the largest audience an edit may hold, with IDs of ordinary length. */
const MAX_BODY_BYTES = 512 * 1024;

type Fields = Record<string, unknown>;
type Operations = NonNullable<CoordinatorStore["spaceAudiences"]>;

const REFUSAL_STATUS = {
	audience_invalid: 400,
	audience_unavailable: 503,
	group_not_adopted: 409,
	space_not_found: 404,
	audience_revision_conflict: 409,
	audience_too_large: 413,
	audience_evidence_incomplete: 409,
	audience_plan_changed: 409,
	upgrade_confirmation_required: 409,
	signer_not_current: 403,
} as const satisfies Record<AudienceCommitRefusal["reason"], number>;

const hasOnly = (fields: Fields, names: readonly string[]) =>
	Object.keys(fields).length === names.length && names.every((name) => name in fields);
const isText = (value: unknown): value is string => typeof value === "string";

/** Checks the form only. The store decides whether the values make sense. */
function entryFrom(value: unknown): CoordinatorAudienceEntry | null {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
	const fields = value as Fields;
	const { kind, identity_id: identityId, team_id: teamId } = fields;
	if (kind === "identity" && hasOnly(fields, ["kind", "identity_id"]) && isText(identityId))
		return { kind, identityId };
	if (kind === "team" && hasOnly(fields, ["kind", "team_id"]) && isText(teamId))
		return { kind, teamId };
	const names = ["kind", "device_id", "key_fingerprint", "ownership_binding_id"];
	if (kind !== "device" || !hasOnly(fields, names)) return null;
	const { device_id: deviceId, key_fingerprint: keyFingerprint } = fields;
	const { ownership_binding_id: ownershipBindingId } = fields;
	if (!isText(deviceId) || !isText(keyFingerprint)) return null;
	if (ownershipBindingId !== null && !isText(ownershipBindingId)) return null;
	return { kind, deviceId, keyFingerprint, ownershipBindingId };
}

function editFrom(fields: Fields, target: SpaceTarget): AudienceEdit | null {
	const { revision, entries: list } = fields;
	if (typeof revision !== "number" || !Array.isArray(list)) return null;
	const entries = list.map(entryFrom).filter((entry) => entry !== null);
	return entries.length === list.length ? { ...target, revision, entries } : null;
}

const EDIT_FIELDS = ["revision", "entries"];
const COMMIT_FIELDS = [...EDIT_FIELDS, "digest", "admin_devices_upgraded"];

function entryJson(entry: CoordinatorAudienceEntry) {
	switch (entry.kind) {
		case "device":
			return {
				kind: entry.kind,
				device_id: entry.deviceId,
				key_fingerprint: entry.keyFingerprint,
				ownership_binding_id: entry.ownershipBindingId,
			};
		case "identity":
			return { kind: entry.kind, identity_id: entry.identityId };
		case "team":
			return { kind: entry.kind, team_id: entry.teamId };
	}
}

const headerJson = (audience: Pick<SpaceAudience, "revision" | "entries"> & SpaceTarget) => ({
	group_id: audience.groupId,
	scope_id: audience.scopeId,
	revision: audience.revision,
	entries: audience.entries.map(entryJson),
});

const audienceJson = (audience: SpaceAudience) => ({
	...headerJson(audience),
	coordinator_id: audience.coordinatorId,
	members: audience.members.map(({ deviceId, status, current }) => ({
		device_id: deviceId,
		status,
		current,
	})),
	devices: audience.devices.map((device) => ({
		device_id: device.deviceId,
		enabled: device.enabled === 1,
		key_fingerprint: device.keyFingerprint,
		ownership_binding_id: device.ownershipBindingId,
	})),
});

const planJson = (plan: Omit<AudiencePlan, "kind">) => ({
	...headerJson(plan),
	gains: plan.gains,
	loses: plan.loses,
	unchanged: plan.unchanged,
	stays_removed: plan.staysRemoved,
	without_access: plan.withoutAccess,
	digest: plan.digest,
});

type Answer = AudienceCommitRefusal | { kind: "answer"; json: Fields };
interface Call {
	readonly operations: Operations;
	readonly target: SpaceTarget;
	readonly caller: CoordinatorEnrollment;
	readonly body: Fields;
}

const INVALID = { kind: "refused", reason: "audience_invalid" } as const;

async function read({ operations, target }: Call): Promise<Answer> {
	const audience = await operations.read(target);
	if (audience.kind === "refused") return audience;
	return { kind: "answer", json: audienceJson(audience) };
}

async function preview({ operations, target, body }: Call): Promise<Answer> {
	const edit = hasOnly(body, EDIT_FIELDS) ? editFrom(body, target) : null;
	if (!edit) return INVALID;
	const result = await operations.preview(edit);
	if (result.kind === "refused") return result;
	const { batchMs: batch_ms, needsUpgradeConfirmation: needs_upgrade_confirmation } = result;
	return {
		kind: "answer",
		json: { ...planJson(result), needs_upgrade_confirmation, batch_ms },
	};
}

async function commit({ operations, target, body, caller }: Call): Promise<Answer> {
	const edit = hasOnly(body, COMMIT_FIELDS) ? editFrom(body, target) : null;
	const { digest, admin_devices_upgraded: adminDevicesUpgraded } = body;
	if (!edit || !isText(digest) || typeof adminDevicesUpgraded !== "boolean") return INVALID;
	const signedBy = { deviceId: caller.device_id, publicKey: caller.public_key };
	const result = await operations.commit({ ...edit, digest, adminDevicesUpgraded, signedBy });
	if (result.kind === "refused") return result;
	return { kind: "answer", json: { ...planJson(result), commit_id: result.commitId } };
}

function respond(c: Context, answer: Answer): Response {
	if (answer.kind === "answer")
		return c.json({ ...answer.json, request_nonce: c.req.header("X-Opencode-Nonce") });
	const { reason } = answer;
	const detail =
		"problem" in answer ? { problem: answer.problem, subject_id: answer.subjectId ?? null } : {};
	return c.json({ error: reason, ...detail }, REFUSAL_STATUS[reason]);
}

/** Needs the admin secret and the signature of a device enrolled in the group. */
async function serve(
	c: Context,
	deps: CoordinatorSignedRouteDeps,
	answer: (call: Call) => Promise<Answer>,
): Promise<Response> {
	c.header("Cache-Control", "no-store");
	const admin = deps.authorizeAdmin(c.req.header("X-Codemem-Coordinator-Admin"));
	if (!admin.ok)
		return (
			deps.rateLimitedResponse(c, c.req.path, { authenticated: false }) ??
			c.json({ error: admin.error }, 401)
		);
	if (new URL(c.req.url).search) return respond(c, INVALID);
	const raw = await deps.readRequestBytes(c, MAX_BODY_BYTES);
	if (!raw) return c.json({ error: "body_too_large" }, 413);
	const body = c.req.method === "GET" ? {} : deps.parseJsonObject(raw);
	if (!body) return respond(c, INVALID);
	const target = {
		groupId: String(c.req.param("group_id") ?? ""),
		scopeId: String(c.req.param("scope_id") ?? ""),
	};
	const store = deps.storeFactory();
	try {
		const caller = await signedCaller(c, deps, store, target.groupId, raw);
		if (caller instanceof Response) return caller;
		const operations = store.spaceAudiences;
		if (!operations) return respond(c, { kind: "refused", reason: "audience_unavailable" });
		return respond(c, await answer({ operations, target, caller, body }));
	} catch {
		// A write that failed here may still have been applied. The caller reads the audience again.
		return respond(c, { kind: "refused", reason: "audience_unavailable" });
	} finally {
		await store.close();
	}
}

/** Reads, previews and commits the audience of a Space in an adopted group. */
export function registerCoordinatorSpaceAudienceRoutes(
	app: Hono,
	deps: CoordinatorSignedRouteDeps,
): void {
	app.get(PATH, (c) => serve(c, deps, read));
	app.post(`${PATH}/preview`, (c) => serve(c, deps, preview));
	app.post(PATH, (c) => serve(c, deps, commit));
}
