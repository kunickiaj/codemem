// One synthetic device in its own process. project-move-recipients.test.ts bundles this script
// and starts the bundle under `node --import <test-process-isolation.ts>`. It reads the device and its steps from
// stdin, reopens that device's store from disk, and writes one report for each `report` step.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type DeviceSpec,
	openDevice,
	runSteps,
	type Step,
} from "./project-move-recipients-test-fixtures.js";

const { spec, steps } = JSON.parse(readFileSync(0, "utf8")) as { spec: DeviceSpec; steps: Step[] };
process.env.CODEMEM_CONFIG = join(spec.dir, "config.json");
const device = await openDevice(spec);
try {
	process.stdout.write(JSON.stringify(await runSteps(device, steps)));
} finally {
	device.store.close();
}
