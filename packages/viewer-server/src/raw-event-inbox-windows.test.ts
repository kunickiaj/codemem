import { win32 } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FileRawEventInbox } from "./raw-event-inbox.js";

const fs = vi.hoisted(() => ({
	mkdir: vi.fn<(path: string) => Promise<string | undefined>>(),
	chmod: vi.fn().mockResolvedValue(undefined),
	open: vi.fn<(path: string, flags: string) => Promise<unknown>>(),
	readdir: vi.fn().mockResolvedValue([]),
	link: vi.fn().mockResolvedValue(undefined),
	rm: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("node:fs/promises", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:fs/promises")>()),
	...fs,
}));

vi.mock("node:path", async (importOriginal) => {
	const path = await importOriginal<typeof import("node:path")>();
	return { ...path, ...path.win32 };
});

describe("Windows raw-event inbox creation", () => {
	let syncedDirectories: string[];

	beforeEach(() => {
		vi.clearAllMocks();
		syncedDirectories = [];
		fs.open.mockImplementation(async (path, flags) => {
			if (flags === "r") {
				const root = win32.parse(path).root;
				if (path === root && syncedDirectories.includes(root)) {
					throw new Error("Attempted to sync the filesystem root twice");
				}
				syncedDirectories.push(path);
			}
			return { writeFile: vi.fn(), sync: vi.fn(), close: vi.fn() };
		});
	});

	it.each([
		["drive-letter", "C:\\"],
		["UNC", "\\\\server\\share\\"],
	])("persists the first entry under a %s root", async (_kind, root) => {
		const firstCreated = win32.join(root, "new");
		const directory = win32.join(firstCreated, "inbox");
		fs.mkdir.mockResolvedValue(win32.toNamespacedPath(firstCreated));
		const inbox = new FileRawEventInbox({ directory, processEntry: async () => {} });

		try {
			await inbox.enqueue({ event_id: "first" });
			expect(syncedDirectories).toEqual([directory, firstCreated, root, directory]);
			expect(fs.link).toHaveBeenCalledOnce();
		} finally {
			await inbox.stop();
		}
	});

	it("persists an entry in an existing inbox without syncing ancestors", async () => {
		const directory = "C:\\existing\\inbox";
		fs.mkdir.mockResolvedValue(undefined);
		const inbox = new FileRawEventInbox({ directory, processEntry: async () => {} });

		try {
			await inbox.enqueue({ event_id: "next" });
			expect(syncedDirectories).toEqual([directory]);
			expect(fs.link).toHaveBeenCalledOnce();
		} finally {
			await inbox.stop();
		}
	});

	it("stops at the root if the path reported by mkdir is outside the inbox tree", async () => {
		fs.mkdir.mockResolvedValue("\\\\?\\D:\\unrelated");
		const inbox = new FileRawEventInbox({
			directory: "C:\\inbox",
			processEntry: async () => {},
		});

		await expect(inbox.enqueue({ event_id: "first" })).rejects.toThrow(
			"Raw-event inbox mkdir did not report an ancestor",
		);
		expect(syncedDirectories).toEqual(["C:\\inbox", "C:\\"]);
		expect(fs.link).not.toHaveBeenCalled();
	});
});
