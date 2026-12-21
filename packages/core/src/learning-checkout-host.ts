import { dirname, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gitLayout, resolveProjectRoot } from "./git-layout.js";
import {
	absent,
	directVitestCheckout,
	gitIdentity,
	gitInputs,
} from "./learning-checkout-discovery.js";
import { checkoutStamp } from "./learning-checkout-evidence.js";
import { createCheckoutProvider, directoryIdentity } from "./learning-checkout-manager.js";
import { workspaceVitestCheckout } from "./learning-checkout-workspace.js";
import { beginPackDelivery, type PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Location = { directory: string; root: string; canonical: string };
type Observer = Parameters<typeof createCheckoutProvider>[2];
type Provider = NonNullable<ReturnType<ReturnType<typeof createCheckoutProvider>>>;
type Session = Parameters<Provider["manager"]["read"]>[0];

function registeredLocation({ directory, root, canonical }: Location) {
	if (!root || !canonical || dirname(root) === root) return;
	if (directory !== root && !directory.startsWith(root + sep)) return;
	if (resolve(directory) !== directory || resolve(root) !== root) return;
	const base = directoryIdentity(root);
	const cwd = directoryIdentity(directory);
	if (!base || !cwd || resolveProjectRoot(directory) !== root) return;
	const layout = gitLayout(root);
	if (!layout || layout.projectRoot !== canonical) return;
	const project = directoryIdentity(canonical);
	if (!project) return;
	const paths = gitInputs(layout);
	for (let member = directory; member !== root; member = dirname(member)) {
		if (paths.length >= 32) return;
		paths.push(join(member, ".git"));
	}
	const before = paths.map(checkoutStamp);
	return {
		layout,
		current: () =>
			directoryIdentity(root) === base &&
			directoryIdentity(directory) === cwd &&
			directoryIdentity(canonical) === project &&
			isDeepStrictEqual(before, paths.map(checkoutStamp)),
	};
}

/** Only the private host channel supplies locations. Never discover from a pack request. */
export async function verifyHostCheckout(location: Location, signal: AbortSignal) {
	const registration = registeredLocation(location);
	if (!registration || signal.aborted) return;
	const repository = await gitIdentity(location.root, signal, registration.layout);
	if (!repository || signal.aborted || !registration.current()) return;
	return { repository, current: registration.current };
}

async function registration(root: string, directory: string, signal: AbortSignal) {
	let member = directory;
	// The discovery watch lists cap path count at 64. Do not scan arbitrary
	// ancestors or try the outer project after a member fails verification.
	for (let depth = 0; depth <= 12; depth++) {
		signal.throwIfAborted();
		if (member === root) return directVitestCheckout(root, directory);
		if (!(await absent(join(member, ".git")))) return null;
		if (!(await absent(join(member, "package.json")))) {
			return workspaceVitestCheckout({ root, member, directory }, signal);
		}
		member = dirname(member);
	}
	return null;
}

async function bindCheckout(
	store: PackDeliveryStore,
	location: Location,
	observe: Observer,
	signal: AbortSignal,
	unchanged: () => boolean,
) {
	const { directory, root } = location;
	const checkout = await registration(root, directory, signal);
	if (!checkout || signal.aborted || !unchanged()) return;
	const { inputs, discover } = checkout;
	return createCheckoutProvider(
		store,
		{
			inputs,
			async discover(attempt) {
				if (!unchanged()) return null;
				const facts = await discover(attempt);
				return unchanged() ? facts : null;
			},
		},
		observe,
	);
}

/** Internal V2 setup override only. An inbox received during registration
 * cannot confer ownership later, so it is never queued for replay. */
export function createHostCheckoutShadow(store: PackDeliveryStore, observe: Observer) {
	return ({ root, canonical, directory }: Location) => {
		const unchanged = registeredLocation({ root, canonical, directory })?.current;
		if (!unchanged) return;
		// The manager cannot observe owner changes until asynchronous registration finishes.
		const owner = beginPackDelivery(store);
		const controller = new AbortController();
		let provider: Provider | undefined;
		let lifetime: AbortSignal | undefined;
		const unsubscribe = store.onIdentityChanged?.(stop);
		function stop() {
			if (controller.signal.aborted) return;
			controller.abort();
			unsubscribe?.();
			lifetime?.removeEventListener("abort", stop);
			provider?.manager.stop();
			provider = undefined;
		}
		const warm = async (input: { directory: string; signal: AbortSignal }) => {
			if (lifetime || controller.signal.aborted) return;
			if (input.directory !== directory || input.signal.aborted) return stop();
			lifetime = input.signal;
			lifetime.addEventListener("abort", stop, { once: true });
			try {
				const signal = controller.signal;
				const next = await bindCheckout(
					store,
					{ root, canonical, directory },
					observe,
					signal,
					unchanged,
				);
				if (!next || signal.aborted) return stop();
				owner.assertCurrent();
				provider = next({ directory });
				await provider?.warm({ directory, signal });
			} catch {
				stop();
			}
		};
		const manager = {
			read: (session: Session) => provider?.manager.read(session) ?? null,
			prepare: (session: Session) => provider?.manager.prepare(session),
			invalidate: (id: string) => provider?.manager.invalidate(id),
			stop,
		};
		return { manager, observe, warm };
	};
}
