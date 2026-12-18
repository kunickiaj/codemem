import type { Server } from "node:http";
import { type WebSocket, WebSocketServer } from "ws";
import { responseEvents } from "../../opencode-plugin/src/learning-host-harness.js";

function toolEvents() {
	const item = {
		type: "function_call",
		id: "fc_probe",
		call_id: "call_probe",
		name: "read",
		arguments: JSON.stringify({ path: "synthetic.txt" }),
		status: "completed",
	};
	return [
		{
			type: "response.output_item.added",
			output_index: 0,
			item: { ...item, status: "in_progress", arguments: "" },
		},
		{
			type: "response.function_call_arguments.delta",
			item_id: item.id,
			output_index: 0,
			delta: item.arguments,
		},
		{
			type: "response.function_call_arguments.done",
			item_id: item.id,
			output_index: 0,
			arguments: item.arguments,
		},
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: { id: "resp_probe", status: "completed", model: "contract-model", output: [item] },
		},
	];
}

function reply(socket: WebSocket, step: "tool" | "answer") {
	const events = step === "tool" ? toolEvents() : responseEvents("Synthetic answer.");
	const id = events.at(-1)?.response?.id;
	socket.send(
		JSON.stringify({
			type: "response.created",
			response: { id, status: "in_progress", model: "contract-model", output: [] },
		}),
	);
	for (const event of events) socket.send(JSON.stringify(event));
}

export function recordContinuation(
	afterFirstFrame: () => Promise<void>,
	outcome: "tool" | "reject" | "disconnect" = "tool",
) {
	return (server: Server, frames: unknown[]) => {
		const sockets = new WebSocketServer({ server, path: "/responses" });
		let connections = 0;
		let sent = 0;
		let failure: unknown;
		sockets.on("connection", (socket) => {
			connections++;
			socket.on("message", async (data) => {
				try {
					const first = ++sent === 1;
					frames.push(JSON.parse(data.toString()));
					if (first) await afterFirstFrame();
					if (first && outcome === "disconnect") return socket.terminate();
					if (outcome === "reject") return socket.close(1009, "Synthetic message too large");
					reply(socket, first ? "tool" : "answer");
				} catch (error) {
					failure = error;
					socket.terminate();
				}
			});
		});
		return () => {
			for (const socket of sockets.clients) socket.terminate();
			sockets.close();
			if (failure) throw failure;
			const expected = outcome === "disconnect" ? 2 : 1;
			if (connections !== expected)
				throw new Error(`Expected ${expected} sockets, received ${connections}, ${sent} frames`);
			if (outcome === "reject" && sent !== 1) throw new Error(`Expected one frame, received ${sent}`);
		};
	};
}
