import { noteLoadedAdminSecret } from "./coordinator-admin-secret-binding.js";
import { type CoordinatorUrlRefusal, coordinatorUrlRefusal } from "./coordinator-url-policy.js";
import { getCodememEnvOverrides, readCodememConfigFile } from "./observer-config.js";

type ConfigRecord = Record<string, unknown>;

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
	syncProjectsInclude: string[];
	syncProjectsExclude: string[];
	syncOpsLimit: number;
	/** Whether group peers are synced over the single exchange, once this build offers it. */
	syncExchange: boolean;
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

/** The groups that these config values name. The list wins over the single group. */
function coordinatorGroupsIn(raw: ConfigRecord): string[] {
	const groups = parseStringList(raw.sync_coordinator_groups);
	const single = clean(raw.sync_coordinator_group);
	return groups.length === 0 && single ? [single] : groups;
}

export function readCoordinatorSyncConfig(config?: ConfigRecord): CoordinatorSyncConfig {
	const raw = readRawSyncConfig(config);
	const syncCoordinatorGroup = clean(raw.sync_coordinator_group);
	const syncCoordinatorGroups = coordinatorGroupsIn(raw);
	const configuredCoordinatorUrl = clean(raw.sync_coordinator_url);
	const syncCoordinatorUrlRefusal = configuredCoordinatorUrl
		? coordinatorUrlRefusal(configuredCoordinatorUrl)
		: null;
	const syncCoordinatorAdminSecret = clean(raw.sync_coordinator_admin_secret);
	noteLoadedAdminSecret(syncCoordinatorAdminSecret);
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
		syncProjectsInclude: parseStringList(raw.sync_projects_include),
		syncProjectsExclude: parseStringList(raw.sync_projects_exclude),
		syncOpsLimit: Math.max(1, Math.min(1000, parseIntOr(raw.sync_ops_limit, 500))),
		syncExchange: parseBoolOr(raw.sync_exchange, true),
		syncCoordinatorUrl: syncCoordinatorUrlRefusal ? "" : configuredCoordinatorUrl,
		syncCoordinatorUrlRefusal,
		syncCoordinatorGroup,
		syncCoordinatorGroups,
		syncCoordinatorTimeoutS: parseIntOr(raw.sync_coordinator_timeout_s, 3),
		syncCoordinatorPresenceTtlS: parseIntOr(raw.sync_coordinator_presence_ttl_s, 180),
		syncCoordinatorAdminSecret,
	};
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
