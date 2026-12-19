export const nodePinFiles = [".nvmrc", ".node-version"] as const;

// A committed pin says nothing about the runtime in a particular session.
export function nodePin(file: string, text: string) {
	if (!nodePinFiles.some((name) => name === file)) return;
	const version = /^v?((?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2})(?:\r?\n)?$/.exec(text)?.[1];
	if (version) return { subject: file, body: `${file} pins Node.js to ${version}.` };
}

export function nodePinStatement(body: string) {
	const match = /^(\S+) pins Node\.js to (\S+)\.$/.exec(body);
	if (!match?.[1] || !match[2]) return;
	const pin = nodePin(match[1], match[2]);
	if (pin?.body === body) return pin;
}
