/**
 * The browser on an invited person's device. Opens a sign-in link, submits the first form of each
 * page, chooses `--email` at the made-up Google, and follows each redirect, until a page asks for
 * nothing more. Prints what the pages said, without the codes in their forms and links.
 */
import { get } from "node:http";

const GOOGLE = "https://accounts.google.com";
const ACCOUNTS = "http://coordinator:7349";

function arg(name: string): string {
	const value = process.argv[process.argv.indexOf(`--${name}`) + 1];
	if (!process.argv.includes(`--${name}`) || !value) throw new Error(`--${name} is required`);
	return value;
}

const unescape = (html: string) =>
	html
		.replace(/&(quot|#39|lt|gt);/gu, (_, name) => ({ quot: '"', "#39": "'", lt: "<", gt: ">" })[name as string] ?? "")
		.replaceAll("&amp;", "&");
const textOf = (html: string) =>
	unescape(html.replace(/<(style|script)[\s\S]*?<\/\1>/gu, "").replace(/<[^>]*>/gu, " "))
		.replace(/\s+/gu, " ")
		.trim();

const cookies = new Map<string, string>();

/** codemem's own receiver on this device, which answers a plain request and not `fetch`. */
function openLocal(url: string): Promise<{ status: number; html: string }> {
	return new Promise((resolve, reject) => {
		get(url, (response) => {
			let html = "";
			response.setEncoding("utf8");
			response.on("data", (chunk) => {
				html += chunk;
			});
			response.on("end", () => resolve({ status: response.statusCode ?? 0, html }));
		}).on("error", reject);
	});
}

async function open(url: string, form?: URLSearchParams): Promise<{ status: number; html: string }> {
	if (new URL(url).hostname === "127.0.0.1") return openLocal(url);
	const response = await fetch(url, {
		method: form ? "POST" : "GET",
		redirect: "manual",
		headers: {
			cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
			...(form ? { origin: new URL(url).origin } : {}),
		},
		body: form,
	});
	for (const cookie of response.headers.getSetCookie()) {
		const [, name = "", value = ""] = /^([^=]+)=([^;]*)/u.exec(cookie) ?? [];
		if (cookie.includes("Max-Age=0;")) cookies.delete(name);
		else cookies.set(name, value);
	}
	return { status: response.status, html: await response.text() };
}

async function chooseAccount(page: string): Promise<string> {
	const query = new URLSearchParams({ page, sub: arg("sub"), email: arg("email") });
	return (await fetch(`${ACCOUNTS}/?${query}`)).text();
}

type Step = [url: string, form?: URLSearchParams];

/** What the page does next by itself, or with its first button. */
async function following(html: string, url: string): Promise<Step | null> {
	const refresh = /http-equiv="refresh" content="0;url=([^"]+)"/u.exec(html)?.[1];
	if (refresh) {
		const next = unescape(refresh);
		return [next.startsWith(`${GOOGLE}/`) ? await chooseAccount(next) : next];
	}
	const [, action, fields = ""] = /<form method="post" action="([^"]+)">([\s\S]*?)<\/form>/u.exec(html) ?? [];
	if (!action) return null;
	const values = [...fields.matchAll(/name="([^"]+)" value="([^"]*)"/gu)];
	return [
		new URL(unescape(action), url).href,
		new URLSearchParams(values.map(([, name = "", value = ""]) => [name, unescape(value)])),
	];
}

const pages: Array<{ status: number; text: string }> = [];
let next: Step | null = [arg("url")];
while (next && pages.length < 10) {
	const [url, form]: Step = next;
	const { status, html } = await open(url, form);
	pages.push({ status, text: textOf(html) });
	next = status === 200 ? await following(html, url) : null;
}
console.log(JSON.stringify(pages));
