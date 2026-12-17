import { Plugin } from "@opencode/plugin";
import { createOpenCodeV2Adapter } from "../.opencode/lib/opencode-v2-adapter.js";

// Only the isolated Viewer pilot uses the adapter's default recall runtime.
// The separate shadow relay never sends prompt text or memories.
export default Plugin.define({
	id: "learning-adapter",
	async setup(ctx) {
		const directory = ctx.location.directory;
		const pending = [];
		const send = (kind, sessionID = "", project) => {
			const task = fetch(process.env.CODEMEM_SHADOW_FIXTURE, {
				method: "POST",
				body: JSON.stringify({ kind, sessionID, directory, project }),
				signal: AbortSignal.timeout(2000),
			}).then((response) => response.ok, () => false);
			pending.push(task);
			return task;
		};
		const createRuntime = async () => ({
			tools: {},
			handleEvent() {},
			handleToolResult() {},
			reportDiagnostic(code) { throw new Error(code); },
			async transformMessages({ sessionID }) {
				await send("context", sessionID);
				return { applied: false, surface: "message" };
			},
			dispose: () => send("dispose"),
		});
		const startup = process.env.CODEMEM_TEST_ADAPTER === "startup";
		const createCheckoutShadow = ({ root, canonical }) => ({
			warm: startup ? ({ directory: target }) => target === directory && send("setup","",{root,canonical}) : undefined,
			manager: {
				prepare: ({ sessionID }) => send("prepare", sessionID),
				read: ({ sessionID }) => send("read", sessionID),
				invalidate: (id) => send("invalidate", id),
				stop: () => send("stop"),
			},
			observe: (_session, sample) => sample,
		});
		const enabled = startup || process.env.CODEMEM_TEST_ADAPTER === "shadow";
		const setup = createOpenCodeV2Adapter({
			checkoutViaViewer: process.env.CODEMEM_TEST_ADAPTER === "viewer",
			...(process.env.CODEMEM_TEST_VIEWER !== "1" && { createRuntime }),
			...(enabled && { createCheckoutShadow }),
		});
		const cleanup = await setup(ctx);
		return async () => {
			await cleanup();
			if (!(await Promise.all(pending)).every(Boolean)) throw new Error("Adapter relay failed");
		};
	},
});
