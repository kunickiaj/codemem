import { type CoordinatorUrlRefusal, coordinatorUrlRefusal } from "./coordinator-url-policy.js";
import { getCodememEnvOverrides, readCodememConfigFile } from "./observer-config.js";

type ConfigRecord = Record<string, unknown>;

export type BoundaryMigrationMode = "off" | "report" | "on";

export interface SpaceMigrationSelection {
	readonly groupId: string;
	readonly coordinatorUrl: string;
	readonly sourceScopeIds: ReadonlySet<string>;
	/**
	 * Set for the Spaces this device belongs to when `sync_space_migration` is on. The device
	 * then acknowledges each prepared move itself. A test fixture selection leaves it unset.
	 */
	readonly spaceMigration?: true;
}

function clean(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function parseIntOr(value: unknown, fallback: number): number {
	if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
	if (typeof value === "string" && /^-?\d+$/.test(value.trim()))
		return Number.parseInt(value.trim(), 10);
	return fallback;
}

function parseBoolOr(value: unknown, fallback: boolean): boolean {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (["1", "true", "yes", "on"].includes(normalized)) return true;
		if (["0", "false", "no", "off"].includes(normalized)) return false;
	}
	return fallback;
}

function parseStringList(value: unknown): string[] {
	if (Array.isArray(value)) {
		return value
			.filter((item): item is string => typeof item === "string")
			.map((item) => item.trim())
			.filter(Boolean);
	}
	if (typeof value === "string") {
		return value
			.split(",")
			.map((item) => item.trim())
			.filter(Boolean);
	}
	return [];
}

export interface CoordinatorSyncConfig {
	syncEnabled: boolean;
	syncHost: string;
	syncPort: number;
	syncIntervalS: number;
	syncAdvertise: string;
	syncMdns: boolean;
	syncRetentionEnabled: boolean;
	syncRetentionMaxAgeDays: number;
	syncRetentionMaxSizeMb: number;
	syncRetentionIntervalS: number;
	syncRetentionMaxRuntimeMs: number;
	syncRetentionMaxOpsPerPass: number;
	rawEventsRetentionEnabled: boolean;
	/** Whether raw_events_retention_enabled was explicitly set (file or env), so
	 * callers can treat an explicit `false` as authoritative over legacy knobs. */
	rawEventsRetentionConfigured: boolean;
	rawEventsRetentionMaxAgeDays: number;
	/**
	 * `sync_allow_legacy_plaintext`, default false. True lets direct sync with a
	 * peer that has no direct Noise fall back to plaintext, in both directions.
	 */
	syncAllowLegacyPlaintext: boolean;
	syncProjectsInclude: string[];
	syncProjectsExclude: string[];
	syncBoundaryMigrationEnabled?: boolean;
	/** `sync_space_migration: "on"`: take part in moving this device's Spaces into Projects. */
	syncSpaceMigrationEnabled?: boolean;
	syncOpsLimit: number;
	/** Empty when no coordinator is configured, and when the configured URL is refused. */
	syncCoordinatorUrl: string;
	/**
	 * Why the configured coordinator URL is not used, such as plain http to another
	 * host. The device then behaves as if no coordinator were configured.
	 */
	syncCoordinatorUrlRefusal?: CoordinatorUrlRefusal | null;
	syncCoordinatorGroup: string;
	syncCoordinatorGroups: string[];
	syncCoordinatorTimeoutS: number;
	syncCoordinatorPresenceTtlS: number;
	syncCoordinatorAdminSecret: string;
	spaceMigrationSelection?: SpaceMigrationSelection;
}

function readRawSyncConfig(config?: ConfigRecord): ConfigRecord {
	const raw = { ...(config ?? readCodememConfigFile()) } as ConfigRecord;
	const envOverrides = getCodememEnvOverrides();
	for (const key of Object.keys(envOverrides)) {
		const value = process.env[envOverrides[key] as string];
		if (value != null) raw[key] = value;
	}
	return raw;
}

/** Device-side relay settings. Relay runs automatically when the coordinator advertises it. */
export interface RelayClientSettings {
	/** `sync_relay_enabled`, default true. False opts this device out and skips every relay fetch. */
	enabled: boolean;
	/** `sync_relay_service_key`: explicit operator key that wins over the advertised key. */
	serviceKey: string;
}

export function readRelayClientSettings(config?: ConfigRecord): RelayClientSettings {
	const raw = readRawSyncConfig(config);
	return {
		enabled: parseBoolOr(raw.sync_relay_enabled, true),
		serviceKey: clean(raw.sync_relay_service_key),
	};
}

/**
 * Only `on` enables Project moves. Invalid settings disable migration.
 */
export function readBoundaryMigrationMode(config?: ConfigRecord): BoundaryMigrationMode {
	return parseBoundaryMigrationMode(readRawSyncConfig(config).sync_boundary_migration);
}

function parseBoundaryMigrationMode(value: unknown): BoundaryMigrationMode {
	const mode = clean(value).toLowerCase();
	if (mode === "report" || mode === "on") return mode;
	return "off";
}

export function readCoordinatorSyncConfig(config?: ConfigRecord): CoordinatorSyncConfig {
	const raw = readRawSyncConfig(config);
	const syncCoordinatorGroup = clean(raw.sync_coordinator_group);
	const syncCoordinatorGroups = parseStringList(raw.sync_coordinator_groups);
	if (syncCoordinatorGroups.length === 0 && syncCoordinatorGroup) {
		syncCoordinatorGroups.push(syncCoordinatorGroup);
	}
	const spaceMigrationSelection = readTestNamedAttachment(raw, syncCoordinatorGroups);
	const configuredCoordinatorUrl = clean(raw.sync_coordinator_url);
	const syncCoordinatorUrlRefusal = configuredCoordinatorUrl
		? coordinatorUrlRefusal(configuredCoordinatorUrl)
		: null;
	return {
		syncEnabled: parseBoolOr(raw.sync_enabled, false),
		syncHost: clean(raw.sync_host) || "0.0.0.0",
		syncPort: parseIntOr(raw.sync_port, 7337),
		syncIntervalS: parseIntOr(raw.sync_interval_s, 120),
		syncAdvertise: clean(raw.sync_advertise) || "auto",
		syncMdns: parseBoolOr(raw.sync_mdns, false),
		syncRetentionEnabled: parseBoolOr(raw.sync_retention_enabled, false),
		syncRetentionMaxAgeDays: Math.max(1, parseIntOr(raw.sync_retention_max_age_days, 30)),
		syncRetentionMaxSizeMb: Math.max(1, parseIntOr(raw.sync_retention_max_size_mb, 512)),
		syncRetentionIntervalS: Math.max(5, parseIntOr(raw.sync_retention_interval_s, 300)),
		syncRetentionMaxRuntimeMs: Math.max(100, parseIntOr(raw.sync_retention_max_runtime_ms, 2000)),
		syncRetentionMaxOpsPerPass: Math.max(1, parseIntOr(raw.sync_retention_max_ops_per_pass, 5000)),
		rawEventsRetentionEnabled: parseBoolOr(raw.raw_events_retention_enabled, false),
		rawEventsRetentionConfigured: raw.raw_events_retention_enabled !== undefined,
		rawEventsRetentionMaxAgeDays: Math.max(
			1,
			parseIntOr(raw.raw_events_retention_max_age_days, 90),
		),
		syncAllowLegacyPlaintext: parseBoolOr(raw.sync_allow_legacy_plaintext, false),
		syncProjectsInclude: parseStringList(raw.sync_projects_include),
		syncProjectsExclude: parseStringList(raw.sync_projects_exclude),
		syncBoundaryMigrationEnabled:
			!spaceMigrationSelection && parseBoundaryMigrationMode(raw.sync_boundary_migration) === "on",
		syncSpaceMigrationEnabled:
			!spaceMigrationSelection && clean(raw.sync_space_migration).toLowerCase() === "on",
		syncOpsLimit: Math.max(1, Math.min(1000, parseIntOr(raw.sync_ops_limit, 500))),
		syncCoordinatorUrl: syncCoordinatorUrlRefusal ? "" : configuredCoordinatorUrl,
		syncCoordinatorUrlRefusal,
		syncCoordinatorGroup,
		syncCoordinatorGroups,
		syncCoordinatorTimeoutS: parseIntOr(raw.sync_coordinator_timeout_s, 3),
		syncCoordinatorPresenceTtlS: parseIntOr(raw.sync_coordinator_presence_ttl_s, 180),
		syncCoordinatorAdminSecret: clean(raw.sync_coordinator_admin_secret),
		...(spaceMigrationSelection && { spaceMigrationSelection }),
	};
}

function readTestNamedAttachment(
	raw: ConfigRecord,
	groups: string[],
): SpaceMigrationSelection | undefined {
	const [groupId] = groups;
	if (process.env.CODEMEM_TEST_NAMED_ATTACHMENT !== "1" || groups.length !== 1 || !groupId) return;
	const primary = clean(raw.sync_test_named_source_scope);
	const coordinatorUrl = clean(raw.sync_coordinator_url);
	const scopes = [primary, ...parseStringList(raw.sync_test_named_additional_source_scopes)];
	if (
		!primary ||
		!isTestAttachmentCoordinator(coordinatorUrl) ||
		scopes.some((id) => id === "local-default" || id.length > 256 || id.includes("\0"))
	)
		return;
	return { groupId, coordinatorUrl, sourceScopeIds: new Set(scopes) };
}

function isTestAttachmentCoordinator(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
	} catch {
		return false;
	}
}

export type CoordinatorAdminReadiness = "not_configured" | "partial" | "ready";

/** `ready` means the device has a coordinator URL, at least one group, and the admin secret. */
export function coordinatorAdminReadiness(
	config: CoordinatorSyncConfig,
): CoordinatorAdminReadiness {
	if (!config.syncCoordinatorUrl) return "not_configured";
	if (config.syncCoordinatorGroups.length === 0 || !config.syncCoordinatorAdminSecret) {
		return "partial";
	}
	return "ready";
}

/**
 * Whether this device may change other devices' access: only a ready device that
 * holds the coordinator admin secret does (ADR 0007 Decision 4).
 */
export function isCoordinatorAdminDevice(config: CoordinatorSyncConfig): boolean {
	return coordinatorAdminReadiness(config) === "ready";
}

export function coordinatorEnabled(config: CoordinatorSyncConfig): boolean {
	return Boolean(config.syncCoordinatorUrl && config.syncCoordinatorGroups.length > 0);
}
