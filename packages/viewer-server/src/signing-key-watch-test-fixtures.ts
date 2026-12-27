/**
 * Watches which keys directory each signing lookup is given. A sync path that drops the directory
 * falls back to the default one, so an install that sets `CODEMEM_KEYS_DIR` would send no
 * statements. Most paths rebuild an entry right before sending it, which signs it again, so what a
 * peer receives doesn't show a path that dropped it.
 */
import type * as WriterStatement from "../../core/src/writer-statement.js";

let withoutDirectory = 0;

export function watchSigningKeys(actual: typeof WriterStatement): typeof WriterStatement {
	const ownWriterStatement: typeof WriterStatement.ownWriterStatement = (db, keysDir, ...rest) => {
		if (keysDir === undefined) withoutDirectory += 1;
		return actual.ownWriterStatement(db, keysDir, ...rest);
	};
	return { ...actual, ownWriterStatement };
}

/** How many lookups since the last call had no directory. */
export function takeLookupsWithoutKeysDir(): number {
	const taken = withoutDirectory;
	withoutDirectory = 0;
	return taken;
}
