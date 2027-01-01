/*
 * For a suite of today's sync between group devices, which they use while the exchange is off. With
 * it on, `/v1` refuses them. Import it first, so that nothing has read the switch before.
 */
import { vi } from "vitest";

vi.mock("./exchange-switch.js", () => ({ SYNC_EXCHANGE_AVAILABLE: false }));
