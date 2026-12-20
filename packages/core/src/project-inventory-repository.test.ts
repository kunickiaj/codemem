import { expect, it } from "vitest";
import {
	displayProjectRemote,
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
	["GitHub token prefix", "https://git.example/org/ghp_example123.git"],
	["GitLab token prefix", "https://git.example/org/glpat-example123.git"],
	["long hex string", "https://git.example/org/0123456789abcdef0123456789abcdef01234567.git"],
	["base64-like segment", "https://git.example/org/QWxhZGRpbjpvcGVuU2VzYW1lIyEyMzQ=.git"],
])("does not report %s", (_name, remote) => {
	expect(projectRepositoryAddress(remote)).toBeNull();
});

it.each([
	"git@git.example:org/api.git",
	"https://git.example/org/my-very-long-descriptive-repository-name.git",
	"https://git.example/org/my-very-long-descriptive-repository-name-v2.10.git",
	"ssh://git@git.example:2222/data/private.git",
	"ssh://git@git.example/home/git/repositories/api.git",
	"https://git.example/org/vue3-vite-typescript-starter.git",
	"https://git.example/org/k8s-operator-controller-runtime.git",
	"https://git.example/org/react-native-web3-wallet-app.git",
	"https://git.example/org/python3-data-pipeline-2024.git",
	"https://git.example/org/terraform-aws-s3-bucket-module.git",
	"https://git.example/org/oauth2-proxy-helm-chart-values.git",
])("retains supported Git address %s", (identity) => {
	const address = projectRepositoryAddress(identity);
	expect(address && projectRepositoryIdentity(address)).toBe(identity);
	expect(displayProjectRemote(identity)).toBe(identity);
});

it.each([
	["ssh://git:fixture@git.example/org/api.git", "ssh://git.example/org/api.git"],
	["fixture@git.example:org/api.git", "git.example:org/api.git"],
])("omits sensitive userinfo from the displayed Git remote", (address, expected) => {
	expect(displayProjectRemote(address)).toBe(expected);
});

it.each([
	"/private/var/folders/x1/k4mq9zt52wr7d81hbn3cf6t00000gn/T/opencode/test-flakes",
	"/Users/dev/.local/share/opencode/worktree/0123456789abcdef0123456789abcdef/feature",
	"C:\\Users\\dev\\AppData\\Local\\Temp\\Q7zTy19xW4vKpR82nL6sBcE3\\api",
])("shows the local folder path %s in full", (path) => {
	expect(displayProjectRemote(path)).toBe(path);
});

it("hides a local folder name that holds control characters", () => {
	expect(displayProjectRemote("/Users/dev/a\u202Eb/api")).toBe("/Users/dev/[redacted]/api");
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
