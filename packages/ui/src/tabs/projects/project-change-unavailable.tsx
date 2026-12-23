import { render } from "preact";
import { DialogCloseButton } from "../../components/primitives/dialog-close-button";
import { RadixDialog, RadixDialogTitle } from "../../components/primitives/radix-dialog";

/**
 * Explains why a Project's memories can't change to another name, then returns focus to `trigger`.
 * `projectName` is null for a Project the page hasn't loaded.
 * Sends no request, because a server from an earlier version would make the change.
 */
export function explainProjectChangeUnavailable(
	projectName: string | null,
	trigger: HTMLElement,
): void {
	// Its own mount: Sharing review opens it for a Project that the inventory may not list.
	const mount = document.createElement("div");
	document.body.append(mount);
	const close = () => {
		render(null, mount);
		mount.remove();
	};
	render(
		<RadixDialog
			ariaDescribedby="projectChangeReason"
			ariaLabelledby="projectChangeTitle"
			contentClassName="modal"
			contentId="projectChangeDialog"
			onCloseAutoFocus={(event) => {
				event.preventDefault();
				trigger.focus();
			}}
			onOpenChange={(open) => {
				if (!open) close();
			}}
			open
			overlayClassName="modal-backdrop"
			overlayId="projectChangeBackdrop"
		>
			<div className="modal-card">
				<div className="modal-header">
					<RadixDialogTitle id="projectChangeTitle">Project change unavailable</RadixDialogTitle>
					<DialogCloseButton ariaLabel="Close explanation" onClick={close} />
				</div>
				<div className="modal-body" id="projectChangeReason">
					{`codemem can't confirm that the same devices would keep receiving the memories in ${projectName ?? "this Project"} under another Project name. No memories changed.`}
				</div>
			</div>
		</RadixDialog>,
		mount,
	);
}
