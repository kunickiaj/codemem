import { describe, expect, it } from "vitest";
import {
	type CheckoutLocation,
	type SessionLocation,
	suggestProjects,
	type UnmatchedReason,
} from "./project-suggestions.js";

const SUITE = "https://example.test/acme/suite.git";
const SUITE_SSH = "git@example.test:acme/suite.git";
const PAYMENTS = "https://example.test/acme/payments.git";
/** Invented, in the shape of a real access token. */
const TOKEN = `ghp_${"synthetic1234".repeat(3)}`;

function checkout(root: string, identity: string): CheckoutLocation {
	return { root, repository: { identity } };
}

/** A session in a folder that still exists, with no repository recorded unless given. */
function session(
	sessionId: number,
	cwd: string | null,
	overrides: Partial<SessionLocation> = {},
): SessionLocation {
	return { sessionId, cwd, realCwd: cwd, recordedRepository: null, ...overrides };
}

function suggest(sessions: SessionLocation[], checkouts: CheckoutLocation[]) {
	return suggestProjects({ sessions, checkouts });
}

function sessionIds(entry: { evidence: Array<{ sessionId: number }> } | undefined) {
	return entry?.evidence.map(({ sessionId }) => sessionId);
}

describe("suggested Projects", () => {
	it("suggests one Project and no Component for sessions at the repository root", () => {
		const result = suggest(
			[
				session(1, "/work/suite", { recordedRepository: SUITE }),
				session(2, "/work/suite/", { recordedRepository: SUITE }),
			],
			[checkout("/work/suite", SUITE)],
		);

		expect(result).toEqual({
			projects: [
				{
					name: "suite",
					repositories: [SUITE],
					sharesName: false,
					evidence: [
						{ sessionId: 1, basis: "recorded", directory: "" },
						{ sessionId: 2, basis: "recorded", directory: "" },
					],
					components: [],
				},
			],
			unmatched: [],
		});
	});

	it("marks a repository found only in today's checkout as weaker evidence", () => {
		const [project] = suggest(
			[session(1, "/work/suite/docs")],
			[checkout("/work/suite", SUITE)],
		).projects;

		expect(project?.evidence).toEqual([
			{ sessionId: 1, basis: "current_checkout", directory: "docs" },
		]);
	});

	it("joins worktrees and spellings of one remote and shows every spelling", () => {
		const { projects } = suggest(
			[
				session(1, "/work/suite", { recordedRepository: SUITE_SSH }),
				session(2, "/elsewhere/feature/client"),
			],
			[checkout("/work/suite", SUITE), checkout("/elsewhere/feature", SUITE)],
		);

		expect(projects).toHaveLength(1);
		expect(projects[0]?.repositories).toEqual([SUITE_SSH, SUITE]);
		expect(projects[0]?.evidence.map(({ directory }) => directory)).toEqual(["", "client"]);
	});

	it("keeps repositories with the same name apart and flags the shared name", () => {
		const { projects } = suggest(
			[session(1, "/work/a"), session(2, "/work/b"), session(3, "/work/payments")],
			[
				checkout("/work/a", "https://example.test/acme/suite.git"),
				checkout("/work/b", "https://example.test/other-team/suite.git"),
				checkout("/work/payments", PAYMENTS),
			],
		);

		expect(projects.map(({ name, sharesName }) => [name, sharesName])).toEqual([
			["payments", false],
			["suite", true],
			["suite", true],
		]);
	});

	it("keeps two repositories without a remote apart even when their folders share a name", () => {
		const { projects } = suggest(
			[session(1, "/work/notes"), session(2, "/archive/notes")],
			[
				checkout("/work/notes", "/work/notes/.git"),
				checkout("/archive/notes", "/archive/notes/.git"),
			],
		);

		expect(projects.map(({ name, repositories }) => [name, repositories])).toEqual([
			["notes", ["/archive/notes/.git"]],
			["notes", ["/work/notes/.git"]],
		]);
	});
});

describe("which addresses are one repository", () => {
	const NINE = "https://example.test:9443/acme/suite.git";

	it("keeps different ports apart", () => {
		const { projects } = suggest(
			[session(1, "/work/a"), session(2, "/work/b")],
			[checkout("/work/a", SUITE), checkout("/work/b", NINE)],
		);

		expect(projects.map(({ repositories }) => repositories)).toEqual([[SUITE], [NINE]]);
	});

	it("notices that a folder now holds the other one", () => {
		const { unmatched } = suggest(
			[session(1, "/work/a", { recordedRepository: NINE })],
			[checkout("/work/a", SUITE)],
		);

		expect(unmatched).toEqual([{ sessionId: 1, reason: "repository_changed" }]);
	});

	it.each([
		["ssh://git@example.test:22/acme/suite.git", SUITE],
		["ssh://git@ssh.github.com:443/acme/suite.git", "https://github.com/acme/suite.git"],
	])("still joins %s with %s", (one, other) => {
		const { projects } = suggest(
			[session(1, "/work/a"), session(2, "/work/b")],
			[checkout("/work/a", one), checkout("/work/b", other)],
		);

		expect(projects).toHaveLength(1);
	});

	it.each([
		["a name that looks like a token", `acme/${TOKEN}.git`, `acme/${TOKEN}.git`],
		["a hash and a space", "acme/c# tools.git", "acme/c%23%20tools.git"],
	])("still joins SSH and HTTPS spellings of %s", (_label, sshPath, httpsPath) => {
		const { projects, unmatched } = suggest(
			[session(1, "/work/a", { recordedRepository: `git@example.test:${sshPath}` })],
			[checkout("/work/a", `https://example.test/${httpsPath}`)],
		);

		expect(unmatched).toEqual([]);
		expect(projects).toHaveLength(1);
		expect(JSON.stringify(projects)).not.toContain(TOKEN);
	});

	it.each([
		["SSH users", "alice@example.test:suite.git", "bob@example.test:suite.git"],
		["paths after a hash", "git@example.test:acme/a#1", "git@example.test:acme/a#2"],
		["absolute and relative paths", "git@example.test:/srv/suite", "git@example.test:srv/suite"],
	])("keeps different %s apart", (_label, one, other) => {
		const { projects } = suggest(
			[session(1, "/work/a"), session(2, "/work/b")],
			[checkout("/work/a", one), checkout("/work/b", other)],
		);

		expect(projects).toHaveLength(2);
	});

	it.each([
		["ssh://git@ssh.github.com/acme/suite.git", "ssh://git@ssh.github.com:22/acme/suite.git"],
		["git@ssh.github.com:acme/suite.git", "ssh://git@ssh.github.com:22/acme/suite.git"],
	])("reads %s without a port as port 22", (withoutPort, withPort) => {
		const { projects, unmatched } = suggest(
			[session(1, "/work/a", { recordedRepository: withoutPort })],
			[checkout("/work/a", withPort)],
		);

		expect(unmatched).toEqual([]);
		expect(projects).toHaveLength(1);
	});

	it("keeps an alternate SSH host without a port apart from the main host", () => {
		const { projects } = suggest(
			[session(1, "/work/a"), session(2, "/work/b")],
			[
				checkout("/work/a", "ssh://git@ssh.github.com/acme/suite.git"),
				checkout("/work/b", "https://github.com/acme/suite.git"),
			],
		);

		expect(projects).toHaveLength(2);
	});

	it("joins an alternate SSH host only on its own port", () => {
		const { projects } = suggest(
			[session(1, "/work/a"), session(2, "/work/b")],
			[
				checkout("/work/a", "ssh://git@ssh.github.com:443/acme/suite.git"),
				checkout("/work/b", "ssh://git@ssh.github.com:9443/acme/suite.git"),
			],
		);

		expect(projects).toHaveLength(2);
	});
});

describe("the evidence for a suggested Project", () => {
	it("uses the innermost checkout for a repository inside another", () => {
		const { projects } = suggest(
			[session(1, "/work/suite/vendor/payments/src")],
			[checkout("/work/suite", SUITE), checkout("/work/suite/vendor/payments", PAYMENTS)],
		);

		expect(projects.map(({ name }) => name)).toEqual(["payments"]);
		expect(projects[0]?.evidence[0]?.directory).toBe("src");
	});

	it("compares whole path segments", () => {
		const result = suggest([session(1, "/work/suite-tools")], [checkout("/work/suite", SUITE)]);

		expect(result.projects).toEqual([]);
	});

	it("keeps a deleted checkout's Project from its recorded remote, without a folder", () => {
		const { projects } = suggest(
			[1, 2].map((id) =>
				session(id, "/gone/suite/client", { realCwd: null, recordedRepository: SUITE }),
			),
			[],
		);

		expect(projects[0]?.name).toBe("suite");
		expect(projects[0]?.evidence[0]).toEqual({ sessionId: 1, basis: "recorded", directory: null });
		expect(projects[0]?.components).toEqual([]);
	});
});

describe("reading and naming a repository", () => {
	it("removes credentials from the repositories it shows", () => {
		const { projects } = suggest(
			[
				session(1, null, {
					recordedRepository: "https://deploy:invented-pass@example.test/acme/suite.git",
				}),
			],
			[],
		);

		expect(JSON.stringify(projects)).not.toMatch(/deploy|invented-pass/u);
	});

	it.each([
		["a token as its last part", `https://example.test/acme/${TOKEN}.git`],
		["no path", "https://git.example.test/"],
	])("leaves out the name of a repository whose address has %s", (_label, identity) => {
		// Inside another repository, so that dropping it would give its session to the outer one.
		const { projects } = suggest(
			[session(1, "/work/suite/child/src"), session(2, "/work/other")],
			[
				checkout("/work/suite", SUITE),
				checkout("/work/suite/child", identity),
				checkout("/work/other", "https://other.example.test/"),
			],
		);

		expect(projects.map(({ name, sharesName }) => [name, sharesName])).toEqual([
			[null, false],
			[null, false],
		]);
		expect(JSON.stringify(projects)).not.toContain(TOKEN);
	});

	it("keeps git directories apart when only a trailing space differs", () => {
		const { projects } = suggest(
			[session(1, "/work/a"), session(2, "/work/b")],
			[checkout("/work/a", "/srv/git/meta"), checkout("/work/b", "/srv/git/meta ")],
		);

		expect(projects).toHaveLength(2);
	});

	it("keeps literal backslashes and spaces in folder names apart from separators", () => {
		const { projects } = suggest(
			[
				session(1, "/work/suite\\tools"),
				session(2, "/work/suite/tools"),
				session(3, "/work/suite "),
			],
			[
				checkout("/work/suite\\tools", "/work/suite\\tools/.git"),
				checkout("/work/suite/tools", "/work/suite/tools/.git"),
				checkout("/work/suite", SUITE),
			],
		);

		expect(projects.map(({ repositories }) => repositories)).toEqual([
			["/work/suite/tools/.git"],
			["/work/suite\\tools/.git"],
		]);
	});

	it.each([
		["a Windows path", "C:\\work\\suite", "C:\\work\\suite\\client", "C:/work/suite/.git"],
		["a file remote", "/work/suite", "/work/suite/client", "file:///srv/git/suite.git"],
		["another SSH user", "/work/suite", "/work/suite/client", "deploy@example.test:acme/suite.git"],
	])("reads %s", (_label, root, cwd, identity) => {
		const { projects } = suggest(
			[session(1, cwd, { recordedRepository: identity })],
			[checkout(root, identity)],
		);

		expect(projects[0]).toMatchObject({
			name: "suite",
			evidence: [{ sessionId: 1, basis: "recorded", directory: "client" }],
		});
	});

	it("gives one name to equivalent spellings whichever comes first", () => {
		const spellings = [
			"git@example.test:acme/c# tools.git",
			"https://example.test/acme/c%23%20tools.git",
		];
		const oneRoot = spellings.map((identity) => checkout("/work/a", identity));
		const twoRoots = spellings.map((identity, index) => checkout(`/work/${index}`, identity));
		const names = (sessions: SessionLocation[], checkouts: CheckoutLocation[]) =>
			suggest(sessions, checkouts).projects.map(({ name }) => name);

		const one = [session(1, "/work/a")];
		expect(names(one, oneRoot)).toEqual(names(one, oneRoot.toReversed()));
		// Here the first session's own checkout decides, so swap the sessions.
		expect(names([session(1, "/work/0"), session(2, "/work/1")], twoRoots)).toEqual(
			names([session(1, "/work/1"), session(2, "/work/0")], twoRoots),
		);
	});

	it("does not depend on input order and leaves the input unchanged", () => {
		const sessions = [
			session(1, "/work/suite/client"),
			session(2, "/work/payments"),
			session(3, "/work/suite/client/src"),
			session(4, "/work/suite/client"),
			session(5, "/nowhere"),
		];
		const checkouts = [checkout("/work/suite", SUITE), checkout("/work/payments", PAYMENTS)];
		const before = structuredClone({ sessions, checkouts });

		expect(suggest(sessions.toReversed(), checkouts.toReversed())).toEqual(
			suggest(sessions, checkouts),
		);
		expect({ sessions, checkouts }).toEqual(before);
	});
});

describe("suggested Components", () => {
	const checkouts = [checkout("/work/suite", SUITE)];

	it("suggests a folder only once two sessions started in it", () => {
		const sessions = [session(1, "/work/suite/client"), session(2, "/work/suite/server")];
		expect(suggest(sessions, checkouts).projects[0]?.components).toEqual([]);

		const [component, ...others] =
			suggest([...sessions, session(3, "/work/suite/client")], checkouts).projects[0]?.components ??
			[];
		expect(others).toEqual([]);
		expect(component).toMatchObject({ name: "client", directory: "client" });
		expect(sessionIds(component)).toEqual([1, 3]);
	});

	it("counts each session for its innermost suggested folder", () => {
		const { projects } = suggest(
			[
				session(1, "/work/suite/shop"),
				session(2, "/work/suite/shop"),
				session(3, "/work/suite/shop/client"),
				session(4, "/work/suite/shop/client"),
				session(5, "/work/suite/shop/client/src"),
				session(6, "/work/suite/shop/server"),
				session(7, "/work/suite/shopping"),
			],
			checkouts,
		);

		expect(projects[0]?.components.map((entry) => [entry.directory, sessionIds(entry)])).toEqual([
			["shop", [1, 2, 6]],
			["shop/client", [3, 4, 5]],
		]);
	});

	it("handles many suggested folders within the test's time limit", () => {
		// Comparing every session with every folder for each folder takes far longer than the limit.
		const folders = Array.from({ length: 2000 }, (_, index) => `/work/suite/part-${index}`);
		const sessions = folders.flatMap((folder, index) => [
			session(2 * index, folder),
			session(2 * index + 1, folder),
		]);

		const components = suggest(sessions, checkouts).projects[0]?.components;

		expect(components).toHaveLength(2000);
		expect(components?.every((component) => component.evidence.length === 2)).toBe(true);
	});

	it("joins the same folder in different worktrees", () => {
		const { projects } = suggest(
			[session(1, "/work/suite/client"), session(2, "/elsewhere/feature/client")],
			[...checkouts, checkout("/elsewhere/feature", SUITE)],
		);

		expect(projects[0]?.components.map(sessionIds)).toEqual([[1, 2]]);
	});
});

describe("sessions that suggest nothing", () => {
	const checkouts = [checkout("/work/suite", SUITE), checkout("/work/payments", PAYMENTS)];
	const cases: Array<[string, SessionLocation, UnmatchedReason]> = [
		["has no folder", session(1, null), "no_folder"],
		["has a relative folder", session(1, "suite"), "no_folder"],
		[
			// The checkout there today may have been created after the session's folder was deleted.
			"has a missing folder and no recorded repository",
			session(1, "/work/suite/old", { realCwd: null }),
			"folder_missing",
		],
		["ran outside every repository", session(1, "/work"), "no_repository"],
		[
			"recorded a git error instead of a repository",
			session(1, "/work", { recordedRepository: "fatal: not a git repository" }),
			"no_repository",
		],
		[
			"followed a symlink into another repository",
			session(1, "/work/suite/linked", { realCwd: "/work/payments/src" }),
			"outside_repository",
		],
		[
			"followed a symlink out of its repository",
			session(1, "/work/suite/linked", { realCwd: "/private", recordedRepository: SUITE }),
			"outside_repository",
		],
		[
			"ran in a folder that now holds another repository",
			session(1, "/work/suite", { recordedRepository: PAYMENTS }),
			"repository_changed",
		],
	];

	it.each(cases)("reports a session that %s", (_label, input, reason) => {
		expect(suggest([input], checkouts)).toEqual({
			projects: [],
			unmatched: [{ sessionId: 1, reason }],
		});
	});

	it("reports a folder beside the repository whose name has a backslash as outside it", () => {
		const input = session(1, "/work/suite/link", { realCwd: "/work/suite\\outside" });

		expect(suggest([input], checkouts).unmatched).toEqual([
			{ sessionId: 1, reason: "outside_repository" },
		]);
	});

	it("reports a checkout listed with two repositories, or with none, as unclear", () => {
		const twice = [checkout("/work/suite", SUITE), checkout("/work/suite/", PAYMENTS)];
		const unclear = {
			projects: [],
			unmatched: [{ sessionId: 1, reason: "unclear_repository" }],
		};

		expect(suggest([session(1, "/work/suite/client")], twice)).toEqual(unclear);
		expect(suggest([session(1, "/work/suite/client")], twice.toReversed())).toEqual(unclear);
		expect(
			suggest([session(1, "/work/suite/child")], [...checkouts, checkout("/work/suite/child", "")]),
		).toEqual(unclear);
	});

	it("follows a symlink that leads into a repository from outside", () => {
		const { projects } = suggest(
			[session(1, "/shortcut", { realCwd: "/work/suite/client" })],
			checkouts,
		);

		expect(projects[0]?.evidence[0]?.directory).toBe("client");
	});
});
