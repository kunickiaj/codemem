import { Service } from "@opencode/client/service";
import { postWhileReadable } from "./held-sources.js";

const MAX_RESPONSE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;
const MODEL_READINESS_DELAYS_MS = [250, 500, 1000, 2000, 4000] as const;
/** How long a service's model catalog answers variant lookups before it is fetched again. */
const VARIANT_CACHE_TTL_MS = 10 * 60_000;
/** How long a variant a fresh catalog did not list falls back without fetching again. */
const VARIANT_MISS_TTL_MS = 60_000;

class ResponseTooLargeError extends Error {}

async function readLimitedJson(response: Response, controller: AbortController): Promise<unknown> {
	if (!response.body) throw new Error("Empty OpenCode response");
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	while (true) {
		const part = await reader.read();
		if (part.done) break;
		size += part.value.byteLength;
		if (size > MAX_RESPONSE_BYTES) {
			controller.abort();
			throw new ResponseTooLargeError();
		}
		chunks.push(part.value);
	}
	return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
}

export interface OpenCodeV2ModelOption {
	provider: "openai" | "anthropic";
	model: string;
}

function localServiceUrl(endpointUrl: string): URL | null {
	let url: URL;
	try {
		url = new URL(endpointUrl);
	} catch {
		return null;
	}
	if (url.protocol !== "http:") return null;
	// Discovery can advertise a listener's wildcard bind address, not a client destination.
	if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
	if (url.hostname === "[::]") url.hostname = "[::1]";
	if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return null;
	return url;
}

interface CatalogModel {
	providerID: string;
	id: string;
	enabled?: boolean;
	variants?: unknown;
}

type ServiceEndpoint = NonNullable<Awaited<ReturnType<typeof Service.discover>>>;

interface ServiceTarget {
	endpoint: ServiceEndpoint;
	url: URL;
}

/** The discovered local service, or null when none is running at a local address. */
async function discoverService(): Promise<ServiceTarget | null> {
	let endpoint: Awaited<ReturnType<typeof Service.discover>>;
	try {
		endpoint = await Service.discover();
	} catch {
		return null;
	}
	if (!endpoint) return null;
	const url = localServiceUrl(endpoint.url);
	return url ? { endpoint, url } : null;
}

/** The service's model catalog, or null when the catalog is unavailable. */
async function fetchModelCatalog(target: ServiceTarget): Promise<CatalogModel[] | null> {
	try {
		const controller = new AbortController();
		const response = await fetch(new URL("/api/model", target.url), {
			headers: Service.headers(target.endpoint),
			signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
		});
		if (!response.ok) return null;
		const envelope = await readLimitedJson(response, controller);
		const data =
			envelope && typeof envelope === "object" && "data" in envelope
				? (envelope as { data: unknown }).data
				: envelope;
		if (!Array.isArray(data)) return null;
		return data.filter(
			(item): item is CatalogModel =>
				item != null &&
				typeof item === "object" &&
				typeof item.providerID === "string" &&
				typeof item.id === "string",
		);
	} catch {
		return null;
	}
}

export async function listOpenCodeV2Models(): Promise<OpenCodeV2ModelOption[]> {
	const target = await discoverService();
	const catalog = (target && (await fetchModelCatalog(target))) ?? [];
	return catalog
		.filter(
			(item) =>
				(item.providerID === "openai" || item.providerID === "anthropic") && item.enabled !== false,
		)
		.map((item) => ({ provider: item.providerID as "openai" | "anthropic", model: item.id }));
}

function variantIds(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.map((variant) =>
			variant && typeof variant === "object" ? (variant as { id?: unknown }).id : undefined,
		)
		.filter((id): id is string => typeof id === "string" && id.length > 0);
}

interface VariantCatalog {
	fetchedAt: number;
	byModel: Map<string, string[]>;
}

/** Catalogs by service address, so a different service never answers from another's list. */
const variantCatalogs = new Map<string, VariantCatalog>();
/** Catalog fetches in flight by service address, shared by concurrent callers. */
const pendingCatalogs = new Map<string, Promise<VariantCatalog | null>>();

function loadVariantCatalog(target: ServiceTarget): Promise<VariantCatalog | null> {
	const key = target.url.origin;
	const pending = pendingCatalogs.get(key);
	if (pending) return pending;
	const load = fetchModelCatalog(target)
		.then((models) => {
			// While the service loads its providers it can answer with an empty list. That
			// says nothing about any model, so it is neither used nor cached.
			if (!models || models.length === 0) return null;
			const catalog = {
				fetchedAt: Date.now(),
				byModel: new Map(
					models.map((item) => [`${item.providerID}/${item.id}`, variantIds(item.variants)]),
				),
			};
			variantCatalogs.set(key, catalog);
			return catalog;
		})
		.finally(() => pendingCatalogs.delete(key));
	pendingCatalogs.set(key, load);
	return load;
}

/** Variants a service rejected, by service, model and variant, with when to try them again. */
const rejectedVariants = new Map<string, number>();
const rejectedVariantKey = (
	target: ServiceTarget,
	provider: string,
	model: string,
	variant: string,
) => `${target.url.origin} ${provider}/${model} ${variant.toLowerCase()}`;

type VariantSelection =
	| { variant: string; reason: null }
	| { variant: null; reason: Exclude<V2EffortReport["fallbackReason"], null> };

/** Variants a fresh catalog did not list for a model that it did list, with when to look again. */
const unlistedVariants = new Map<string, number>();

function cachedCatalog(target: ServiceTarget): VariantCatalog | null {
	const catalog = variantCatalogs.get(target.url.origin);
	if (!catalog || Date.now() - catalog.fetchedAt > VARIANT_CACHE_TTL_MS) return null;
	return catalog;
}

/**
 * The variant this service lists for the requested effort. A cached catalog that
 * misses, or a fetched one that does not describe the model, can be stale or caught
 * while the service loads its providers, so the catalog is fetched once more before
 * the effort is dropped. Only a fresh catalog that lists the model without the
 * variant is remembered as a miss.
 */
async function selectVariant(
	target: ServiceTarget,
	provider: string,
	model: string,
	requested: string,
): Promise<VariantSelection> {
	const key = `${provider}/${model}`;
	const missKey = rejectedVariantKey(target, provider, model, requested);
	const find = (catalog: VariantCatalog | null) =>
		catalog?.byModel.get(key)?.find((variant) => variant.toLowerCase() === requested) ?? null;
	const cached = cachedCatalog(target);
	let catalog = cached ?? (await loadVariantCatalog(target));
	// Whether this call's lookup used a catalog fetched just now.
	let fresh = !cached && catalog !== null;
	let variant = find(catalog);
	const knownMiss = Date.now() < (unlistedVariants.get(missKey) ?? 0);
	if (!variant && !knownMiss && (cached || !catalog?.byModel.has(key))) {
		const refreshed = await loadVariantCatalog(target);
		// A failed refresh confirms nothing; the cached list stays for other lookups.
		if (!refreshed) return { variant: null, reason: "variants_unavailable" };
		catalog = refreshed;
		fresh = true;
		variant = find(catalog);
	}
	if (!variant) return missingVariant(catalog, key, missKey, { confirmed: fresh || knownMiss });
	unlistedVariants.delete(missKey);
	// A catalog can keep listing a variant the service rejects; skip it for a while.
	const retryAt = rejectedVariants.get(rejectedVariantKey(target, provider, model, variant)) ?? 0;
	return Date.now() < retryAt
		? { variant: null, reason: "variant_rejected" }
		: { variant, reason: null };
}

/**
 * Why no variant is sent: a fresh catalog, now or within the last minute, lists the
 * model without it, or no usable catalog describes the model.
 */
function missingVariant(
	catalog: VariantCatalog | null,
	key: string,
	missKey: string,
	{ confirmed }: { confirmed: boolean },
): VariantSelection {
	if (!confirmed || !catalog?.byModel.has(key)) {
		return { variant: null, reason: "variants_unavailable" };
	}
	// Keep an earlier miss's deadline, so a miss is looked up again after a minute.
	if (!(Date.now() < (unlistedVariants.get(missKey) ?? 0))) {
		unlistedVariants.set(missKey, Date.now() + VARIANT_MISS_TTL_MS);
	}
	return { variant: null, reason: "variant_not_listed" };
}

/** Forget every cached model catalog, so the next lookup fetches again. */
export function clearOpenCodeV2ModelVariantCache(): void {
	variantCatalogs.clear();
	pendingCatalogs.clear();
	rejectedVariants.clear();
	unlistedVariants.clear();
}

/**
 * What the service said about a provider's refusal, limited to fields with a known,
 * bounded shape. The provider's message text and headers are never kept.
 */
export interface V2ProviderError {
	/** The service's reason code, such as `rate_limit`. */
	reason: string;
	/** The HTTP status the provider returned to the service, when reported. */
	status: number | null;
	/** The service's provider ID, such as `anthropic`, when reported. */
	providerId: string | null;
}

export type V2GenerationResult =
	| { text: string; error: null }
	| {
			text: null;
			error:
				| "service_unavailable"
				| "model_unavailable"
				| "auth_failed"
				| "response_too_large"
				| "request_failed";
			/** Set when the service reported why the provider refused the request. */
			providerError?: V2ProviderError;
	  };

const PROVIDER_REASON = /^[a-z][a-z0-9_]{0,63}$/;
const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * The provider refusal in a service error body, or null for any other shape. Only a
 * `ProviderRequestError` with a well-formed reason code counts.
 */
export function providerErrorFromBody(body: unknown): V2ProviderError | null {
	if (!body || typeof body !== "object" || Array.isArray(body)) return null;
	const { _tag, reason, status, providerID } = body as Record<string, unknown>;
	if (_tag !== "ProviderRequestError") return null;
	if (typeof reason !== "string" || !PROVIDER_REASON.test(reason)) return null;
	return {
		reason,
		status:
			typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
				? status
				: null,
		providerId: typeof providerID === "string" && PROVIDER_ID.test(providerID) ? providerID : null,
	};
}

/** A failed request, with the provider's refusal when the service described one. */
async function failedRequest(
	response: Response,
	controller: AbortController,
	selection: { provider: string; model: string },
): Promise<V2GenerationResult> {
	let body: unknown = null;
	try {
		body = await readLimitedJson(response, controller);
	} catch {
		// An unreadable body leaves the failure without detail.
	}
	if (response.status === 404 && matchesMissingModel(body, selection))
		return { text: null, error: "model_unavailable" };
	const providerError = providerErrorFromBody(body);
	return providerError
		? { text: null, error: "request_failed", providerError }
		: { text: null, error: "request_failed" };
}

function matchesMissingModel(
	body: unknown,
	{ provider, model }: { provider: string; model: string },
) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return false;
	const { _tag, providerID, modelID } = body as Record<string, unknown>;
	return _tag === "ModelNotFoundError" && providerID === provider && modelID === model;
}

async function readBoundedResponse(
	response: Response,
	controller: AbortController,
): Promise<V2GenerationResult> {
	if (!response.body) return { text: null, error: "request_failed" };
	let result: unknown;
	try {
		result = await readLimitedJson(response, controller);
	} catch (error) {
		if (error instanceof ResponseTooLargeError) return { text: null, error: "response_too_large" };
		throw error;
	}
	if (!result || typeof result !== "object") return { text: null, error: "request_failed" };
	const envelope = result as { data?: unknown; text?: unknown };
	const output = envelope.data ?? envelope;
	const text =
		output && typeof output === "object" ? (output as { text?: unknown }).text : undefined;
	return typeof text === "string" ? { text, error: null } : { text: null, error: "request_failed" };
}

/**
 * Why the service refused a request before generating anything: the model, or the
 * variant, is unavailable. The service answers 400 with an InvalidRequestError that
 * names `model.variant` for a variant it cannot resolve.
 */
async function preGenerationRejection(
	response: Response,
	controller: AbortController,
	input: { provider: string; model: string; variant: string | null },
): Promise<"model_unavailable" | "variant_unavailable" | null> {
	let body: unknown;
	try {
		body = await readLimitedJson(response, controller);
	} catch {
		return null;
	}
	if (!body || typeof body !== "object") return null;
	const { _tag, message, field } = body as { _tag?: unknown; message?: unknown; field?: unknown };
	if (_tag !== "InvalidRequestError") return null;
	if (message === `Model unavailable: ${input.provider}/${input.model}`) return "model_unavailable";
	const variantMessage =
		typeof message === "string" &&
		message.startsWith(`Variant unavailable for ${input.provider}/${input.model}:`);
	return input.variant && (field === "model.variant" || variantMessage)
		? "variant_unavailable"
		: null;
}

type AttemptResult = V2GenerationResult | { text: null; error: "variant_unavailable" };

async function requestGeneration(
	target: ServiceTarget,
	input: { provider: string; model: string; prompt: string; variant: string | null },
	controller: AbortController,
): Promise<AttemptResult> {
	const response = await postWhileReadable(new URL("/api/experimental/generate", target.url), {
		headers: { ...Service.headers(target.endpoint), "content-type": "application/json" },
		body: JSON.stringify({
			model: {
				providerID: input.provider,
				id: input.model,
				...(input.variant ? { variant: input.variant } : {}),
			},
			prompt: input.prompt,
		}),
		signal: controller.signal,
	});
	if (response.status === 401 || response.status === 403) {
		return { text: null, error: "auth_failed" };
	}
	if (response.status === 400) {
		const rejection = await preGenerationRejection(response, controller, input);
		return { text: null, error: rejection ?? "request_failed" };
	}
	if (!response.ok) return failedRequest(response, controller, input);
	return readBoundedResponse(response, controller);
}

/** Retry only the exact pre-generation model rejection while the service's catalog warms up. */
async function generateUntilModelReady(
	target: ServiceTarget,
	input: { provider: string; model: string; prompt: string; variant: string | null },
	controller: AbortController,
): Promise<AttemptResult> {
	for (const delay of [...MODEL_READINESS_DELAYS_MS, 0]) {
		const result = await requestGeneration(target, input, controller);
		if (result.error !== "model_unavailable" || !delay) return result;
		await new Promise<void>((resolve) => setTimeout(resolve, delay));
	}
	return { text: null, error: "request_failed" };
}

export interface V2GenerationInput {
	provider: string;
	model: string;
	prompt: string;
	/** The configured effort; sent as a model variant only when the service lists it. */
	reasoningEffort?: string | null;
}

/**
 * What a request did with the requested effort; null when no effort was requested or
 * no request reached the service. An effort counts as applied only when the
 * generation succeeded.
 */
export interface V2EffortReport {
	/** The variant sent on the first attempt, or null when none was. */
	attempted: string | null;
	/** The variant the successful generation used; null at the service default or on failure. */
	applied: string | null;
	/** Whether the request ended with a successful generation. */
	succeeded: boolean;
	/** Why the requested effort was not sent or was dropped, or null. */
	fallbackReason: "variant_not_listed" | "variants_unavailable" | "variant_rejected" | null;
}

export type V2GenerationOutcome = V2GenerationResult & { effort: V2EffortReport | null };

function effortReport(
	attempted: string | null,
	result: V2GenerationResult,
	fallbackReason: V2EffortReport["fallbackReason"],
): V2EffortReport {
	const succeeded = result.error === null;
	return {
		attempted,
		applied: succeeded && fallbackReason === null ? attempted : null,
		succeeded,
		fallbackReason,
	};
}

/**
 * Use the service-owned provider connection; never read or export its credential.
 * The service replies with the text only, without token usage. A variant the service
 * rejects before generating is retried once without it, the cached catalog for that
 * service is dropped, and the variant is skipped for that model for a while; no
 * other failure is retried.
 */
export async function generateWithOpenCodeV2(
	input: V2GenerationInput,
): Promise<V2GenerationOutcome> {
	const target = await discoverService();
	if (!target) return { text: null, error: "service_unavailable", effort: null };
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
	const requested = input.reasoningEffort?.trim().toLowerCase() || null;
	let selection: VariantSelection | null = null;
	try {
		if (requested) selection = await selectVariant(target, input.provider, input.model, requested);
		const variant = selection?.variant ?? null;
		const first = await generateUntilModelReady(target, { ...input, variant }, controller);
		if (first.error === "variant_unavailable" && variant) {
			variantCatalogs.delete(target.url.origin);
			rejectedVariants.set(
				rejectedVariantKey(target, input.provider, input.model, variant),
				Date.now() + VARIANT_CACHE_TTL_MS,
			);
			const retry = await generateUntilModelReady(target, { ...input, variant: null }, controller);
			const result: V2GenerationResult =
				retry.error === "variant_unavailable" ? { text: null, error: "request_failed" } : retry;
			return { ...result, effort: effortReport(variant, result, "variant_rejected") };
		}
		const result: V2GenerationResult =
			first.error === "variant_unavailable" ? { text: null, error: "request_failed" } : first;
		const effort = selection ? effortReport(variant, result, selection.reason) : null;
		return { ...result, effort };
	} catch {
		const failed = { text: null, error: "request_failed" } as const;
		const effort = selection ? effortReport(selection.variant, failed, selection.reason) : null;
		return { ...failed, effort };
	} finally {
		clearTimeout(timeout);
	}
}
