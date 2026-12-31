/** What orders two versions of a memory: revision, then time, then the device that wrote it. */
export type VersionClock = readonly [revision: number, time: string, writer: string];

/** How codemem writes times: with `Z`, and in its Python releases with `+00:00`. */
const OWN_FORMAT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|\+00:00)$/;
/** The names and offsets that the date parser reads as a zone. It skips what is in brackets. */
const ZONE = /(?<![a-z])(Z|UTC?|GMT|[ECMP][SD]T)(?![a-z])|\+\d|(\s|M|:\d{2}(\.\d+)?)-\d/i;
const namesZone = (time: string) => ZONE.test(time.replace(/\([^()]*\)/g, ""));
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The moment a time names, or null when it names none. An import could store any format. A time
 * without a zone counts as UTC, because every device has to read the same moment.
 */
function momentOf(time: string): Date | null {
	const zone = /T\d{2}:/.test(time) ? "Z" : " UTC";
	const moment = new Date(namesZone(time) || DATE.test(time) ? time : `${time}${zone}`);
	return Number.isNaN(moment.getTime()) ? null : moment;
}

/**
 * The time as codemem writes it. One in a format of its own stays exactly as it is, so that it sorts
 * as in every release. One that names no moment stays too.
 */
export function timeInOwnFormat(time: string): string {
	return OWN_FORMAT.test(time) ? time : (momentOf(time)?.toISOString() ?? time);
}

/**
 * Orders two versions, as every device does: the higher revision, then the later time, then the
 * writer. Times are always compared as text in codemem's own formats. Comparing some of them as
 * moments could put three versions in a circle, and then the order of arrival would decide.
 */
export function compareVersions(left: VersionClock, right: VersionClock): number {
	const [time, otherTime] = [left[1], right[1]];
	return (
		compare(left[0], right[0]) ||
		(time === otherTime ? 0 : compare(timeInOwnFormat(time), timeInOwnFormat(otherTime))) ||
		compare(left[2], right[2])
	);
}

function compare<T extends number | string>(left: T, right: T): number {
	if (left === right) return 0;
	return left > right ? 1 : -1;
}

/**
 * The revision, time and writer of a version, or null when one of them can't order versions. A peer
 * sent them, so any of them can be missing or have another type.
 */
export function readVersionClock(version: {
	clock_rev?: unknown;
	clock_updated_at?: unknown;
	clock_device_id?: unknown;
}): VersionClock | null {
	const { clock_rev: revision, clock_updated_at: time, clock_device_id: writer } = version;
	if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return null;
	if (typeof time !== "string" || !momentOf(time)) return null;
	if (typeof writer !== "string" || !writer.trim()) return null;
	return [revision, time, writer];
}
