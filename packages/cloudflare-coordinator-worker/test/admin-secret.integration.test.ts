import { describe, expect, it } from "vitest";
import { adminSecretMatches } from "../../core/src/coordinator-admin-secret.js";

// The comparison uses node:crypto, which the Worker runtime provides through nodejs_compat.
describe("admin secret comparison in the Worker runtime", () => {
	it("accepts the configured secret and refuses another", () => {
		expect(adminSecretMatches("disposable-test-credential", "disposable-test-credential")).toBe(true);
		expect(adminSecretMatches("disposable-test-credentiaL", "disposable-test-credential")).toBe(false);
		expect(adminSecretMatches("", "disposable-test-credential")).toBe(false);
	});
});
