/// <reference types="vite/client" />

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import html from "../../static/index.html?raw";
import { applyNetworkViewerNotice } from "./network-viewer-notice";

const noticeMarkup =
	/<div class="network-viewer-notice" id="networkViewerNotice" role="status" hidden>\s*([^<]+?)\s*<\/div>/u.exec(
		html,
	);

describe("the notice on a Viewer that listens on a network address", () => {
	beforeEach(() => {
		document.body.innerHTML = noticeMarkup?.[0] ?? "";
	});
	afterEach(() => {
		document.body.innerHTML = "";
	});
	const notice = () => document.getElementById("networkViewerNotice") as HTMLElement;

	it("is in the page, hidden, and says what the Viewer refuses and what to use", () => {
		expect(noticeMarkup?.[1]).toBe(
			"This Viewer listens on a network address, so it can't change sharing or settings, or forget memories. Use the codemem CLI on this device.",
		);
		expect(notice().hidden).toBe(true);
	});

	it("shows when the Viewer reports that it refuses changes", () => {
		applyNetworkViewerNotice({ network_admin_disabled: true });

		expect(notice().hidden).toBe(false);
	});

	it.each([
		["a Viewer on this machine", { network_admin_disabled: false }],
		["an older Viewer that does not report it", {}],
		["a runtime read that failed", null],
	])("stays hidden for %s", (_name, runtime) => {
		applyNetworkViewerNotice({ network_admin_disabled: true });

		applyNetworkViewerNotice(runtime);

		expect(notice().hidden).toBe(true);
	});

	it("is hidden by its style when the attribute says so", () => {
		expect(html).toContain(".network-viewer-notice[hidden] { display: none; }");
	});
});
