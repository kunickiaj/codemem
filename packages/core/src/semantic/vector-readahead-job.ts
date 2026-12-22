/** Reads one share of the vector pages and discards them, so that the disk cache holds them. */
import { workerData } from "node:worker_threads";
import { openDeviceDatabase } from "../device-database-open.js";

const { path, reader, readers } = workerData as { path: string; reader: number; readers: number };
const db = openDeviceDatabase(path, { readonly: true, fileMustExist: true });
try {
	const chunkIds = db
		.prepare("SELECT chunk_id FROM memory_vectors_v1_chunks WHERE chunk_id % ? = ?")
		.pluck()
		.all(readers, reader);
	const vectors = db.prepare(
		"SELECT vectors FROM memory_vectors_v1_vector_chunks00 WHERE rowid = ?",
	);
	for (const id of chunkIds) vectors.get(id);

	// A search also compares each vector's model name, stored in the fourth metadata column.
	const names = "memory_vectors_v1_metadatatext03";
	const last = db.prepare(`SELECT max(_rowid_) FROM ${names}`).pluck().get() as number;
	const share = Math.ceil(last / readers);
	db.prepare(`SELECT sum(length(data)) FROM ${names} WHERE _rowid_ > ? AND _rowid_ <= ?`).get(
		reader * share,
		(reader + 1) * share,
	);
} finally {
	db.close();
}
