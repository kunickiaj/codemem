import { expect, it } from "vitest";
import { shownCommand } from "./shown-command.js";

it("shows a command with the paths of this one", () => {
	expect(
		shownCommand(["team", "exclude", "team a", "phone"], {
			db: "/data/a.sqlite",
			keysDir: "/keys",
		}),
	).toBe(
		"codemem coordinator team exclude 'team a' phone --db-path /data/a.sqlite --keys-dir /keys",
	);
});

it.each(["it's", "a\\b", "a\u001bb", "a\u009bb", "a\u2028b", "a\u200bb"])(
	"shows no command with %j, which can't be copied",
	(id) => {
		expect(shownCommand(["domain", "access", id], {})).toBeNull();
	},
);
