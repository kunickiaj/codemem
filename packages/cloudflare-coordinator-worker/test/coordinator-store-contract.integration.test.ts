import { env } from "cloudflare:workers";
import {
	coordinatorStoreContractRowEdits,
	runCoordinatorStoreContract,
} from "../../core/src/coordinator-store-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";
import { coordinatorDatabaseReset } from "./empty-coordinator-database.js";

// The contract every coordinator store meets, on local D1 with the schema the migrations
// build. Core runs the same contract on SQLite behind a stand-in for the D1 binding.
const db = env.COORDINATOR_DB;
const reset = await coordinatorDatabaseReset(db);

runCoordinatorStoreContract("native D1", async () => {
	// Each contract test starts from a database with no groups.
	await reset();
	return {
		store: new D1CoordinatorStore(db),
		...coordinatorStoreContractRowEdits((sql, ...values) =>
			db
				.prepare(sql)
				.bind(...values)
				.run(),
		),
		cleanup: () => {},
	};
});
