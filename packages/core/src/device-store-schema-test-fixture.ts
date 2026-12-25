import type { Database } from "better-sqlite3";

export function readDeviceSchema(db: Database): Map<string, string> {
	const definitions = db
		.prepare(
			`SELECT type, name, sql FROM main.sqlite_schema
			 WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'
			 AND name NOT IN (
			   SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'shadow'
			 )
			 ORDER BY type, name`,
		)
		.all() as Array<{ type: string; name: string; sql: string }>;
	return new Map(
		definitions.map(({ type, name, sql }) => [`${type} ${name}`, JSON.stringify(sql)]),
	);
}

export function describeDeviceSchemaDifferences(
	fresh: ReadonlyMap<string, string>,
	upgraded: ReadonlyMap<string, string>,
): string {
	const names = [...new Set([...fresh.keys(), ...upgraded.keys()])].sort();
	return names
		.flatMap((name) => {
			const a = fresh.get(name);
			const b = upgraded.get(name);
			if (a === b) return [];
			const lines: string[] = [];
			if (a !== undefined) lines.push(`fresh ${name} ${a}`);
			if (b !== undefined) lines.push(`upgraded ${name} ${b}`);
			return lines;
		})
		.join("\n");
}
