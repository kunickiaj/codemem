/**
 * An admin secret belongs to one coordinator address. Codemem records that address for each
 * saved or environment secret, and sends the secret nowhere else. A secret typed on the command
 * line isn't recorded or checked.
 */
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import {
	getCodememConfigPath,
	mutateCodememConfigFile,
	readCodememConfigFileForMutation,
} from "./observer-config.js";
import { buildBaseUrl, normalizedCoordinatorId } from "./sync-url.js";

/** The config key with one `{ salt, hash, url }` entry for each recorded secret. */
export const ADMIN_SECRET_BINDINGS_KEY = "sync_coordinator_admin_secret_bindings";
/** The config key that holds the saved address while only an invitation has named it. */
export const INVITED_COORDINATOR_URL_KEY = "sync_coordinator_url_from_invitation";

const SECRET_VARIABLE = "CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET";
const URL_VARIABLE = "CODEMEM_SYNC_COORDINATOR_URL";

export type AdminSecretRefusal =
	| "other_address"
	| "invited_address"
	| "unconfirmed_address"
	| "no_address"
	| "record_unreadable";

const REFUSAL_MESSAGES: Record<AdminSecretRefusal, string> = {
	other_address: `The coordinator admin secret belongs to another coordinator address, so codemem didn't send it. If the coordinator moved, remove ${ADMIN_SECRET_BINDINGS_KEY} from the codemem config.`,
	invited_address:
		"The coordinator address came from an invitation, so codemem didn't send the admin secret to it. If the secret belongs to that coordinator, run codemem sync connect with that address.",
	unconfirmed_address:
		"Codemem didn't send the coordinator admin secret, because it isn't set up for this address. A saved secret is used with the saved sync_coordinator_url. A secret from CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET is used with CODEMEM_SYNC_COORDINATOR_URL when that is set, and otherwise with the saved address. If the secret belongs to this address, make that setting name it.",
	no_address:
		"No usable coordinator address is saved for the admin secret, so codemem didn't send it. Set sync_coordinator_url in the codemem config to your coordinator's address, without a query or fragment.",
	record_unreadable: `Codemem couldn't read which address the admin secret belongs to, so it didn't send it. Fix the codemem config, or remove ${ADMIN_SECRET_BINDINGS_KEY} from it.`,
};

export class AdminSecretAddressError extends Error {
	// Declared, because the semantic worker loads this source with Node's type stripping.
	readonly reason: AdminSecretRefusal;

	constructor(reason: AdminSecretRefusal) {
		super(REFUSAL_MESSAGES[reason]);
		this.name = "AdminSecretAddressError";
		this.reason = reason;
	}
}

type Config = Record<string, unknown>;
type Binding = { salt: string; hash: string; url: string };

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

const hashes = new Map<string, string>();
const typed = new Set<string>();
const loaded = new Set<string>();
const loadedKey = (secret: string) => `${configInUse ?? getCodememConfigPath()}\0${secret}`;

let configInUse: string | undefined;

/** The config file that this command was given, which the address and the records come from. */
export function useAdminSecretConfig(path: string | undefined): void {
	configInUse = path;
}

/** Marks a secret that the user typed for this command, which may go where the user points it. */
export function allowTypedAdminSecret(secret: string): void {
	typed.add(secret.trim());
}

/**
 * Remembers a secret that a sender has just read, when the config holds it. It stays checked for
 * this process, also after another process removes it from the config. The environment can't
 * lose a secret while the process runs.
 */
export function noteLoadedAdminSecret(secret: string | null): void {
	const value = secret?.trim();
	if (!value || loaded.has(loadedKey(value))) return;
	try {
		if (String(readConfig().sync_coordinator_admin_secret ?? "").trim() === value)
			loaded.add(loadedKey(value));
	} catch {
		// An unreadable config is refused when a request is made.
	}
}

/** Remembers the secret of a config that the caller has read, which may have changed since. */
export function noteConfigAdminSecret(config: Config): void {
	const value = String(config.sync_coordinator_admin_secret ?? "").trim();
	if (value) loaded.add(loadedKey(value));
}

/** scrypt, because a secret from the environment may be weak and wasn't on disk before. */
function hashSecret(secret: string, salt: string): string {
	const key = `${salt}\0${secret}`;
	let hash = hashes.get(key);
	if (!hash) {
		hash = scryptSync(secret, Buffer.from(salt, "hex"), 32).toString("hex");
		hashes.set(key, hash);
	}
	return hash;
}

const isHex = (value: unknown, length: number): boolean =>
	typeof value === "string" && value.length === length && /^[0-9a-f]+$/.test(value);

/** A damaged entry must not pass as another secret's, or that secret would be recorded again. */
const isBinding = (value: unknown): value is Binding => {
	const entry = value as Partial<Binding> | null;
	return (
		isHex(entry?.salt, 32) &&
		isHex(entry?.hash, 64) &&
		typeof entry?.url === "string" &&
		// Not compared with its own normal form, which changes again for a path such as `/a/.`.
		normalizedCoordinatorId(entry.url) !== null
	);
};

/** The recorded entries, or null when the record can't be understood. */
function bindingsIn(config: Config): Binding[] | null {
	const value = config[ADMIN_SECRET_BINDINGS_KEY];
	if (value === undefined) return [];
	return Array.isArray(value) && value.every(isBinding) ? value : null;
}

/** Every entry for `secret`. There is more than one only when two settings held it at once. */
function bindingsFor(bindings: Binding[], secret: string): Binding[] {
	return bindings.filter((entry) => {
		const expected = Buffer.from(entry.hash, "hex");
		const actual = Buffer.from(hashSecret(secret, entry.salt), "hex");
		return expected.length === actual.length && timingSafeEqual(expected, actual);
	});
}

function newBinding(secret: string, url: string): Binding {
	const salt = randomBytes(16).toString("hex");
	return { salt, hash: hashSecret(secret, salt), url };
}

/** The secrets that this process could send without anyone typing them. */
function heldSecrets(config: Config): string[] {
	// As the senders read them, which turn a number in the config into a string.
	const held = [process.env[SECRET_VARIABLE], config.sync_coordinator_admin_secret].map((value) =>
		String(value ?? "").trim(),
	);
	return [...new Set(held.filter(Boolean))];
}

/** The address, unless it has a query, which no admin request can be sent to. */
function usableAddress(value: unknown): string | null {
	const address = normalizedCoordinatorId(text(value));
	return address && !address.includes("?") ? address : null;
}

/**
 * The addresses that the current settings pair with `secret`, which a first record may name. A
 * secret in the environment goes with the address there, or with the saved one. A saved secret
 * goes only with the saved one. The same value in both places has both pairings. A saved address
 * that only an invitation named doesn't count. A secret that is in neither place has none.
 */
function addressesFor(
	config: Config,
	secret: string,
): { paired: string[]; invited: string | null } {
	const saved = usableAddress(config.sync_coordinator_url);
	const mark = config[INVITED_COORDINATOR_URL_KEY];
	const marked = mark !== undefined && (typeof mark !== "string" || mark === saved);
	const usedSaved = marked ? null : saved;
	const paired: (string | null)[] = [];
	let fromSaved = false;
	if (secret === String(process.env[SECRET_VARIABLE] ?? "").trim()) {
		const fromVariable = usableAddress(process.env[URL_VARIABLE]);
		paired.push(fromVariable ?? usedSaved);
		fromSaved = !fromVariable;
	}
	if (secret === String(config.sync_coordinator_admin_secret ?? "").trim()) {
		paired.push(usedSaved);
		fromSaved = true;
	}
	return {
		paired: [...new Set(paired.filter((url) => url !== null))],
		invited: fromSaved && marked ? saved : null,
	};
}

/** Whether a request to `requestUrl` is an admin request to the coordinator at `address`. */
function goesTo(requestUrl: string, address: string): boolean {
	const base = new URL(buildBaseUrl(address));
	// An admin route added after a query or a fragment wouldn't be part of the path.
	if (base.search || base.hash) return false;
	const request = new URL(requestUrl);
	const routes = `${base.pathname.replace(/\/$/, "")}/v1/admin/`;
	return (
		request.origin === base.origin &&
		request.pathname.startsWith(routes) &&
		// A coordinator mounted below another one's routes is a different coordinator.
		!request.pathname.slice(routes.length).includes("v1/admin/")
	);
}

function readConfig(): Config {
	const outcome = readCodememConfigFileForMutation(configInUse ?? getCodememConfigPath());
	if (outcome.status === "missing") return {};
	if (outcome.status !== "valid") throw new AdminSecretAddressError("record_unreadable");
	return outcome.data;
}

/**
 * Saves the first records for a secret, from the settings as they are under the config lock. When
 * the config can't be written, the next request checks again.
 */
function record(secret: string): void {
	try {
		mutateCodememConfigFile((current) => {
			const bindings = bindingsIn(current);
			if (!bindings || bindingsFor(bindings, secret).length > 0) return undefined;
			const added = addressesFor(current, secret).paired.map((url) => newBinding(secret, url));
			if (added.length === 0) return undefined;
			return { ...current, [ADMIN_SECRET_BINDINGS_KEY]: [...bindings, ...added] };
		}, configInUse);
	} catch {
		// The secret still goes only to an address that the settings pair with it.
	}
}

/** Whether the secret has a record. Throws when no record allows `requestUrl`. */
function allowedByRecord(config: Config, requestUrl: string, secret: string): boolean {
	const bindings = bindingsIn(config);
	if (!bindings) throw new AdminSecretAddressError("record_unreadable");
	const bound = bindingsFor(bindings, secret);
	if (bound.length === 0) return false;
	if (!bound.some((entry) => goesTo(requestUrl, entry.url)))
		throw new AdminSecretAddressError("other_address");
	return true;
}

/** Throws unless the settings pair `secret` with the address that `requestUrl` goes to. */
function assertPaired(config: Config, requestUrl: string, secret: string): void {
	const { paired, invited } = addressesFor(config, secret);
	if (paired.some((url) => goesTo(requestUrl, url))) return;
	if (invited && goesTo(requestUrl, invited)) throw new AdminSecretAddressError("invited_address");
	const known = paired.length > 0 || invited !== null;
	throw new AdminSecretAddressError(known ? "unconfirmed_address" : "no_address");
}

/**
 * Throws unless `secret` may go to `requestUrl`. A secret without a record is recorded by the
 * first request to the address that goes with it.
 */
export function assertAdminSecretAddress(requestUrl: string, secret: string): void {
	const value = secret.trim();
	if (typed.has(value)) return;
	const config = readConfig();
	if (allowedByRecord(config, requestUrl, value)) return;
	if (!loaded.has(loadedKey(value)) && !heldSecrets(config).includes(value)) return;
	assertPaired(config, requestUrl, value);
	record(value);
	// The settings or the record may have changed before the lock was taken.
	const after = readConfig();
	if (!allowedByRecord(after, requestUrl, value)) assertPaired(after, requestUrl, value);
}

/** Records the secrets a service starts with, before anything can change the saved address. */
export function recordAdminSecretAddressAtStart(): void {
	try {
		for (const secret of heldSecrets(readConfig())) record(secret);
	} catch {
		// An unreadable config is refused when a request is made.
	}
}

/** The records with the current secrets added for the address that is about to be replaced. */
function recordsBeforeChange(config: Config): unknown {
	const bindings = bindingsIn(config);
	if (!bindings) return config[ADMIN_SECRET_BINDINGS_KEY];
	const added = heldSecrets(config)
		.filter((secret) => bindingsFor(bindings, secret).length === 0)
		.flatMap((secret) => addressesFor(config, secret).paired.map((url) => newBinding(secret, url)));
	const all = [...bindings, ...added];
	return all.length > 0 ? all : undefined;
}

/**
 * The record keys for a config whose address changes from the one in `current` to `address`.
 * An invitation marks a new address; every other way of setting it is the user's own choice.
 */
export function adminSecretRecordFor(
	current: Config,
	address: string,
	{ fromInvitation, unchanged }: { fromInvitation: boolean; unchanged: boolean },
): Config {
	const next: Config = { ...current };
	if (!unchanged) {
		const records = recordsBeforeChange(current);
		if (records !== undefined) next[ADMIN_SECRET_BINDINGS_KEY] = records;
	}
	if (!fromInvitation) delete next[INVITED_COORDINATOR_URL_KEY];
	else if (!unchanged) next[INVITED_COORDINATOR_URL_KEY] = normalizedCoordinatorId(address) ?? "";
	return next;
}
