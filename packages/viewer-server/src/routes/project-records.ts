/**
 * The Projects tab's coordinator records (ADR 0009 Decision 2): list a group's records, preview a
 * change, and apply it for the revision and recipients the preview showed. Each change decides which
 * devices receive a Project's memories, so every route but the two lists needs the coordinator admin
 * secret. Without it, the records list answers with the records this device cached for its own
 * Spaces. The review list reads this device's database: each Project whose memories are split across
 * Spaces (Decision 8). So does the list of Projects whose new memories stay on this device.
 */
import {
	applyConfirmedProjectRecord,
	approvedRemoteForm,
	coordinatorEnabled,
	coordinatorListProjectSpacesAction,
	coordinatorListScopesAction,
	createSplitReviewReader,
	inOneSnapshot,
	listCachedProjectRecords,
	listProjectsKeptLocal,
	type MemoryStore,
	type ProjectRecordAdminTarget,
	type ProjectRecordProposal,
	ProjectRecordUnconfirmedError,
	previewProjectRecord,
	projectRecordRemoteForm,
	RemoteCoordinatorRequestError,
	type ReviewableProjectRecordPreview,
	readCodememConfigFile,
	readCoordinatorSyncConfig,
	repositoryIdentityFromMetadata,
	shownSessionSql,
} from "@codemem/core";
import { type Context, Hono } from "hono";
import { type AdminReads, directAdminReads } from "../admin-reads.js";
import { parseViewerJsonBody, type StoreFactory } from "./sync.js";

export const PROJECT_RECORDS_PATH = "/api/sync/project-records/v1";

type ReadConfig = typeof readCoordinatorSyncConfig;

/** The admin target, or null when this device has no admin secret for exactly one group. */
function adminTarget(readConfig: ReadConfig): ProjectRecordAdminTarget | null {
	const config = readConfig();
	const groups = config.syncCoordinatorGroups.map((group) => group.trim()).filter(Boolean);
	const remoteUrl = config.syncCoordinatorUrl.trim();
	const adminSecret = config.syncCoordinatorAdminSecret.trim();
	if (!remoteUrl || !adminSecret || groups.length !== 1 || !groups[0]) return null;
	return { remoteUrl, adminSecret, groupId: groups[0] };
}

const adminRequired = (c: Context) => c.json({ error: "coordinator_admin_required" }, 403);

/** Maps a failed coordinator call to the errors the Projects tab knows. */
function coordinatorFailure(c: Context, error: unknown) {
	if (error instanceof ProjectRecordUnconfirmedError)
		return c.json({ error: "project_record_unconfirmed" }, 502);
	const code =
		error instanceof RemoteCoordinatorRequestError ? error.code : (error as Error)?.message;
	if (code === "project_space_scope_not_found") return c.json({ error: "space_not_found" }, 404);
	return c.json({ error: "coordinator_unavailable" }, 503);
}

/** This device's cached records, with the labels it holds for their Spaces. */
function cachedList(store: MemoryStore, config: ReturnType<ReadConfig>) {
	const records = listCachedProjectRecords(store.db, config);
	const scopeIds = [...new Set(records.map((record) => record.scope_id))];
	const scopes = store.db
		.prepare(
			`SELECT scope_id, label FROM replication_scopes
			 WHERE scope_id IN (SELECT value FROM json_each(?)) ORDER BY label, scope_id`,
		)
		.all(JSON.stringify(scopeIds)) as Array<{ scope_id: string; label: string }>;
	return { records, scopes };
}

async function coordinatorList(target: ProjectRecordAdminTarget) {
	const [records, scopes] = await Promise.all([
		coordinatorListProjectSpacesAction(target),
		coordinatorListScopesAction(target),
	]);
	return {
		records: records.map(({ project_name, scope_id, approved_remotes, revision }) => ({
			project_name,
			scope_id,
			approved_remotes,
			revision,
		})),
		scopes: scopes
			.filter((scope) => scope.status === "active")
			.map(({ scope_id, label }) => ({ scope_id, label })),
	};
}

interface ListOptions {
	store: MemoryStore;
	readConfig: ReadConfig;
	adminReads: AdminReads;
}

/**
 * Without a coordinator nothing here applies. A member without the admin secret, or with several
 * groups, reads its cached records. An admin reads the coordinator's, or its cache while the
 * coordinator can't be reached.
 */
async function listRecords(c: Context, options: ListOptions) {
	const { store, readConfig, adminReads } = options;
	const config = readConfig();
	if (!coordinatorEnabled(config)) return c.json({ coordinator: false });
	const target = adminTarget(readConfig);
	if (!target) return c.json({ coordinator: true, admin: false, ...cachedList(store, config) });
	try {
		const key = ["project-records", target.remoteUrl, target.adminSecret, target.groupId];
		const want = { recent: c.req.query("recent") === "1" };
		const listed = await adminReads.read(key, () => coordinatorList(target), want);
		return c.json({ coordinator: true, admin: true, ...listed });
	} catch {
		return c.json({ coordinator: true, admin: true, stale: true, ...cachedList(store, config) });
	}
}

/**
 * This store's memories of a Project by the approved-remote form of their session's remote. The
 * remote is read as the filing check reads it: the session's `git_remote`, else the repository
 * identity its metadata recorded, which capture keeps for sessions whose `git_remote` is empty.
 * A session with a memory that this device may not read tells no remote.
 */
function detectedRemotes(store: MemoryStore, projectName: string) {
	const shown = shownSessionSql(store.ownershipFilterContext());
	const rows = store.db
		.prepare(
			`SELECT s.git_remote AS remote, s.metadata_json AS metadata_json, COUNT(*) AS memories
			 FROM memory_items m JOIN sessions s ON s.id = m.session_id
			 WHERE m.active = 1 AND COALESCE(NULLIF(TRIM(m.project), ''), s.project) = ?
			   AND ${shown.sql}
			 GROUP BY s.git_remote, s.metadata_json`,
		)
		.all(projectName, ...shown.params) as Array<{
		remote: string | null;
		metadata_json: string | null;
		memories: number;
	}>;
	const counts = new Map<string, number>();
	for (const row of rows) {
		const form =
			approvedRemoteForm(row.remote) ??
			approvedRemoteForm(repositoryIdentityFromMetadata(row.metadata_json));
		if (form) counts.set(form, (counts.get(form) ?? 0) + row.memories);
	}
	return [...counts.entries()]
		.map(([remote, memories]) => ({ remote, memories }))
		.sort((a, b) => b.memories - a.memories || a.remote.localeCompare(b.remote));
}

type ParsedChange =
	| {
			ok: true;
			proposal: ProjectRecordProposal;
			expectedRevision: number | null | undefined;
			/** The source Spaces of the preview this confirms, which its digest covers. */
			sourceScopeIds: string[];
			/** The digest of the preview this confirms, or null when the request names none. */
			reviewDigest: string | null;
	  }
	| { ok: false; error: string };

/** A Git remote URL, or a remote already in approved form such as `example.com/team/repo`. */
function remoteForm(remote: unknown): string | null {
	return typeof remote === "string" ? projectRecordRemoteForm(remote) : null;
}

export function parseRemotes(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.length > 50) return null;
	const forms = value.map(remoteForm);
	return forms.every((form): form is string => form !== null) ? [...new Set(forms)].sort() : null;
}

function parseRevision(value: unknown): number | null | undefined | false {
	if (value === undefined || value === null) return value;
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : false;
}

const parseSources = (value: unknown) =>
	Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const parseDigest = (value: unknown) =>
	typeof value === "string" && /^[0-9a-f]{64}$/u.test(value) ? value : null;

async function readChange(c: Context): Promise<ParsedChange> {
	const body = await parseViewerJsonBody(c);
	const name = typeof body?.project_name === "string" ? body.project_name.trim() : "";
	const scopeId = body?.scope_id;
	if (!body || !name || (scopeId !== null && (typeof scopeId !== "string" || !scopeId.trim())))
		return { ok: false, error: "project_record_invalid" };
	// Choose Space still holds the record's remotes when the admin picks This device only. A deletion
	// approves none, so they are not checked: the record can have more than this route accepts.
	const approvedRemotes = scopeId === null ? [] : parseRemotes(body.approved_remotes ?? []);
	if (!approvedRemotes) return { ok: false, error: "invalid_remote" };
	const expectedRevision = parseRevision(body.expected_revision);
	if (expectedRevision === false) return { ok: false, error: "project_record_invalid" };
	return {
		ok: true,
		proposal: { projectName: name, scopeId: scopeId?.trim() ?? null, approvedRemotes },
		expectedRevision,
		sourceScopeIds: parseSources(body.source_scope_ids),
		reviewDigest: parseDigest(body.review_digest),
	};
}

/** This device as the Viewer names it: its configured name, else its id. */
function thisDevice(store: MemoryStore) {
	const name = String(readCodememConfigFile().sync_device_name ?? "").trim();
	return { device_id: store.deviceId, name: name || null };
}

/**
 * Adds the devices the preview could not see to its Not counted list, so incomplete evidence
 * always shows: members missing from the device listing, and this device when it has no sync id.
 */
export function withUncountedEvidence(
	preview: ReviewableProjectRecordPreview,
	store: MemoryStore,
): ReviewableProjectRecordPreview {
	const unlisted = preview.unknown.flatMap((reason) =>
		reason.startsWith("device_not_listed:")
			? [{ device_id: reason.slice("device_not_listed:".length), name: null }]
			: [],
	);
	const local = preview.unknown.includes("local_device_unknown") ? [thisDevice(store)] : [];
	const known = new Set(preview.uncounted_devices.map((device) => device.device_id));
	const added = [...unlisted, ...local].filter((device) => {
		if (known.has(device.device_id)) return false;
		known.add(device.device_id);
		return true;
	});
	return { ...preview, uncounted_devices: [...preview.uncounted_devices, ...added] };
}

async function previewChange(c: Context, store: MemoryStore, target: ProjectRecordAdminTarget) {
	const change = await readChange(c);
	if (!change.ok) return c.json({ error: change.error }, 400);
	try {
		const preview = await previewProjectRecord(store.db, target, change.proposal, () =>
			store.ownershipFilterContext(),
		);
		return c.json({ preview: withUncountedEvidence(preview, store) });
	} catch (error) {
		return coordinatorFailure(c, error);
	}
}

const APPLY_REFUSED = {
	conflict: "project_record_conflict",
	older_clients: "older_clients",
	recipients_changed: "project_record_recipients_changed",
	recipients_unverified: "project_record_recipients_unverified",
	coordinator_outdated: "coordinator_outdated",
	update_required: "codemem_update_required",
} as const;

async function applyChange(c: Context, store: MemoryStore, target: ProjectRecordAdminTarget) {
	const change = await readChange(c);
	if (!change.ok) return c.json({ error: change.error }, 400);
	const { proposal, expectedRevision, sourceScopeIds, reviewDigest } = change;
	// Both come from the preview the admin confirmed, so the write covers only what it showed.
	if (expectedRevision === undefined || !reviewDigest)
		return c.json({ error: "project_record_invalid" }, 400);
	try {
		const confirmed = { proposal, expectedRevision, sourceScopeIds, reviewDigest };
		const result = await applyConfirmedProjectRecord(store.db, target, confirmed);
		if (result === "recorded" || result === "unchanged") return c.json({ result });
		return c.json({ error: APPLY_REFUSED[result] }, 409);
	} catch (error) {
		return coordinatorFailure(c, error);
	}
}

const KEPT_LOCAL_CACHE_MS = 60_000;

/** Changes with every write to the database, by this connection or another one. */
function databaseVersion(db: MemoryStore["db"]): string {
	const others = db.prepare("PRAGMA data_version").pluck().get();
	const own = db.prepare("SELECT total_changes()").pluck().get();
	return `${others}:${own}`;
}

/**
 * The Projects whose new memories stay on this device. The report walks the device's recent
 * memories, so it is reused for a minute, but only while the database, the coordinator settings
 * and this device's key are unchanged.
 */
function keptLocalReader(getStore: StoreFactory, readConfig: ReadConfig) {
	let cached: {
		db: MemoryStore["db"];
		version: string;
		at: number;
		items: ReturnType<typeof listProjectsKeptLocal>;
	} | null = null;
	return (c: Context) => {
		const config = readConfig();
		const store = getStore();
		const { db } = store;
		const version = JSON.stringify([
			databaseVersion(db),
			// The device's key is read from outside the database and decides what it may read.
			store.localReader(),
			config.syncCoordinatorUrl,
			config.syncCoordinatorGroups,
		]);
		const reusable = cached?.db === db && cached.version === version;
		if (!cached || !reusable || Date.now() - cached.at >= KEPT_LOCAL_CACHE_MS)
			cached = { db, version, at: Date.now(), items: listProjectsKeptLocal(store, config) };
		return c.json({ items: cached.items });
	};
}

export function projectRecordRoutes(
	getStore: StoreFactory,
	readConfig: ReadConfig = readCoordinatorSyncConfig,
	adminReads: AdminReads = directAdminReads,
) {
	const app = new Hono();
	const withAdmin =
		(handler: (c: Context, target: ProjectRecordAdminTarget) => Promise<Response> | Response) =>
		(c: Context) => {
			const target = adminTarget(readConfig);
			return target ? handler(c, target) : adminRequired(c);
		};
	app.get(PROJECT_RECORDS_PATH, (c) =>
		listRecords(c, { store: getStore(), readConfig, adminReads }),
	);
	const readSplitReview = createSplitReviewReader();
	app.get(`${PROJECT_RECORDS_PATH}/review`, async (c) => {
		const { signal } = c.req.raw;
		const review = await readSplitReview(getStore(), readConfig(), signal);
		if (!review || signal.aborted || !review.isCurrent())
			return c.json({ error: "project_review_unavailable" }, 503);
		return c.json(review.value);
	});
	app.get(
		`${PROJECT_RECORDS_PATH}/remotes`,
		withAdmin((c) => {
			const project = c.req.query("project")?.trim();
			if (!project) return c.json({ error: "project_record_invalid" }, 400);
			return c.json({
				remotes: inOneSnapshot(getStore().db, () => detectedRemotes(getStore(), project)),
			});
		}),
	);
	app.post(
		`${PROJECT_RECORDS_PATH}/preview`,
		withAdmin((c, target) => previewChange(c, getStore(), target)),
	);
	app.get(`${PROJECT_RECORDS_PATH}/kept-local`, keptLocalReader(getStore, readConfig));
	app.post(
		`${PROJECT_RECORDS_PATH}/apply`,
		withAdmin((c, target) => applyChange(c, getStore(), target)),
	);
	return app;
}
