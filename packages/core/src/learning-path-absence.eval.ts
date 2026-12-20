import { execFileSync } from "node:child_process";
import { timestamp } from "./learning-candidate-ranking.js";
import { estimateTokens } from "./pack.js";

type Source = {
	id: number;
	rev: number;
	body_text: string;
	updated_at: string;
};

type Replay = {
	ordinary: string;
	tokenBudget: number;
	cutoff: string;
	source: Source;
	selected: { id: number; rev: number; rendered: string };
};

const assertion =
	/^(?:- )?((?:packages|scripts|docs)\/[\w./-]+\.(?:ts|tsx|js|mjs|md)) (?:currently )?(?:contains|exports|defines|implements|exists)\b/;

function visiblePaths({ source, selected, ordinary, cutoff }: Replay) {
	if (
		source.id !== selected.id ||
		source.rev !== selected.rev ||
		!(timestamp(source.updated_at) < timestamp(cutoff)) ||
		!selected.rendered.startsWith(`[${source.id}] `) ||
		!`\n${ordinary}\n`.includes(`\n${selected.rendered}\n`)
	)
		return [];
	const visible = new Set(selected.rendered.split("\n").slice(1));
	const paths = new Set<string>();
	for (const line of source.body_text.split("\n")) {
		const path = assertion.exec(line)?.[1];
		if (!path || !visible.has(line)) continue;
		if (path.split("/").some((part) => !part || part === "." || part === "..")) continue;
		paths.add(path);
	}
	return [...paths];
}

function mainTree(root: string, head: string) {
	if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) return;
	const git = (...args: string[]) =>
		execFileSync("git", ["--no-replace-objects", ...args], {
			cwd: root,
			timeout: 5000,
			maxBuffer: 16 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				PATH: process.env.PATH,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_ALLOW_PROTOCOL: "",
				GIT_NO_LAZY_FETCH: "1",
				GIT_TERMINAL_PROMPT: "0",
			},
		});
	const keys = git("config", "--local", "--no-includes", "--null", "--name-only", "--list")
		.toString()
		.split("\0");
	if (
		keys.some((key) =>
			/^(?:extensions\.partialclone|remote\..+\.(?:promisor|partialclonefilter))$/i.test(key),
		)
	)
		return;
	if (!git("rev-list", "--first-parent", "refs/heads/main").toString().split("\n").includes(head))
		return;
	const raw = new TextDecoder("utf-8", { fatal: true }).decode(
		git("ls-tree", "--full-tree", "-r", "-t", "-z", head),
	);
	if (raw && !raw.endsWith("\0")) return;
	const tree = new Map<string, string>();
	for (const entry of raw.split("\0").slice(0, -1)) {
		const tab = entry.indexOf("\t");
		if (tab < 0) return;
		tree.set(entry.slice(tab + 1), entry.slice(0, 6));
	}
	return tree;
}

// A link, gitlink or file at an intermediate component is not a traversable tree.
function absent(tree: Map<string, string>, path: string) {
	const parts = path.split("/");
	for (let i = 1; i < parts.length; i++) {
		const mode = tree.get(parts.slice(0, i).join("/"));
		if (mode && mode !== "040000") return false;
	}
	return !tree.has(path);
}

/** Offline only. The caller binds a trusted repository and historical main commit
 * to an authorized ordinary pack. Absence says nothing about a feature or rename. */
export function preparePathReplay(root: string, head: string) {
	let tree: ReturnType<typeof mainTree>;
	try {
		tree = mainTree(root, head);
	} catch {
		return null;
	}
	if (!tree) return null;
	const complete = tree;
	return (replay: Replay) => {
		const { ordinary, tokenBudget } = replay;
		if (!Number.isSafeInteger(tokenBudget) || estimateTokens(ordinary) > tokenBudget)
			throw new Error("Invalid replay budget");
		const paths = visiblePaths(replay).filter((path) => absent(complete, path));
		const notes = paths.map(
			(path) => `Checkout [${head.slice(0, 12)}]: ${path} is absent from committed main.`,
		);
		const text = [ordinary, ...notes].join("\n\n");
		if (estimateTokens(text) > tokenBudget) return { text: ordinary, paths: [] };
		return { text, paths };
	};
}
