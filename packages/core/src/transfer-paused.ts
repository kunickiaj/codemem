/** A transfer of a scope waits: something it depends on isn't confirmed. Nothing was changed. */
export class TransferPausedError extends Error {
	constructor(readonly scopeId: string) {
		super("transfer_paused");
		this.name = "TransferPausedError";
	}
}
