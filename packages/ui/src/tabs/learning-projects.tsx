import { useMemo, useState } from "preact/hooks";
import { AutocompleteInput } from "../components/primitives/autocomplete-input";
import { requestLearning } from "../lib/api/account";

// Keep each batch below the account route's 8 KiB JSON limit, including escaped paths.
function* batches(projects: Map<string, string>) {
	const encoder = new TextEncoder();
	let batch: string[] = [];
	let bytes = 0;
	for (const identity of projects.keys()) {
		const length = encoder.encode(JSON.stringify(identity)).length + 1;
		if (length > 8100) continue;
		if (batch.length && (batch.length === 32 || bytes + length > 8100)) {
			yield batch;
			batch = [];
			bytes = 0;
		}
		batch.push(identity);
		bytes += length;
	}
	if (batch.length) yield batch;
}

export async function learningActivity(projects: Map<string, string>, signal: AbortSignal) {
	const active = new Set<string>();
	try {
		for (const repositories of batches(projects)) {
			signal.throwIfAborted();
			const result = await requestLearning(
				{ operation: { kind: "projectActivity", repositories } },
				signal,
			);
			if (
				!result ||
				typeof result !== "object" ||
				!("active" in result) ||
				!Array.isArray(result.active)
			)
				return null;
			for (const identity of result.active) {
				if (!repositories.includes(identity)) return null;
				active.add(identity);
			}
		}
		return active;
	} catch {
		signal.throwIfAborted();
		return null;
	}
}

function shorten(text: string) {
	if (text.length <= 44) return text;
	return `${text.slice(0, 21)}…${text.slice(-19)}`;
}

function projectNames(projects: Map<string, string>) {
	const names = new Map<string, string>();
	const duplicates = new Set<string>();
	const seen = new Set<string>();
	for (const [identity, label] of projects) {
		const path = label
			.replace(/\\/g, "/")
			.replace(/\/?\.git\/?$/, "")
			.replace(/\/$/, "");
		const name = shorten(path.split("/").at(-1) || label);
		if (seen.has(name)) duplicates.add(name);
		seen.add(name);
		names.set(identity, name);
	}
	const used = new Set(names.values());
	for (const [identity, name] of names) {
		if (!duplicates.has(name)) continue;
		const base = `${name} · ${shorten(identity.replace(/\/?\.git$/, ""))}`;
		let display = base;
		let index = 1;
		while (used.has(display)) display = `${base} (${++index})`;
		used.add(display);
		names.set(identity, display);
	}
	return names;
}

type Props = {
	projects: Map<string, string>;
	active: Set<string> | null;
	selected: string;
	choose: (identity: string) => void;
};

export function LearningProjects({ projects, active, selected, choose }: Props) {
	const [query, setQuery] = useState("");
	const [all, setAll] = useState(false);
	const search = query.trim().toLowerCase();
	const names = useMemo(() => projectNames(projects), [projects]);
	const matches = [...projects].filter(([identity, label]) => {
		if (!all && !active?.has(identity)) return false;
		return `${label} ${identity}`.toLowerCase().includes(search);
	});
	const choices = new Map(matches.map(([identity]) => [names.get(identity) ?? identity, identity]));
	return (
		<div className="learning-picker">
			<div className="learning-channel-options">
				<AutocompleteInput
					type="search"
					aria-label="Search projects"
					placeholder={names.get(selected) ?? "Search projects"}
					value={query}
					onValueChange={setQuery}
					suggestions={[...choices.keys()]}
					onPickFiltered={(name) => {
						const identity = choices.get(name);
						if (!identity) return;
						setQuery("");
						choose(identity);
					}}
				/>
				<label>
					<input
						className="cm-checkbox"
						type="checkbox"
						checked={all}
						onChange={(event) => setAll(event.currentTarget.checked)}
					/>
					Show all projects
				</label>
			</div>
			{!all && active === null && (
				<p role="status">Couldn’t check learning activity. Select Show all projects to browse.</p>
			)}
			{!all && active?.size === 0 && projects.size > 0 && (
				<p>No projects have lessons or comparisons yet. Select Show all projects to browse.</p>
			)}
			{search && !matches.length && (all || !!active?.size) && (
				<p role="status">No matching projects.</p>
			)}
			{selected && names.has(selected) && (
				<h4 title={selected}>Lessons for {names.get(selected)}</h4>
			)}
		</div>
	);
}
