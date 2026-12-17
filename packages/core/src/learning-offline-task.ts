import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { matchesTaskCapture } from "./learning-attempt-capture.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Checkout = { root: string; repositoryIdentity: string };
type Operation = "configure-validation" | "select-test-suite";

// These operations belong to the offline host. The retrieval request cannot
// choose a task or a filesystem path, even if it knows the host session ID.
function taskKey(operation: Operation) {
	if (operation === "configure-validation") return "enable-check";
	if (operation === "select-test-suite") return "choose-tests";
	return null;
}

function checkoutIdentity(root: string) {
	if (realpathSync(root) !== root) return null;
	const directory = lstatSync(root, { bigint: true });
	if (!directory.isDirectory()) return null;
	return { device: directory.dev, inode: directory.ino };
}

export function offlineManifest(
	root: string,
	kind: "validation" | "runner" | "project" | "vitest",
) {
	try {
		const checkout = checkoutIdentity(root);
		if (!checkout) return null;
		const path =
			kind === "project"
				? join(root, "package.json")
				: join(root, "node_modules", kind, "package.json");
		if (realpathSync(path) !== path) return null;
		const file = lstatSync(path, { bigint: true });
		if (!file.isFile() || file.size > 16384n) return null;
		const manifest = JSON.parse(readFileSync(path, "utf8"));
		if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return null;
		const after = lstatSync(path, { bigint: true });
		if (after.ino !== file.ino || after.dev !== file.dev || after.ctimeNs !== file.ctimeNs)
			return null;
		if (!isDeepStrictEqual(checkout, checkoutIdentity(root))) return null;
		return {
			checkout,
			manifest: manifest as Record<string, unknown>,
			device: file.dev,
			inode: file.ino,
			changed: file.ctimeNs,
		};
	} catch {
		return null;
	}
}

export function installedTool(root: string, tool: "validation" | "runner" = "validation") {
	const observed = offlineManifest(root, tool);
	if (!observed) return null;
	const { name, version } = observed.manifest;
	if (name !== tool || typeof version !== "string") return null;
	const major = /^([1-9]\d*)\.0\.0$/.exec(version)?.[1];
	if (!major) return null;
	const { checkout, device, inode, changed } = observed;
	return { checkout, device, inode, changed, tool, toolVersion: major };
}

/** Single-job offline host. Checkout registration is local and precedes
 * retrieval. Starting another operation permanently ends the previous job. */
export class OfflineTaskRunner {
	#current: ReturnType<typeof startJob> = null;

	start(store: PackDeliveryStore, checkout: Checkout, operation: Operation) {
		this.#current = startJob(store, checkout, operation, randomUUID());
		return this.#current?.session ?? null;
	}

	// Ordinary context provides the checkout but no operation. Neither kind
	// of observation authorizes a later turn, even within the same session.
	async duringHostObservation<T>(
		store: PackDeliveryStore,
		checkout: Checkout,
		operation: Operation | null,
		session: string,
		run: (attemptId: string) => Promise<T>,
	) {
		if (this.#current || !session.trim()) return null;
		const attemptId = randomUUID();
		const job = startJob(store, checkout, operation, session, attemptId);
		if (!job) return null;
		this.#current = job;
		try {
			const result = await run(attemptId);
			if (this.#current !== job || !isDeepStrictEqual(job.installed, installedTool(job.root)))
				return null;
			return result;
		} finally {
			if (this.#current === job) this.stop();
		}
	}

	stop() {
		this.#current = null;
	}

	current(store: PackDeliveryStore, attemptId: string) {
		const job = this.#current;
		if (!job || job.store !== store || (job.attemptId && job.attemptId !== attemptId)) return null;
		const { session, root, repositoryIdentity, task, installed } = job;
		if (!matchesTaskCapture(store.db, attemptId, session, installed.toolVersion)) return null;
		if (!isDeepStrictEqual(installed, installedTool(root))) {
			this.stop();
			return null;
		}
		return {
			session,
			repositoryIdentity,
			conditions: { taskKey: task, tool: installed.tool, toolVersion: installed.toolVersion },
		};
	}
}

function startJob(
	store: PackDeliveryStore,
	checkout: Checkout,
	operation: Operation | null,
	session: string,
	attemptId?: string,
) {
	const task = operation === null ? null : taskKey(operation);
	const installed = installedTool(checkout.root);
	if (
		(!task && (operation !== null || !attemptId)) ||
		!installed ||
		!checkout.repositoryIdentity.trim()
	)
		return null;
	return {
		store,
		root: checkout.root,
		repositoryIdentity: checkout.repositoryIdentity,
		task,
		installed,
		session,
		attemptId,
	};
}
