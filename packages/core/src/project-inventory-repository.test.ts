import { expect, it } from "vitest";
import {
	projectRepositoryAddress,
	projectRepositoryIdentity,
	repositoryComparisonKey,
} from "./project-inventory-repository.js";

it.each([
	["SSH home path", "git@git.example:~/org/api.git"],
	["token path component", "https://git.example/glpat-fixturetoken/api.git"],
	["token userinfo", "https://fixture-token@git.example/org/api.git"],
	["file URL", "file:///home/dev/api.git"],
	["self-hosted absolute path", "git@git.example:/srv/git/x.git"],
	["query credential", "https://git.example/org/api.git?token=fixture"],
	["fragment credential", "https://git.example/org/api.git#token"],
	["long mixed segment", "https://git.example/org/Q7zTy19xW4vKpR82nL6sBcE3.git"],
	[
		"mixed segment with token punctuation",
		"ssh://git@git.example/Q7zTy19x_W4vKpR82n.L6sBcE3/api.git",
	],
	["long mixed namespace", "https://git.example/dJ47mPr35Qk29aZ8uL50cY6r/api.git"],
])("does not report %s", (_name, remote) => {
	expect(projectRepositoryAddress(remote)).toBeNull();
});

it.each([
	"https://git.example/org/my-very-long-descriptive-repository-name.git",
	"https://git.example/org/my-very-long-descriptive-repository-name-v2.10.git",
	"ssh://git@git.example:2222/data/private.git",
	"ssh://git@git.example/home/git/repositories/api.git",
])("retains supported Git address %s", (identity) => {
	const address = projectRepositoryAddress(identity);
	expect(address && projectRepositoryIdentity(address)).toBe(identity);
});

it.each([
	["ssh.github.com", "github.com"],
	["altssh.gitlab.com", "gitlab.com"],
	["altssh.bitbucket.org", "bitbucket.org"],
])("compares %s with %s without rewriting identities", (alternate, primary) => {
	const ssh = `ssh://git@${alternate}:443/org/repo.git`;
	const https = `https://${primary}/org/repo.git`;
	const a = projectRepositoryAddress(ssh);
	const b = projectRepositoryAddress(https);
	if (!a || !b) throw new Error("Invalid fixture address");
	expect(projectRepositoryIdentity(a)).toBe(ssh);
	expect(projectRepositoryIdentity(b)).toBe(https);
	expect(repositoryComparisonKey(a)).toBe(repositoryComparisonKey(b));
});
