import { chromium } from "@playwright/test";

export type { Page } from "@playwright/test";

export function launch() {
	return chromium.launch({ executablePath: process.env.CODEMEM_TEST_CHROMIUM });
}
