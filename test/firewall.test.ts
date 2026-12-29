import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadUrl } from "../src/fetch.js";
import { probeFirewall } from "../src/firewall.js";
import { checkFirewall } from "../src/rules/firewall.js";
import type { FirewallResult, SiteFile } from "../src/types.js";

const ALL = [
  "OAI-SearchBot", "Claude-SearchBot", "PerplexityBot", "GPTBot", "ClaudeBot",
  "ChatGPT-User", "Claude-User", "Perplexity-User",
];
const HTML = { "content-type": "text/html" };
const PAGE = `<title>Real page</title><p>${"Words. ".repeat(100)}</p>`;

let base = "";
let respond: (name: string | undefined, res: ServerResponse, count: number) => void;
let robotsText = "";
let requests: (string | undefined)[] = [];
let active = 0;
let overlapped = false;

const server = createServer((req: IncomingMessage, res) => {
  if (req.url === "/robots.txt") {
    return res.writeHead(200, { "content-type": "text/plain" }).end(robotsText);
  }
  if (req.url !== "/page") return res.writeHead(404).end();
  overlapped ||= active > 0;
  active++;
  res.on("close", () => active--);
  const name = ALL.find((n) => req.headers["user-agent"]?.includes(`${n}/`));
  requests.push(name);
  respond(name, res, requests.length);
});
const ok = (res: ServerResponse, html = PAGE) => res.writeHead(200, HTML).end(html);
const refuse = (res: ServerResponse, status = 403) => res.writeHead(status, HTML).end("No");

before(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  respond = (_name, res) => ok(res);
  robotsText = "";
  requests = [];
  overlapped = false;
});

async function probe(robots: SiteFile = { state: "missing" }, options = {}) {
  const source = await loadUrl(`${base}/page`);
  return probeFirewall({ ...source, url: source.url! }, robots, options, 0);
}
const checked = (changes: Partial<FirewallResult> = {}) => ({
  state: "checked", same: ALL, refused: [], different: [], unclear: [], ...changes,
});
const without = (...names: string[]) => ALL.filter((name) => !names.includes(name));

test("firewall: no difference is reported as no block seen", async () => {
  assert.deepEqual(await probe(), checked());
  // The page itself, then one request for each name.
  assert.deepEqual(requests, [undefined, ...ALL]);
  assert.equal(overlapped, false);
});

for (const status of [401, 403]) {
  test(`firewall: a repeated ${status} is a possible block`, async () => {
    respond = (name, res) =>
      name === "GPTBot" || name === "ClaudeBot" ? refuse(res, status) : ok(res);
    assert.deepEqual(
      await probe(),
      checked({ same: without("GPTBot", "ClaudeBot"), refused: ["GPTBot", "ClaudeBot"] }),
    );
  });
}

test("firewall: blocking every name sends no more than 26 extra requests", async () => {
  respond = (name, res) => (name ? refuse(res) : ok(res));
  assert.deepEqual(await probe(), checked({ same: [], refused: ALL }));
  assert.equal(requests.length - 1, 26);
});

test("firewall: a challenge page with HTTP 200 is noticed", async () => {
  respond = (name, res) =>
    ok(res, name === "GPTBot" ? "<title>Just a moment...</title>" : PAGE);
  assert.deepEqual(
    await probe(),
    checked({ same: without("GPTBot"), different: ["GPTBot"] }),
  );
});

test("firewall: a new title or a shorter page alone is not a challenge", async () => {
  respond = (name, res) =>
    ok(
      res,
      name === "GPTBot" ? PAGE.replace("Real", "Other")
        : name === "ClaudeBot" ? "<title>Real page</title>"
        : PAGE,
    );
  assert.deepEqual(await probe(), checked());
});

test("firewall: rate limiting is not reported as a block", async () => {
  respond = (_name, res, count) => (count > 4 ? refuse(res) : ok(res));
  assert.equal((await probe()).state, "inconclusive");
});

test("firewall: a refusal that does not repeat is inconclusive", async () => {
  let refused = false;
  respond = (name, res) => {
    if (name !== "GPTBot" || refused) return ok(res);
    refused = true;
    refuse(res);
  };
  assert.equal((await probe()).state, "inconclusive");
});

test("firewall: HTTP 429 stops the check", async () => {
  respond = (name, res) => (name === "PerplexityBot" ? refuse(res, 429) : ok(res));
  assert.equal((await probe()).state, "inconclusive");
  assert.equal(requests.at(-1), "PerplexityBot");
});

test("firewall: server errors and timeouts are inconclusive for that name", async () => {
  respond = (name, res) => {
    if (name === "GPTBot") return refuse(res, 503);
    if (name === "ClaudeBot") return; // Never answers.
    ok(res);
  };
  assert.deepEqual(
    await probe(undefined, { timeoutMs: 200 }),
    checked({ same: without("GPTBot", "ClaudeBot"), unclear: ["GPTBot", "ClaudeBot"] }),
  );
});

test("firewall: names that robots.txt blocks are not requested", async () => {
  const result = await probe({ state: "found", text: "User-agent: GPTBot\nDisallow: /" });
  assert.deepEqual(result, checked({ same: without("GPTBot") }));
  assert.equal(requests.includes("GPTBot"), false);
});

test("firewall: skipped when robots.txt blocks every name or cannot be read", async () => {
  const blocked = await probe({ state: "found", text: "User-agent: *\nDisallow: /" });
  assert.equal(blocked.state, "skipped");
  assert.equal((await probe({ state: "unavailable", reason: "HTTP 503" })).state, "skipped");
  assert.deepEqual(requests, [undefined, undefined]);
});

test("firewall: results are information only and never certain", () => {
  const results: [FirewallResult, RegExp][] = [
    [
      { state: "checked", same: ["A"], refused: ["B"], different: ["C"], unclear: ["D"] },
      /^Firewall check: may be blocked: B; may get a challenge page: C; inconclusive: D; no block seen: A$/,
    ],
    [{ state: "checked", same: ["A"], refused: [], different: [], unclear: [] }, /^Firewall check: no block seen: A$/],
    [{ state: "inconclusive", reason: "why" }, /^Firewall check inconclusive: why$/],
    [{ state: "skipped", reason: "why" }, /^Firewall check skipped: why$/],
  ];
  for (const [result, message] of results) {
    const finding = checkFirewall(result);
    assert.match(finding.message, message);
    assert.equal(finding.status, "info");
    assert.equal(finding.weight, 0);
    if (result.state === "checked") assert.match(finding.fix!, /IP addresses/);
  }
});

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args]);

test("--check-firewall reports a block without changing the score", async () => {
  // Leave one name to test, so the pauses are short.
  robotsText = "User-agent: *\nDisallow: /\n\nUser-agent: Googlebot\nUser-agent: GPTBot\nAllow: /";
  respond = (name, res) => (name ? refuse(res) : ok(res));
  const plain = JSON.parse((await run("--json", `${base}/page`)).stdout);
  assert.equal(requests.length, 1);
  const result = JSON.parse((await run("--json", "--check-firewall", `${base}/page`)).stdout);
  const last = result.findings.at(-1);
  assert.equal(last.id, "firewall");
  assert.equal(last.message, "Firewall check: may be blocked: GPTBot");
  assert.equal(result.score, plain.score);
  assert.equal(plain.findings.some(({ id }: { id: string }) => id === "firewall"), false);
});

test("--check-firewall needs a URL and rejects batch mode", async () => {
  const file = fileURLToPath(new URL("../../test/fixtures/good.html", import.meta.url));
  await assert.rejects(run("--check-firewall", file), { code: 2, stderr: /needs a URL/ });
  await assert.rejects(run("--check-firewall", "--batch"), { code: 2, stderr: /no other options/ });
  assert.match((await run("--help")).stdout, /--check-firewall/);
});
