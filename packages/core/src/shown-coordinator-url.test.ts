import { expect, it } from "vitest";
import { shownCoordinatorUrl } from "./coordinator-actions.js";

it.each([
	[
		"https://name:word@coordinator.invalid/base/?key=value#part",
		"https://coordinator.invalid/base",
	],
	["https://coordinator.invalid:8443/", "https://coordinator.invalid:8443"],
	["coordinator.invalid", "http://coordinator.invalid"],
])("shows %s without a user name, password, query or trailing slash", (url, shown) => {
	expect(shownCoordinatorUrl(url)).toBe(shown);
});
