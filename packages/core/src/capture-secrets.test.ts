import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCaptureScanner, redactCapturedEvent } from "./capture-secrets.js";
import { main as ingestMain } from "./ingest-pipeline.js";
import type { ObserverClient } from "./observer-client.js";
import { ingestRawEvents, validateRawEvents } from "./raw-event-ingest.js";
import { SecretScanner } from "./secret-scanner.js";
import { MemoryStore } from "./store.js";
import { initTestSchema } from "./test-utils.js";

// Invented values. None of them has ever been a real credential.
const VALUE = "q7Rk2ZpX9mLw4TcV8bNs3HdF";
const VIEWER_BODY_LIMIT = 1_048_576;
const CHILD = "child-session";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const briefContext = (digest: string) => ({
	version: 1,
	host: "opencode-v1",
	origin: "delegated_brief",
	parent_session_id: "parent-session",
	child_session_id: CHILD,
	task_call_id: "call-1",
	message_id: "message-1",
	requested_agent: "general",
	current_agent: "general",
	brief_sha256: digest,
});

const briefEvent = (text: string, digest: string) => ({
	source: "opencode",
	session_stream_id: CHILD,
	event_id: "brief-1",
	event_type: "user_prompt",
	payload: { type: "user_prompt", prompt_text: text },
	capture_context: briefContext(digest),
});

describe("capture rules", () => {
	const scanner = createCaptureScanner();

	it.each([
		["a prefixed name", `MY_API_TOKEN=${VALUE}`, "MY_API_TOKEN=[REDACTED:named_secret]"],
		["an exported name", `export DB_PASSWORD="${VALUE}"`, 'export DB_PASSWORD="[REDACTED:'],
		["a camelCase name", `clientSecret: '${VALUE}'`, "clientSecret: '[REDACTED:"],
		["a JSON key", `{"password": "${VALUE}"}`, '{"password": "[REDACTED:named_secret]"}'],
		["JSON inside JSON", `{\\"password\\":\\"${VALUE}\\"}`, '{\\"password\\":\\"[REDACTED:'],
		[
			"a value with symbols",
			`APP_SECRET=${VALUE}!tail next`,
			"APP_SECRET=[REDACTED:named_secret] n",
		],
		["a bearer header", `Authorization: Bearer ${VALUE}`, "Authorization: Bearer [REDACTED:"],
		["a basic header", `authorization: Basic ${VALUE}==`, "authorization: Basic [REDACTED:"],
		["a URL password", `postgres://app:${VALUE}@db.example/x`, "postgres://app:[REDACTED:"],
	])("replaces %s", (_name, text, expected) => {
		const { redacted } = scanner.scan(text);

		expect(redacted).toContain(expected);
		expect(redacted).not.toContain(VALUE);
	});

	it.each([
		["a property path", "accessToken = options.credentials.accessToken"],
		["a function name", "getToken: createAccessTokenProvider"],
		["a hyphenated name", "secret_key: my-application-database-credentials"],
		["an environment lookup", "const apiKey = process.env.SERVICE_API_KEY"],
		["a short value", "MY_API_TOKEN=abc123"],
		["a placeholder in a URL", `postgres://app:${"$"}{DB_PASSWORD}@db.example/x`],
		["a word in a URL", "postgres://app:password@db.example/x"],
		["a port in a URL", "http://localhost:38888/api/user@example.com"],
		["prose", "The bearer authentication-configuration is described below."],
	])("keeps %s", (_name, text) => {
		// The rules shared with memories also run here, so only the new ones are checked.
		const kinds = scanner.scan(text).detections.map((detection) => detection.kind);

		expect(kinds).not.toContain("named_secret");
		expect(kinds).not.toContain("authorization_header");
		expect(kinds).not.toContain("url_password");
	});

	// 40 characters is the length of an AWS secret key, which has a rule of its own.
	const awsLength = `${VALUE}Yd6Gt1WqZ5Jf0Kva`;

	it.each([
		`token=${VALUE}!tail`,
		`auth: "${VALUE}!tail"`,
		`password=${awsLength}!tail`,
		`DB_PASSWORD=${awsLength}!tail`,
		`Authorization: Bearer ${awsLength}!tail`,
		`postgres://app:${awsLength}!tail@db.example/x`,
	])("replaces the whole value in %s", (text) => {
		const { redacted } = scanner.scan(text);

		expect(redacted).toContain("[REDACTED:");
		expect(redacted).not.toContain("tail");
	});

	it("replaces the password in a URL whose user name contains it", () => {
		expect(scanner.scan("postgres://user1234-alt:user1234@db.example/x").redacted).toBe(
			"postgres://user1234-alt:[REDACTED:url_password]@db.example/x",
		);
	});

	it("does not add the capture rules to memories", () => {
		expect(new SecretScanner().scan(`MY_API_TOKEN=${VALUE}`).detections).toEqual([]);
	});

	it("applies the user's own rules and allowlist", () => {
		const custom = createCaptureScanner({
			rules: [{ kind: "house_key", pattern: /HOUSE-\d{6}/g }],
			allowlist: [VALUE],
		});

		const { redacted } = custom.scan(`HOUSE-123456 MY_API_TOKEN=${VALUE}`);

		expect(redacted).toBe(`[REDACTED:house_key] MY_API_TOKEN=${VALUE}`);
	});

	it("changes nothing on a second scan", () => {
		const payload = { token: "[REDACTED]", auth: VALUE, output: `MY_API_TOKEN=${VALUE}` };
		const first = scanner.redactValue(payload).value;

		expect(first).toMatchObject({ token: "[REDACTED]", auth: "[REDACTED:context_secret]" });
		expect(scanner.redactValue(first)).toEqual({ value: first, detections: [] });
	});

	it("replaces a whole key block and leaves the text around it", () => {
		const key = `-----BEGIN PRIVATE KEY-----\n${VALUE}\n-----END PRIVATE KEY-----`;

		expect(scanner.scan(`before\n${key}\nafter`).redacted).toBe(
			"before\n[REDACTED:pem_private_key]\nafter",
		);
	});

	it("starts at the beginning of the text with a rule that was used before", () => {
		const pattern = /HOUSE-\d{6}/g;
		pattern.lastIndex = 12;

		const custom = createCaptureScanner({ rules: [{ kind: "house_key", pattern }] });

		expect(custom.scan("HOUSE-123456").redacted).toBe("[REDACTED:house_key]");
	});

	it("looks for the end of a JWT part only up to its limit", () => {
		const token = (length: number) => `eyJabcdefghijk.eyJ${"a".repeat(length)}.${VALUE}`;

		expect(scanner.scan(token(16_000)).redacted).toBe("[REDACTED:jwt]");
		expect(scanner.scan(token(17_000)).detections).toEqual([]);
	});

	const fill = (chunk: string) => chunk.repeat(Math.ceil(VIEWER_BODY_LIMIT / chunk.length));

	it.each([
		["repeated key headers", fill("-----BEGIN PRIVATE KEY-----\n")],
		["one key header", `-----BEGIN PRIVATE KEY-----${fill("Abc1")}`],
		["repeated JWT headers", fill("eyJabcdefghijk-")],
		["repeated names", fill("token ")],
		["repeated URL starts", fill("://a:")],
	])("scans an event of the largest accepted size with %s in time", (_name, text) => {
		const started = performance.now();
		scanner.scan(text);

		// Quadratic time would need many seconds here. The limit leaves room for a slow runner.
		expect(performance.now() - started).toBeLessThan(2_000);
	});
});

let dir: string;
let store: MemoryStore;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-capture-secrets-"));
	store = new MemoryStore(join(dir, "mem.sqlite"));
	initTestSchema(store.db);
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

const rows = () =>
	store.db
		.prepare("SELECT event_id, payload_json, capture_context_json FROM raw_events ORDER BY id")
		.all() as Array<{
		event_id: string;
		payload_json: string;
		capture_context_json: string | null;
	}>;

const toolEvent = {
	source: "claude",
	session_id: "session-1",
	event_id: "event-1",
	event_type: "tool.execute.after",
	cwd: `/work/token=${VALUE}`,
	payload: { type: "tool.execute.after", result: { lines: [`MY_API_TOKEN=${VALUE}`] } },
};

describe("storing captured events", () => {
	it("stores an ingested event without the secret and leaves its folder alone", () => {
		ingestRawEvents(store, toolEvent);

		expect(rows()[0]?.payload_json).toContain("MY_API_TOKEN=[REDACTED:named_secret]");
		expect(store.rawEventSessionMeta("session-1", "claude").cwd).toBe(toolEvent.cwd);
	});

	it("stores events recorded one by one or in a batch without the secret", () => {
		const { payload } = toolEvent;
		store.recordRawEvent({
			opencodeSessionId: "one",
			eventId: "e-1",
			eventType: "tool.execute.after",
			payload,
		});
		store.recordRawEventsBatch("two", [
			{ event_id: "e-2", event_type: "tool.execute.after", payload },
		]);

		expect(rows()).toHaveLength(2);
		expect(JSON.stringify(rows())).not.toContain(VALUE);
	});

	it.each([
		["alone", { password: VALUE }],
		["beside private text", { password: VALUE, text: "a <private>b</private> c" }],
	])("stores a payload without a secret in a field named password, %s", (_name, payload) => {
		store.recordRawEvent({
			opencodeSessionId: "one",
			eventId: "e-1",
			eventType: "note",
			payload,
		});

		expect(rows()[0]?.payload_json).not.toContain(VALUE);
	});

	it.each([
		["beside", `{"__proto__":{},"text":"MY_API_TOKEN=${VALUE}"}`],
		["inside", `{"nested":[{"__proto__":{"text":"MY_API_TOKEN=${VALUE}"}}]}`],
	])("replaces a secret %s a field named __proto__", (_name, json) => {
		ingestRawEvents(store, { ...toolEvent, event_id: "direct", payload: JSON.parse(json) });
		store.recordRawEvent({
			opencodeSessionId: "one",
			eventId: "recorded",
			eventType: "note",
			payload: JSON.parse(json),
		});
		expect(JSON.stringify(rows())).not.toContain(VALUE);

		store.db.prepare("UPDATE raw_events SET payload_json = ?").run(json);
		const read = store.rawEventsSinceBySeq("session-1", "claude");
		expect(JSON.stringify(read)).not.toContain(VALUE);
	});

	it("checks the text that an object in a payload is stored as", () => {
		const payload = { url: new URL(`postgres://app:${VALUE}@db.example/x`) };
		const event = { eventId: "e-1", eventType: "note", payload };
		store.recordRawEvent({ opencodeSessionId: "one", ...event });

		expect(rows()[0]?.payload_json).not.toContain(VALUE);
	});

	it("replaces a secret in an object that a payload uses twice", () => {
		const shared = { text: `MY_API_TOKEN=${VALUE}` };
		store.recordRawEvent({
			opencodeSessionId: "one",
			eventId: "e-1",
			eventType: "note",
			payload: { one: shared, two: shared },
		});

		expect(rows()[0]?.payload_json).not.toContain(VALUE);
	});
});

describe("queueing captured events in the Viewer", () => {
	it("queues a request without the secret, and the queued copy is the same event", () => {
		const { event_id: _id, ...withoutId } = toolEvent;

		const queued = validateRawEvents(withoutId, store.captureScanner).request;
		ingestRawEvents(store, queued);

		expect(JSON.stringify(queued.payload)).not.toContain(VALUE);
		expect(ingestRawEvents(store, withoutId)).toMatchObject({ inserted: 0, skipped: 1 });
	});

	it("queues each event of a batch without the secret", () => {
		const { source, session_id, ...event } = toolEvent;
		const plain = { ...event, event_id: "event-2", payload: { text: "nothing here" } };

		const { request } = validateRawEvents(
			{ source, session_id, events: [event, plain] },
			store.captureScanner,
		);

		const events = request.events as Array<{ payload: unknown }>;
		expect(JSON.stringify(events[0]?.payload)).not.toContain(VALUE);
		expect(events[1]?.payload).toEqual(plain.payload);
	});

	it("does not queue a payload that a batch request carries beside its events", () => {
		const { source, session_id, ...event } = toolEvent;

		const { request } = validateRawEvents(
			{ source, session_id, payload: event.payload, events: [{ ...event, payload: {} }] },
			store.captureScanner,
		);

		expect(request).not.toHaveProperty("payload");
	});

	it("keeps two events without an ID that differ only in the secret", () => {
		const { event_id: _id, ...event } = toolEvent;
		const other = { ...event, payload: { text: `MY_API_TOKEN=${VALUE}2` } };
		const first = { ...event, payload: { text: `MY_API_TOKEN=${VALUE}1` } };
		const queue = (request: object) => validateRawEvents(request, store.captureScanner).request;

		expect(queue(first)).not.toEqual(queue(other));
		ingestRawEvents(store, first);
		expect(ingestRawEvents(store, queue(other)).inserted).toBe(1);
		expect(ingestRawEvents(store, queue(first)).skipped).toBe(1);
	});

	it("gives an event without an ID the same ID as earlier versions did", () => {
		const { event_id: _id, ...event } = toolEvent;
		const keepsAll = { ...store, db: store.db, captureScanner: new SecretScanner({}, []) };

		ingestRawEvents(keepsAll, event);

		expect(rows()[0]?.payload_json).toContain(VALUE);
		expect(ingestRawEvents(store, event)).toMatchObject({ inserted: 0, skipped: 1 });
	});
});

describe("captured events that go to the model", () => {
	it("redacts an event stored earlier when it is read, and leaves the row", () => {
		ingestRawEvents(store, toolEvent);
		const stored = JSON.stringify({ result: `MY_API_TOKEN=${VALUE}` });
		store.db.prepare("UPDATE raw_events SET payload_json = ?").run(stored);

		const read = store.rawEventsSinceBySeq("session-1", "claude");

		expect(read[0]?.result).toBe("MY_API_TOKEN=[REDACTED:named_secret]");
		expect(rows()[0]?.payload_json).toBe(stored);
	});

	it.each([
		["whole", `Why does MY_API_TOKEN=${VALUE} fail here?`],
		["split by private text", `Why does MY_API_TO<private>x</private>KEN=${VALUE} fail here?`],
	])("sends events from standard input without a secret that is %s", async (_name, prompt) => {
		const observe = vi.fn(async () => ({ raw: "", parsed: null, provider: "t", model: "t" }));
		const observer = { observe, getStatus: () => ({}) } as unknown as ObserverClient;
		const input = {
			cwd: dir,
			events: [{ type: "user_prompt", prompt_text: prompt }],
			sessionContext: { firstPrompt: prompt },
		};
		const stdin = vi
			.spyOn(process, "stdin", "get")
			.mockReturnValue(Readable.from([JSON.stringify(input)]) as unknown as typeof process.stdin);

		await ingestMain(store, observer).catch(() => undefined);
		stdin.mockRestore();

		const sent = JSON.stringify(observe.mock.calls);
		expect(sent).toContain("[REDACTED:named_secret]");
		expect(sent).not.toContain(VALUE);
	});
});

describe("when private text splits or surrounds a secret", () => {
	const split = `MY_API_TO<private>note</private>KEN=${VALUE}`;
	const around = `<private>MY_API_TOKEN=${VALUE}</private>`;

	it.each([split, around])("stores %s without it", (text) => {
		const event = { eventId: "e-1", eventType: "note", payload: { text } };
		store.recordRawEvent({ opencodeSessionId: "one", ...event });

		expect(rows()[0]?.payload_json).not.toContain(VALUE);
	});

	it("removes it from an event stored earlier when it is read", () => {
		ingestRawEvents(store, toolEvent);
		store.db.prepare("UPDATE raw_events SET payload_json = ?").run(JSON.stringify({ split }));

		const [read] = store.rawEventsSinceBySeq("session-1", "claude");

		expect(read?.split).toBe("MY_API_TOKEN=[REDACTED:named_secret]");
	});

	it("keeps private text as it was when there is no secret", () => {
		const event = { type: "note", text: "a <private>b</private> c" };

		expect(redactCapturedEvent(event, store.captureScanner)).toEqual(event);
	});
});

describe("provenance of delegated instructions", () => {
	const text = `Deploy with MY_API_TOKEN=${VALUE}`;
	const redactedText = "Deploy with MY_API_TOKEN=[REDACTED:named_secret]";
	const isDelegated = () =>
		Boolean(store.rawEventsSinceBySeq(CHILD, "opencode")[0]?.capture_context);

	const ingestDirectly = (event: object) => ingestRawEvents(store, event);
	const ingestThroughQueue = (event: object) =>
		ingestRawEvents(store, validateRawEvents(event, store.captureScanner).request);
	const record = (event: ReturnType<typeof briefEvent>) =>
		store.recordRawEvent({
			opencodeSessionId: CHILD,
			eventId: event.event_id,
			eventType: event.event_type,
			payload: event.payload,
			captureContext: event.capture_context,
		});
	const routes = [
		["directly", ingestDirectly],
		["through the queue", ingestThroughQueue],
		["by the store", record],
	] as const;

	it.each(routes)("is kept when it matched the text as sent, %s", (_name, ingest) => {
		ingest(briefEvent(text, sha256(text)));

		expect(rows()[0]?.payload_json).toContain(redactedText);
		expect(isDelegated()).toBe(true);
	});

	it.each(routes)("is dropped when it matched no text, %s", (_name, ingest) => {
		ingest(briefEvent(text, sha256("something else")));

		expect(rows()[0]?.capture_context_json).toBeNull();
		expect(isDelegated()).toBe(false);
	});

	it.each(routes)("is dropped when it matches only the redacted text, %s", (_name, ingest) => {
		ingest(briefEvent(text, sha256(redactedText)));

		expect(rows()[0]?.capture_context_json).toBeNull();
		expect(isDelegated()).toBe(false);
	});

	it.each([
		["the stored text", sha256(text), true],
		["only the redacted text", sha256(redactedText), false],
	])("on an event stored earlier, checks %s", (_name, digest, delegated) => {
		ingestDirectly(briefEvent("placeholder", sha256("placeholder")));
		store.db
			.prepare("UPDATE raw_events SET payload_json = ?, capture_context_json = ?")
			.run(
				JSON.stringify({ type: "user_prompt", prompt_text: text }),
				JSON.stringify(briefContext(digest)),
			);

		expect(isDelegated()).toBe(delegated);
	});

	it.each(routes)("is kept when the marker makes the longest text longer, %s", (_n, ingest) => {
		const start = "postgres://app:q7Rk2ZpX@db.example ";
		const longest = start + "a".repeat(64_000 - start.length);
		const event = briefEvent(longest, sha256(longest));
		ingest({
			...event,
			payload: {
				...event.payload,
				_adapter: {
					source: "opencode",
					schema_version: "1.0",
					session_id: CHILD,
					event_type: "prompt",
					payload: { text: longest },
				},
			},
		});

		expect(rows()[0]?.payload_json).not.toContain("q7Rk2ZpX");
		expect(isDelegated()).toBe(true);
	});

	it("is checked the same way on an event that was never stored", () => {
		const flat = (digest: string) =>
			redactCapturedEvent(
				{ type: "user_prompt", prompt_text: text, capture_context: briefContext(digest) },
				store.captureScanner,
			);

		expect(flat(sha256(text)).capture_context).toEqual(briefContext(sha256(redactedText)));
		expect(flat(sha256(redactedText))).not.toHaveProperty("capture_context");
	});
});
