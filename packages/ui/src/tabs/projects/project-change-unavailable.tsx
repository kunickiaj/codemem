import { render } from "preact";
import { DialogCloseButton } from "../../components/primitives/dialog-close-button";
import { RadixDialog, RadixDialogTitle } from "../../components/primitives/radix-dialog";

interface UnavailableChange {
	reason: string;
	title: string;
	/** The control that asked, which takes focus back when the explanation closes. */
	trigger: HTMLElement;
}

/**
 * Explains why a Project's memories can't change to another name. `projectName` is null for a
 * Project the page hasn't loaded.
 */
export function explainProjectChangeUnavailable(
	projectName: string | null,
	trigger: HTMLElement,
): void {
	explain({
		reason: `codemem can't confirm that the same devices would keep receiving the memories in ${projectName ?? "this Project"} under another Project name. No memories changed.`,
		title: "Project change unavailable",
		trigger,
	});
}

/** Explains why a Project's folders can't be given a Space, change it or lose it. */
export function explainSpaceChangeUnavailable(projectName: string, trigger: HTMLElement): void {
	explain({
		reason: `codemem can't confirm that the same devices would keep receiving the memories in ${projectName} if its Space changed. You can't assign, change or remove its Space here. No memories changed.`,
		title: "Space change unavailable",
		trigger,
	});
}

/** Explains why no one can be invited to specific Projects. Opened by every control that did so. */
export function explainProjectSharesPaused(trigger: HTMLElement): void {
	explain({
		reason:
			"codemem can't confirm yet that these invitations share a Project's memories only with the devices you reviewed. In this version you can't create one, and ones already sent can't be accepted or finished. Projects you already share keep syncing. A Team invitation still works, but it shares every Project the Team has.",
		title: "Invitations to specific Projects are paused",
		trigger,
	});
}

/** Sends no request, because a server from an earlier version would make the change. */
function explain({ reason, title, trigger }: UnavailableChange): void {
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
					<RadixDialogTitle id="projectChangeTitle">{title}</RadixDialogTitle>
					<DialogCloseButton ariaLabel="Close explanation" onClick={close} />
				</div>
				<div className="modal-body" id="projectChangeReason">
					{reason}
				</div>
			</div>
		</RadixDialog>,
		mount,
	);
}
