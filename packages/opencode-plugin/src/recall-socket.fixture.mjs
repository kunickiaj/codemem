import { socketHttpRecall } from "../.opencode/lib/recall-socket.js";
import { registerHttpRecall } from "../.opencode/lib/v2-http-recall.js";

const [, , path, ordinaryDigest, mode] = process.argv;
const endpoint = "http://127.0.0.1:12345/chat/completions";
const lifetime = new AbortController();
const channel = socketHttpRecall({ path, endpoint, signal: lifetime.signal });
const sessionID = "session";
const marker = `pending-context-${crypto.randomUUID()}`;
const ordinaryText = "[codemem context]\nordinary";
const accept = channel.prepare(sessionID, mode === "cache" ? undefined : mode);
const staged = accept?.({ sessionID, marker, surface: "message", ordinaryText, ordinaryDigest });
if (mode === "revoked") lifetime.abort();
const run = registerHttpRecall({ session: { hook: (_, handler) => handler } }, channel, new AbortController().signal);
const content = staged ? `[codemem context]\n${marker}` : ordinaryText;
const input = {
	kind: "primary",
	sessionID,
	request: new Request(endpoint, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ messages: [{ role: "user", content }] }),
	}),
};
await run(input);
process.stdout.write((await input.request.json()).messages[0].content);
