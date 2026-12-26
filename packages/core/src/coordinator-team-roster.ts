interface TeamRosterChoice {
	deviceId: string;
	ownershipBindingId: string;
	keyFingerprint: string;
	decision: "included" | "excluded";
}

export interface TeamRosterContents {
	deviceMode: "person_all_devices" | "reviewed_allowlist";
	memberIdentityIds: readonly string[];
	deviceChoices: readonly TeamRosterChoice[];
}

export interface TeamRosterHeader {
	teamId: string;
	revision: number;
	deviceMode: TeamRosterContents["deviceMode"];
	adoptedByDeviceId: string;
	adoptedAt: string;
}
