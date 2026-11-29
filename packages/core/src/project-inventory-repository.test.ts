import { expect, it } from "vitest";
import { projectRepositoryAddress } from "./project-inventory-repository.js";

it.each([
	["SSH home path", "git@git.example:~/org/api.git"],
	["token path component", "https://git.example/glpat-fixturetoken/api.git"],
	["token userinfo", "https://fixture-token@git.example/org/api.git"],
	["file URL", "file:///home/dev/api.git"],
	["self-hosted absolute path", "git@git.example:/srv/git/x.git"],
	["SSH URL home path", "ssh://git@git.example/home/api.git"],
	["query credential", "https://git.example/org/api.git?token=fixture"],
	["fragment credential", "https://git.example/org/api.git#token"],
])("does not report %s", (_name, remote) => {
	expect(projectRepositoryAddress(remote)).toBeNull();
});
