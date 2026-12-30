/**
 * Config routes — GET /api/config, POST /api/config.
 *
 * Ports the user-facing config read/write path from Python's
 * codemem/viewer_routes/config.py, scoped to the TS runtime's current needs.
 */

import {
	CodememConfigMutationError,
	type CoordinatorJoinPairedPreview,
	coerceObserverCommand,
	coordinatorConfigured,
	generateWithOpenCodeV2,
	getCodememConfigPath,
	getCodememEnvOverrides,
	getCodememEnvOverrideValues,
	listObserverProviderOptions,
	listOpenCodeV2Models,
	mutateCodememConfigFile,
	type RawEventSweeper,
	RICH_TIER_ANTHROPIC_DEFAULTS,
	RICH_TIER_DEFAULTS,
	readCodememConfigFile,
	readCoordinatorSyncConfig,
	resolveObserverDefaultModel,
	resolveObserverRuntime,
	SIMPLE_TIER_ANTHROPIC_DEFAULTS,
	SIMPLE_TIER_DEFAULTS,
} from "@codemem/core";
import { type Context, Hono } from "hono";
import { createInMemoryRequestRateLimiter } from "../request-rate-limit.js";
import { COORDINATOR_JOIN_CONFIRMATION } from "./coordinator-join-confirmation.js";

type ConfigData = Record<string, unknown>;

const REDACTED_VALUE = "[redacted]";

const RUNTIMES = new Set(["api_http", "api_key", "opencode_v2", "claude_sidecar", "codex_sidecar"]);
const AUTH_SOURCES = new Set(["auto", "env", "file", "command", "none"]);
const HOT_RELOAD_KEYS = new Set(["raw_events_sweeper_interval_s"]);
const NO_RUNTIME_EFFECT_KEYS = new Set(["pack_observation_limit", "pack_session_limit"]);
const EXECUTABLE_ARGV_KEYS = new Set(["claude_command", "codex_command", "observer_auth_command"]);
const BOOLEAN_KEYS = new Set([
	"sync_enabled",
	"sync_retention_enabled",
	"sync_mdns",
	"observer_tier_routing_enabled",
]);
const STRING_KEYS = new Set([
	"observer_base_url",
	"observer_model",
	"observer_simple_model",
	"observer_reasoning_effort",
	"observer_reasoning_summary",
	"observer_rich_model",
	"observer_rich_reasoning_effort",
	"observer_rich_reasoning_summary",
	"observer_auth_file",
	"sync_host",
	"sync_coordinator_url",
	"sync_coordinator_group",
]);
const TEMPERATURE_KEYS = new Set(["observer_simple_temperature", "observer_rich_temperature"]);
const PROTECTED_WRITE_KEYS = new Set<string>([
	"claude_command",
	"codex_command",
	"observer_base_url",
	"observer_auth_file",
	"observer_auth_command",
	"observer_headers",
	"sync_coordinator_url",
	"sync_coordinator_invite_token_key",
	"sync_coordinator_invite_token_key_previous",
] as const);
const SECRET_CONFIG_KEYS = new Set<string>([
	"observer_auth_file",
	"observer_auth_command",
	"observer_headers",
	"sync_coordinator_admin_secret",
	// Which address each admin secret belongs to, with a salted hash of the secret.
	"sync_coordinator_admin_secret_bindings",
	// The coordinator's invitation token keys, from the config file or the environment.
	"sync_coordinator_invite_token_key",
	"sync_coordinator_invite_token_key_previous",
] as const);
const REMOVED_CONFIG_KEYS = new Set<string>(["observer_rich_openai_use_responses"]);
const ALLOWED_KEYS = [
	"claude_command",
	"codex_command",
	"observer_base_url",
	"observer_provider",
	"observer_model",
	"observer_tier_routing_enabled",
	"observer_simple_model",
	"observer_simple_temperature",
	"observer_reasoning_effort",
	"observer_reasoning_summary",
	"observer_rich_model",
	"observer_rich_temperature",
	"observer_rich_reasoning_effort",
	"observer_rich_reasoning_summary",
	"observer_rich_max_output_tokens",
	"observer_runtime",
	"observer_auth_source",
	"observer_auth_file",
	"observer_auth_command",
	"observer_auth_timeout_ms",
	"observer_auth_cache_ttl_s",
	"observer_headers",
	"observer_max_chars",
	"pack_observation_limit",
	"pack_session_limit",
	"sync_enabled",
	"sync_retention_enabled",
	"sync_retention_max_age_days",
	"sync_retention_max_size_mb",
	"sync_host",
	"sync_port",
	"sync_interval_s",
	"sync_mdns",
	"sync_coordinator_url",
	"sync_coordinator_group",
	"sync_coordinator_timeout_s",
	"sync_coordinator_presence_ttl_s",
	"raw_events_sweeper_interval_s",
] as const;

const OBSERVER_KEYS = new Set<string>(
	ALLOWED_KEYS.filter(
		(key) => key.startsWith("observer_") || key === "codex_command" || key === "claude_command",
	),
);

const DEFAULTS: ConfigData = {
	claude_command: ["claude"],
	codex_command: ["codex"],
	observer_runtime: "api_http",
	observer_auth_source: "auto",
	observer_tier_routing_enabled: false,
	observer_auth_command: [],
	observer_auth_timeout_ms: 1500,
	observer_auth_cache_ttl_s: 300,
	observer_headers: {},
	observer_max_chars: 24000,
	pack_observation_limit: 50,
	pack_session_limit: 10,
	sync_enabled: false,
	sync_retention_enabled: false,
	sync_retention_max_age_days: 30,
	sync_retention_max_size_mb: 512,
	sync_host: "0.0.0.0",
	sync_port: 7337,
	sync_interval_s: 120,
	sync_mdns: false,
	sync_coordinator_timeout_s: 3,
	sync_coordinator_presence_ttl_s: 180,
	raw_events_sweeper_interval_s: 30,
};

export interface ConfigRouteOptions {
	getSweeper?: () => RawEventSweeper | null;
	scheduleObserverApply?: () => boolean;
	getObserverApplyStatus?: () => { state: "active" | "applying" | "failed"; message?: string };
	/** Called after a save changes any coordinator setting, so Team setup checks again. */
	onCoordinatorConfigChanged?: () => void;
	/** The paired devices that stop receiving Local only memories if this config gains a coordinator. */
	pairedDeliveryPreview?: (config: ConfigData) => CoordinatorJoinPairedPreview;
}

function loadProviderOptions(): string[] {
	return listObserverProviderOptions();
}

function modelDefaultMetadata() {
	return {
		base: Object.fromEntries(
			loadProviderOptions().map((provider) => [
				provider,
				resolveObserverDefaultModel("api_key", provider),
			]),
		),
		claude: resolveObserverDefaultModel("claude_sidecar", "anthropic"),
		codex: resolveObserverDefaultModel("codex_sidecar", "openai"),
		simple: {
			openai: SIMPLE_TIER_DEFAULTS.observerModel,
			anthropic: SIMPLE_TIER_ANTHROPIC_DEFAULTS.observerModel,
		},
		rich: {
			openai: RICH_TIER_DEFAULTS.observerModel,
			anthropic: RICH_TIER_ANTHROPIC_DEFAULTS.observerModel,
		},
	};
}

function settingsCapabilityMetadata(opts: ConfigRouteOptions) {
	return {
		observer_model_defaults: modelDefaultMetadata(),
		restart_required_keys: ALLOWED_KEYS.filter(
			(key) =>
				!NO_RUNTIME_EFFECT_KEYS.has(key) &&
				!HOT_RELOAD_KEYS.has(key) &&
				!(OBSERVER_KEYS.has(key) && opts.scheduleObserverApply),
		),
	};
}

function withoutRemovedConfigKeys(configData: ConfigData): ConfigData {
	const next = { ...configData };
	for (const key of REMOVED_CONFIG_KEYS) {
		delete next[key];
	}
	return next;
}

function getEffectiveConfig(configData: ConfigData): ConfigData {
	const effective: ConfigData = { ...DEFAULTS, ...configData };
	for (const key of ["claude_command", "codex_command"] as const) {
		effective[key] = coerceObserverCommand(effective[key]) ?? DEFAULTS[key];
	}
	Object.assign(effective, getCodememEnvOverrideValues());
	return effective;
}

function observerRuntimeMetadata(configData: ConfigData) {
	// Runtime and auth source are the only editable auto-selection inputs. Resolve
	// every auth-source draft against the full saved config and server environment,
	// including protected commands/files and credential availability, without auth.
	const automatic = { ...configData };
	delete automatic.observer_runtime;
	return {
		resolved_observer_runtime: resolveObserverRuntime(configData),
		observer_runtime_after_auth_override_removal: Object.fromEntries(
			[...AUTH_SOURCES].map((source) => [
				source,
				resolveObserverRuntime(
					{ ...automatic, observer_auth_source: source },
					{ ignoreAuthSourceOverride: true },
				),
			]),
		),
		observer_automatic_runtime_by_auth_source: Object.fromEntries(
			[...AUTH_SOURCES].map((source) => [
				source,
				resolveObserverRuntime({ ...automatic, observer_auth_source: source }),
			]),
		),
		observer_runtime_by_auth_source: Object.fromEntries(
			[...AUTH_SOURCES].map((source) => [
				source,
				resolveObserverRuntime({ ...configData, observer_auth_source: source }),
			]),
		),
	};
}

function redactConfigValue(key: string, value: unknown): unknown {
	if (value == null || !SECRET_CONFIG_KEYS.has(key)) return value;
	if (Array.isArray(value)) return value.length > 0 ? REDACTED_VALUE : [];
	if (typeof value === "object") {
		return Object.keys(value as Record<string, unknown>).length > 0 ? REDACTED_VALUE : {};
	}
	if (typeof value === "string") return value.trim() ? REDACTED_VALUE : "";
	return REDACTED_VALUE;
}

function sanitizeConfigForResponse(configData: ConfigData): ConfigData {
	const sanitized: ConfigData = {};
	for (const [key, value] of Object.entries(configData)) {
		sanitized[key] = redactConfigValue(key, value);
	}
	return sanitized;
}

function configValuesEqual(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true;
	if (left == null || right == null) return left == null && right == null;
	if (typeof left === "object" || typeof right === "object") {
		return JSON.stringify(left) === JSON.stringify(right);
	}
	return false;
}

function partitionViewerUpdates(
	updates: ConfigData,
	beforeConfig: ConfigData,
): { allowedUpdates: ConfigData; error: string | null } {
	const allowedUpdates: ConfigData = {};
	for (const [key, value] of Object.entries(updates)) {
		if (!PROTECTED_WRITE_KEYS.has(key)) {
			allowedUpdates[key] = value;
			continue;
		}
		if (SECRET_CONFIG_KEYS.has(key) && value === REDACTED_VALUE) {
			continue;
		}
		if (configValuesEqual(value, beforeConfig[key])) {
			continue;
		}
		return {
			allowedUpdates: {},
			error: `${key} cannot be changed from the viewer API; edit the config file or environment instead`,
		};
	}
	return { allowedUpdates, error: null };
}

function parsePositiveInt(value: unknown, allowZero = false): number | null {
	if (typeof value === "boolean") return null;
	let parsed = Number.NaN;
	if (typeof value === "number") parsed = value;
	else if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
		parsed = Number(value.trim());
	}
	if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) return null;
	if (allowZero) return parsed >= 0 ? parsed : null;
	return parsed > 0 ? parsed : null;
}

function parseFiniteNumber(value: unknown, allowZero = true): number | null {
	if (typeof value === "boolean") return null;
	let parsed = Number.NaN;
	if (typeof value === "number") parsed = value;
	else if (typeof value === "string" && value.trim().length > 0) {
		parsed = Number(value.trim());
	}
	if (!Number.isFinite(parsed)) return null;
	if (allowZero) return parsed >= 0 ? parsed : null;
	return parsed > 0 ? parsed : null;
}

function asStringMap(value: unknown): Record<string, string> | null {
	if (value == null || typeof value !== "object" || Array.isArray(value)) return null;
	const parsed: Record<string, string> = {};
	for (const [key, item] of Object.entries(value)) {
		if (typeof item !== "string") return null;
		const stripped = key.trim();
		if (!stripped) return null;
		parsed[stripped] = item;
	}
	return parsed;
}

function asExecutableArgv(value: unknown): string[] | null {
	if (!Array.isArray(value)) return null;
	const argv: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") return null;
		const token = item.trim();
		if (!token) return null;
		argv.push(token);
	}
	return argv;
}

function applyObserverProvider(
	configData: ConfigData,
	value: unknown,
	providers: Set<string>,
): string | null {
	if (typeof value !== "string") return "observer_provider must be string";
	const provider = value.trim().toLowerCase();
	const savedBaseUrl = configData.observer_base_url;
	const hasSavedBaseUrl = typeof savedBaseUrl === "string" && savedBaseUrl.trim().length > 0;
	if (!providers.has(provider) && !hasSavedBaseUrl) {
		return "observer_provider must match a configured provider";
	}
	configData.observer_provider = provider;
	return null;
}

function applyNormalizedEnum(
	configData: ConfigData,
	key: "observer_runtime" | "observer_auth_source",
	value: unknown,
	allowed: Set<string>,
): string | null {
	if (typeof value !== "string") return `${key} must be string`;
	const normalized = value.trim().toLowerCase();
	if (!allowed.has(normalized)) {
		const choices =
			key === "observer_runtime"
				? "api_http, api_key, opencode_v2, claude_sidecar, codex_sidecar"
				: "auto, env, file, command, none";
		return `${key} must be one of: ${choices}`;
	}
	configData[key] = normalized;
	return null;
}

function applyExecutableArgv(configData: ConfigData, key: string, value: unknown): string | null {
	const argv = asExecutableArgv(value);
	if (argv == null) return `${key} must be string array`;
	if (argv.length > 0) configData[key] = argv;
	else delete configData[key];
	return null;
}

function applyHeaders(configData: ConfigData, value: unknown): string | null {
	const headers = asStringMap(value);
	if (headers == null) return "observer_headers must be object of string values";
	if (Object.keys(headers).length > 0) configData.observer_headers = headers;
	else delete configData.observer_headers;
	return null;
}

function applyBoolean(configData: ConfigData, key: string, value: unknown): string | null {
	if (typeof value !== "boolean") return `${key} must be boolean`;
	configData[key] = value;
	return null;
}

function applyString(configData: ConfigData, key: string, value: unknown): string | null {
	if (typeof value !== "string") return `${key} must be string`;
	const trimmed = value.trim();
	if (trimmed) configData[key] = trimmed;
	else delete configData[key];
	return null;
}

function applyTemperature(configData: ConfigData, key: string, value: unknown): string | null {
	const parsed = parseFiniteNumber(value, true);
	if (parsed == null) return `${key} must be non-negative number`;
	configData[key] = parsed;
	return null;
}

function applyPositiveInteger(configData: ConfigData, key: string, value: unknown): string | null {
	const allowZero = key === "observer_auth_cache_ttl_s";
	const parsed = parsePositiveInt(value, allowZero);
	if (parsed == null) return `${key} must be ${allowZero ? "non-negative int" : "int"}`;
	configData[key] = parsed;
	return null;
}

function validateAndApplyUpdate(
	configData: ConfigData,
	key: (typeof ALLOWED_KEYS)[number],
	value: unknown,
	providers: Set<string>,
): string | null {
	if (value == null || value === "") {
		delete configData[key];
		return null;
	}
	if (key === "observer_provider") {
		return applyObserverProvider(configData, value, providers);
	}
	if (key === "observer_runtime") {
		return applyNormalizedEnum(configData, key, value, RUNTIMES);
	}
	if (key === "observer_auth_source") {
		return applyNormalizedEnum(configData, key, value, AUTH_SOURCES);
	}
	if (EXECUTABLE_ARGV_KEYS.has(key)) {
		return applyExecutableArgv(configData, key, value);
	}
	if (key === "observer_headers") {
		return applyHeaders(configData, value);
	}
	if (BOOLEAN_KEYS.has(key)) {
		return applyBoolean(configData, key, value);
	}
	if (STRING_KEYS.has(key)) {
		return applyString(configData, key, value);
	}
	if (TEMPERATURE_KEYS.has(key)) {
		return applyTemperature(configData, key, value);
	}
	return applyPositiveInteger(configData, key, value);
}

function applyRuntimeEffects(changedKeys: string[], opts: ConfigRouteOptions): string[] {
	const applied: string[] = [];
	if (changedKeys.includes("raw_events_sweeper_interval_s")) {
		const configValue = readCodememConfigFile().raw_events_sweeper_interval_s;
		const seconds =
			typeof configValue === "number"
				? configValue
				: Number.parseInt(String(configValue ?? ""), 10);
		if (Number.isFinite(seconds) && seconds > 0) {
			process.env.CODEMEM_RAW_EVENTS_SWEEPER_INTERVAL_MS = String(seconds * 1000);
		} else {
			delete process.env.CODEMEM_RAW_EVENTS_SWEEPER_INTERVAL_MS;
		}
		opts.getSweeper?.()?.notifyConfigChanged();
		applied.push("raw_events_sweeper_interval_s");
	}
	if (changedKeys.some((key) => key.startsWith("sync_coordinator_"))) {
		opts.onCoordinatorConfigChanged?.();
	}
	return applied;
}

/** A save that would set a coordinator while paired devices still receive Local only memories. */
class CoordinatorJoinRefusal extends Error {
	constructor(readonly preview: CoordinatorJoinPairedPreview) {
		super(COORDINATOR_JOIN_CONFIRMATION.error);
	}
}

/**
 * A coordinator setting closes syncing without a coordinator, so a save that adds one while
 * paired devices would stop receiving memories needs the explicit confirm field.
 */
function coordinatorJoinGate(opts: ConfigRouteOptions, confirmed: boolean) {
	return (beforeConfig: ConfigData, nextConfig: ConfigData): void => {
		if (confirmed || !opts.pairedDeliveryPreview) return;
		if (!coordinatorConfigured(readCoordinatorSyncConfig(nextConfig))) return;
		const preview = opts.pairedDeliveryPreview(beforeConfig);
		if (preview.paired_devices.length > 0) throw new CoordinatorJoinRefusal(preview);
	};
}

class ConfigUpdateError extends Error {
	readonly status: 400 | 403;

	constructor(message: string, status: 400 | 403) {
		super(message);
		this.status = status;
	}
}

async function parseConfigUpdates(
	c: Context,
): Promise<{ updates: ConfigData; confirmCoordinatorJoin: boolean }> {
	const payload = await parseConfigPayload(c);
	const config = payload.config;
	const updates =
		config != null && typeof config === "object" && !Array.isArray(config)
			? (config as ConfigData)
			: payload;
	return { updates, confirmCoordinatorJoin: payload.confirm_coordinator_join === true };
}

async function parseConfigPayload(c: Context): Promise<ConfigData> {
	let payload: unknown;
	try {
		payload = (await c.req.json()) as unknown;
	} catch {
		throw new ConfigUpdateError("invalid json", 400);
	}
	if (payload == null || typeof payload !== "object" || Array.isArray(payload)) {
		throw new ConfigUpdateError("payload must be an object", 400);
	}
	const config = (payload as ConfigData).config;
	if (
		"config" in payload &&
		config != null &&
		(typeof config !== "object" || Array.isArray(config))
	) {
		throw new ConfigUpdateError("config must be an object", 400);
	}
	return payload as ConfigData;
}

function saveViewerConfig(
	updates: ConfigData,
	configPath: string,
	providers: Set<string>,
	joinGate: (beforeConfig: ConfigData, nextConfig: ConfigData) => void,
): {
	beforeConfig: ConfigData;
	nextConfig: ConfigData;
	touchedKeys: (typeof ALLOWED_KEYS)[number][];
	savedPath: string;
} {
	let beforeConfig: ConfigData = {};
	let nextConfig: ConfigData = {};
	let touchedKeys: (typeof ALLOWED_KEYS)[number][] = [];
	const result = mutateCodememConfigFile((currentConfig) => {
		beforeConfig = withoutRemovedConfigKeys(currentConfig);
		const partitioned = partitionViewerUpdates(updates, beforeConfig);
		if (partitioned.error) throw new ConfigUpdateError(partitioned.error, 403);
		nextConfig = { ...beforeConfig };
		touchedKeys = ALLOWED_KEYS.filter((key) => key in partitioned.allowedUpdates);
		for (const key of touchedKeys) {
			const error = validateAndApplyUpdate(
				nextConfig,
				key,
				partitioned.allowedUpdates[key],
				providers,
			);
			if (error) throw new ConfigUpdateError(error, 400);
		}
		joinGate(beforeConfig, nextConfig);
		return nextConfig;
	}, configPath);
	return { beforeConfig, nextConfig, touchedKeys, savedPath: result.path };
}

function viewerConfigSavePayload(
	saved: ReturnType<typeof saveViewerConfig>,
	opts: ConfigRouteOptions,
) {
	const { beforeConfig, nextConfig, touchedKeys, savedPath } = saved;
	const beforeEffective = getEffectiveConfig(beforeConfig);
	const afterEffective = getEffectiveConfig(nextConfig);
	const savedChangedKeys = ALLOWED_KEYS.filter((key) => beforeConfig[key] !== nextConfig[key]);
	const effectiveChangedKeys = ALLOWED_KEYS.filter(
		(key) => !configValuesEqual(beforeEffective[key], afterEffective[key]),
	);
	const envOverrides = getCodememEnvOverrides();
	const ignoredByEnvKeys = savedChangedKeys.filter(
		(key) => !effectiveChangedKeys.includes(key) && key in envOverrides,
	);
	const runtimeChangedKeys = [
		...new Set([...touchedKeys, ...savedChangedKeys, ...effectiveChangedKeys]),
	];
	// A removed explicit value may resolve differently even when static defaults
	// make the effective value look unchanged (for example, automatic runtime selection).
	const observerChangedKeys = [
		...new Set([
			...effectiveChangedKeys,
			...savedChangedKeys.filter((key) => !(key in envOverrides)),
		]),
	].filter((key) => OBSERVER_KEYS.has(key));
	const observerApplying =
		observerChangedKeys.length > 0 && opts.scheduleObserverApply?.() === true;
	const applyingKeys = observerApplying ? observerChangedKeys : [];
	return {
		path: savedPath,
		config: sanitizeConfigForResponse(nextConfig),
		effective: sanitizeConfigForResponse(afterEffective),
		...observerRuntimeMetadata(nextConfig),
		...(opts.getObserverApplyStatus ? { observer_apply: opts.getObserverApplyStatus() } : {}),
		protected_keys: [...PROTECTED_WRITE_KEYS].sort(),
		effects: {
			saved_keys: savedChangedKeys,
			effective_keys: effectiveChangedKeys,
			hot_reloaded_keys: applyRuntimeEffects(runtimeChangedKeys, opts),
			applying_keys: applyingKeys,
			restart_required_keys: [...new Set([...effectiveChangedKeys, ...observerChangedKeys])].filter(
				(key) =>
					!NO_RUNTIME_EFFECT_KEYS.has(key) &&
					!HOT_RELOAD_KEYS.has(key) &&
					!applyingKeys.includes(key) &&
					!(key in envOverrides),
			),
			ignored_by_env_keys: ignoredByEnvKeys,
			warnings: ignoredByEnvKeys.map(
				(key) =>
					`${key} is currently controlled by ${envOverrides[key]}; saved config will not take effect until that override is removed.`,
			),
		},
	};
}

async function handleConfigPost(c: Context, opts: ConfigRouteOptions) {
	try {
		const { updates, confirmCoordinatorJoin } = await parseConfigUpdates(c);
		const saved = saveViewerConfig(
			updates,
			getCodememConfigPath(),
			new Set(loadProviderOptions()),
			coordinatorJoinGate(opts, confirmCoordinatorJoin),
		);
		return c.json(viewerConfigSavePayload(saved, opts));
	} catch (error) {
		if (error instanceof CoordinatorJoinRefusal)
			return c.json({ ...COORDINATOR_JOIN_CONFIRMATION, ...error.preview }, 409);
		if (error instanceof ConfigUpdateError) return c.json({ error: error.message }, error.status);
		if (error instanceof CodememConfigMutationError) return c.json({ error: error.message }, 409);
		const message = error instanceof Error ? error.message : "failed to write config";
		return c.json({ error: message }, 500);
	}
}

export function configRoutes(opts: ConfigRouteOptions = {}) {
	const app = new Hono();
	const modelChecks = createInMemoryRequestRateLimiter();
	app.get("/api/observer-model-catalog", async (c) => {
		return c.json({ models: await listOpenCodeV2Models(), availability: "catalog_only" });
	});
	app.post("/api/observer-model-check", async (c) => {
		let input: unknown;
		try {
			input = await c.req.json();
		} catch {
			return c.json({ error: "Choose a provider and model to check." }, 400);
		}
		if (!input || typeof input !== "object") {
			return c.json({ error: "Choose a provider and model to check." }, 400);
		}
		const { provider, model } = input as { provider?: unknown; model?: unknown };
		if (
			(provider !== "openai" && provider !== "anthropic") ||
			typeof model !== "string" ||
			!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(model)
		) {
			return c.json({ error: "Choose an OpenAI or Anthropic model to check." }, 400);
		}
		const check = modelChecks.check("observer-model-check", 2);
		if (!check.allowed) {
			c.header("Retry-After", String(check.retryAfterS));
			return c.json({ error: "Model checks are limited. Try again shortly." }, 429);
		}
		const result = await generateWithOpenCodeV2({ provider, model, prompt: "Reply exactly OK." });
		return c.json({
			provider,
			model,
			available: result.error === null && result.text?.trim() === "OK",
			status: result.error ?? (result.text?.trim() === "OK" ? "verified" : "unexpected_response"),
		});
	});

	app.get("/api/config", (c) => {
		// Resolve via the core resolver so GET reflects the same file POST
		// writes — including workspace-scoped overrides honored through
		// CODEMEM_RUNTIME_ROOT / CODEMEM_WORKSPACE_ID, which the legacy local
		// getConfigPath() ignored.
		const configPath = getCodememConfigPath();
		const configData = withoutRemovedConfigKeys(readCodememConfigFile());
		const effective = getEffectiveConfig(configData);
		return c.json({
			path: configPath,
			config: sanitizeConfigForResponse(configData),
			defaults: DEFAULTS,
			effective: sanitizeConfigForResponse(effective),
			...observerRuntimeMetadata(configData),
			...(opts.getObserverApplyStatus ? { observer_apply: opts.getObserverApplyStatus() } : {}),
			env_overrides: getCodememEnvOverrides(),
			protected_keys: [...PROTECTED_WRITE_KEYS].sort(),
			providers: loadProviderOptions(),
			...settingsCapabilityMetadata(opts),
		});
	});

	app.post("/api/config", (c) => handleConfigPost(c, opts));
	app.post("/api/config/apply-observer", (c) => {
		if (opts.scheduleObserverApply?.() !== true) {
			return c.json({ error: "Observer settings could not be applied. Restart the viewer." }, 409);
		}
		return c.json({ observer_apply: opts.getObserverApplyStatus?.() ?? { state: "applying" } });
	});

	return app;
}
