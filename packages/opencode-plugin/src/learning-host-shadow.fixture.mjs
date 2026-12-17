import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { Plugin } from "@opencode/plugin";
import { readV2SessionOwnership } from "../.opencode/lib/v2-session-location.js";

async function traceExecution(ctx, path, signal) {
	try {
		for await (const { type, data } of ctx.event.subscribe({ signal })) {
			if (!type.startsWith("session.") || typeof data?.sessionID !== "string") continue;
			appendFileSync(path, `${JSON.stringify([type, data.sessionID])}\n`);
		}
	} catch (error) {
		if (!signal.aborted) throw error;
	}
}

async function observeInbox(ctx, signal) {
	try {
		for await (const event of ctx.event.subscribe({ signal })) {
			if (event.type !== "session.inbox.enqueued") continue;
			const sessionID = event.data?.sessionID;
			const options = { signal, timeoutMs: 2000 };
			if (event.location !== undefined) {
				const published = await readV2SessionOwnership(ctx, sessionID, { ...options, location: event.location });
				if (published !== "owned") continue;
			}
			// Publication location can predate a move. Read the current session too.
			if ((await readV2SessionOwnership(ctx, sessionID, options)) !== "owned" || signal.aborted) continue;
			await fetch(`${process.env.CODEMEM_SHADOW_FIXTURE}/inbox`, {
				method: "POST",
				body: JSON.stringify({ sessionID, directory: ctx.location.directory }),
				signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
			});
		}
	} catch (error) {
		if (!signal.aborted) throw error;
	}
}

// Loaded only by the disposable host. Never mutate context or return recall
// to the model. A command's scope ends when its execute callback returns.
export default Plugin.define({
	id: "learning-host-shadow",
	async setup(ctx) {
		const controller = new AbortController();
		const path = process.env.CODEMEM_SHADOW_EXECUTION;
		const trace = path && traceExecution(ctx, path, controller.signal);
		const inbox = process.env.CODEMEM_SHADOW_INBOX === "1" && observeInbox(ctx, controller.signal);
		let observed;
		const owned = async (sessionID) =>
			(await readV2SessionOwnership(ctx, sessionID, {
				signal: new AbortController().signal,
				timeoutMs: 2000,
			})) === "owned";
		async function observe(sessionID, operation, text) {
			if (!(await owned(sessionID))) throw new Error("Missing session ownership");
			const digest = createHash("sha256").update(text).digest("hex");
			if (path && operation === null) {
				appendFileSync(path, `${JSON.stringify(["fixture.context", sessionID])}\n`);
				if (observed) {
					if (observed.sessionID !== sessionID || observed.digest !== digest)
						throw new Error("Unexpected retry context");
					return;
				}
				observed = { sessionID, digest };
			}
			const ci = process.env.CI === "true";
			const response = await fetch(process.env.CODEMEM_SHADOW_FIXTURE, {
				method: "POST",
				body: JSON.stringify({ sessionID, operation, digest, ci, directory: ctx.location.directory }),
				signal: AbortSignal.timeout(10000),
			});
			if (!response.ok || !(await owned(sessionID)) || ci !== (process.env.CI === "true"))
				throw new Error("Stale shadow observation");
			await fetch(`${process.env.CODEMEM_SHADOW_FIXTURE}/done`, {
				method: "POST",
				body: sessionID,
				signal: AbortSignal.timeout(2000),
			});
		}
		const commands = await ctx.command.transform((editor) => {
			for (const name of ["configure-validation", "select-test-suite", "run-tests"]) {
				editor.add({ name, execute: ({ sessionID, prompt }) => observe(sessionID, name, prompt.text) });
			}
		});
		const context = await ctx.session.hook("context", ({ sessionID, messages }) => {
			const user = messages.findLast((message) => message.role === "user");
			const text = user?.content.find((part) => part.type === "text")?.text;
			return observe(sessionID, null, text);
		});
		return async () => {
			controller.abort();
			await inbox;
			await trace;
			await context.dispose();
			await commands.dispose();
		};
	},
});
