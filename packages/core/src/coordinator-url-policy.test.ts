import { describe, expect, it } from "vitest";
import {
	coordinatorUrlRefusal,
	describeCoordinatorUrlRefusal,
	INSECURE_COORDINATOR_HTTP_ENV,
	insecureCoordinatorHttpAllowed,
} from "./coordinator-url-policy.js";

const strict = { allowInsecureHttp: false };
const insecure = { allowInsecureHttp: true };

describe("coordinatorUrlRefusal", () => {
	it.each([
		"https://coordinator.example.test",
		"https://coordinator.example.test:8443/base",
		"HTTPS://Coordinator.Example.Test",
		"  https://coordinator.example.test  ",
		"http://127.0.0.1:7347",
		"http://127.8.9.10:7347",
		"http://localhost:7347",
		"http://LOCALHOST:7347",
		"http://[::1]:7347",
	])("accepts %s", (url) => {
		expect(coordinatorUrlRefusal(url, strict)).toBeNull();
	});

	it.each([
		"http://coordinator.example.test",
		"http://192.168.1.20:7347",
		"http://coordinator:7347",
		"http://127.0.0.1.example.test",
		"http://localhost.example.test",
		"http://[::ffff:192.168.1.20]:7347",
		"http://0.0.0.0:7347",
	])("refuses plain http to %s", (url) => {
		expect(coordinatorUrlRefusal(url, strict)).toBe("coordinator_url_https_required");
	});

	it.each(["coordinator.example.test", "coordinator:7347", "127.0.0.1:7347", "//coordinator", ""])(
		"refuses %s, which has no scheme, and does not guess one",
		(url) => {
			expect(coordinatorUrlRefusal(url, strict)).toBe("coordinator_url_scheme_required");
			expect(coordinatorUrlRefusal(url, insecure)).toBe("coordinator_url_scheme_required");
		},
	);

	it.each([
		"https://user:secret@coordinator.example.test",
		"https://user@coordinator.example.test",
		"ftp://coordinator.example.test",
		"ws://127.0.0.1:7347",
		"https://",
		"https://exa mple.test",
	])("refuses %s as not a usable coordinator URL", (url) => {
		expect(coordinatorUrlRefusal(url, strict)).toBe("coordinator_url_invalid");
		expect(coordinatorUrlRefusal(url, insecure)).toBe("coordinator_url_invalid");
	});

	it("accepts plain http to any host once the switch is on", () => {
		expect(coordinatorUrlRefusal("http://coordinator:7347", insecure)).toBeNull();
		expect(coordinatorUrlRefusal("http://192.168.1.20:7347", insecure)).toBeNull();
	});
});

describe("insecureCoordinatorHttpAllowed", () => {
	it.each(["1", "true", " TRUE "])("is on for %j", (value) => {
		expect(insecureCoordinatorHttpAllowed({ [INSECURE_COORDINATOR_HTTP_ENV]: value })).toBe(true);
	});

	it.each(["", "0", "false", "yes", "on"])("is off for %j", (value) => {
		expect(insecureCoordinatorHttpAllowed({ [INSECURE_COORDINATOR_HTTP_ENV]: value })).toBe(false);
	});

	it("is off when the variable is not set", () => {
		expect(insecureCoordinatorHttpAllowed({})).toBe(false);
	});
});

describe("describeCoordinatorUrlRefusal", () => {
	it("names the switch only for the refusal it lifts", () => {
		expect(describeCoordinatorUrlRefusal("coordinator_url_https_required")).toContain(
			INSECURE_COORDINATOR_HTTP_ENV,
		);
		expect(describeCoordinatorUrlRefusal("coordinator_url_scheme_required")).toBe(
			"The coordinator URL must start with https://.",
		);
		expect(describeCoordinatorUrlRefusal("coordinator_url_invalid")).not.toContain(
			INSECURE_COORDINATOR_HTTP_ENV,
		);
	});
});
