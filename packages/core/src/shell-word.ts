/** Quotes a word for a POSIX or fish shell when it holds anything beyond plain path characters. */
export const shellWord = (value: string): string =>
	/^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
