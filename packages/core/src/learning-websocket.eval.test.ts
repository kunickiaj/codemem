import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
	completeResponses,
	probeWebSocket,
	responseEvents,
} from "../../opencode-plugin/src/learning-host-harness.js";

it.runIf(process.env.CODEMEM_LEARNING_HOST_EVAL === "1")(
	"keeps a synthetic WebSocket edit out of resumed history",
	async () => {
		const parent = mkdtempSync(join(tmpdir(), "learning-ws-"));
		const unexpected: unknown[] = [];
		const server = createServer((req, res) => {
			if (req.headers["x-fixture-kind"] === "title")
				return completeResponses(res, "Synthetic title");
			unexpected.push(req.headers["x-fixture-kind"]);
			res.writeHead(400).end();
		});
		const sockets = new WebSocketServer({ server, path: "/responses" });
		const frames: string[] = [];
		sockets.on("connection", (socket) => {
			socket.on("message", (data) => {
				const frame = data.toString();
				frames.push(frame);
				const events = responseEvents("Synthetic answer.");
				const id = events.at(-1)?.response?.id;
				socket.send(
					JSON.stringify({
						type: "response.created",
						response: { id, status: "in_progress", model: "contract-model", output: [] },
					}),
				);
				for (const event of events) socket.send(JSON.stringify(event));
			});
		});
		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(0, "127.0.0.1", resolve);
			});
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("Missing recorder");
			const turns = await probeWebSocket(parent, address.port);
			expect(unexpected).toEqual([]);
			expect(frames).toHaveLength(2);
			const sessionID = turns[0]?.[0]?.sessionID;
			expect(sessionID).toBeTruthy();
			for (const turn of turns) {
				expect(turn.slice(0, 2)).toEqual([
					{ hook: "handshake", sessionID, type: `ws://127.0.0.1:${address.port}/responses` },
					{ hook: "send", sessionID, type: "response.create" },
				]);
				expect(turn.at(-1)).toEqual({ hook: "receive", sessionID, type: "response.completed" });
			}
			expect(frames[0]).toContain("Synthetic replacement passage.");
			expect(frames[0]).not.toContain("Synthetic ordinary passage.");
			expect(frames[1]).toContain("Synthetic ordinary passage.");
			expect(frames[1]).toContain("Synthetic answer.");
			expect(frames[1]).toContain("Resume the synthetic task.");
			expect(frames[1]).not.toContain("Synthetic replacement passage.");
		} finally {
			for (const socket of sockets.clients) socket.terminate();
			sockets.close();
			server.close();
			rmSync(parent, { recursive: true, force: true });
		}
	},
	60000,
);
