import { setTimeout as sleep } from "node:timers/promises";
import { loadUrl, LoadError, type LoadOptions } from "./fetch.js";
import { parsePage } from "./parse.js";
import { isAllowed, parseRobots } from "./robots.js";
import type { FirewallResult, SiteFile, Source } from "./types.js";

// OpenAI and Perplexity publish these. Anthropic publishes only the names.
// Google-Extended is missing because it has no user agent of its own.
// https://developers.openai.com/api/docs/bots
// https://docs.perplexity.ai/docs/resources/perplexity-crawlers
const WEBKIT = "AppleWebKit/537.36 (KHTML, like Gecko)";
const USER_AGENTS: Record<string, string> = {
  "OAI-SearchBot": `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${WEBKIT} Chrome/131.0.0.0 Safari/537.36; compatible; OAI-SearchBot/1.4; +https://openai.com/searchbot`,
  "Claude-SearchBot": "Mozilla/5.0 (compatible; Claude-SearchBot/1.0)",
  PerplexityBot:
    "Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)",
  GPTBot: `Mozilla/5.0 ${WEBKIT}; compatible; GPTBot/1.4; +https://openai.com/gptbot`,
  ClaudeBot: "Mozilla/5.0 (compatible; ClaudeBot/1.0)",
  "ChatGPT-User": `Mozilla/5.0 ${WEBKIT}; compatible; ChatGPT-User/1.0; +https://openai.com/bot`,
  "Claude-User": "Mozilla/5.0 (compatible; Claude-User/1.0)",
  "Perplexity-User":
    "Mozilla/5.0 (compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)",
};

/** Times a difference must repeat before it is reported. */
const REPEATS = 2;

type Answer = "same" | "refused" | "different" | "limited" | "unclear";

/**
 * Compare a normal request with requests that use AI crawlers' names. They run
 * one at a time with a pause, so the check does not look like an attack.
 */
export async function probeFirewall(
  page: Source & { url: string },
  robotsFile: SiteFile,
  options: LoadOptions = {},
  pauseMs = 500,
): Promise<FirewallResult> {
  if (robotsFile.state === "unavailable") {
    return { state: "skipped", reason: "robots.txt could not be read" };
  }
  const robots = parseRobots(robotsFile.state === "found" ? robotsFile.text : "");
  const names = Object.keys(USER_AGENTS).filter((name) => isAllowed(robots, name, page.url));
  if (names.length === 0) {
    return { state: "skipped", reason: "robots.txt already blocks these crawlers" };
  }

  const title = titleOf(page.html);
  const ask = async (name?: string): Promise<Answer> => {
    await sleep(pauseMs);
    try {
      const { html } = await loadUrl(page.url, {
        ...options,
        ...(name && { userAgent: USER_AGENTS[name] }),
      });
      // A challenge page has its own title and is much shorter than the real page.
      return titleOf(html) !== title && html.length < page.html.length / 2
        ? "different"
        : "same";
    } catch (error) {
      if (!(error instanceof LoadError)) throw error;
      if (error.status === 401 || error.status === 403) return "refused";
      return error.status === 429 ? "limited" : "unclear";
    }
  };

  const limited: FirewallResult = {
    state: "inconclusive",
    reason: "the site limited the number of requests",
  };
  const answers = new Map<string, Answer>();
  for (const name of names) {
    const answer = await ask(name);
    if (answer === "limited") return limited;
    answers.set(name, answer);
  }

  // Rate limiting can look like a block, so check that each difference stays.
  const having = (...wanted: Answer[]) =>
    names.filter((name) => wanted.includes(answers.get(name)!));
  const suspects = having("refused", "different");
  for (let round = 0; round < REPEATS && suspects.length > 0; round++) {
    for (const name of [undefined, ...suspects]) {
      const answer = await ask(name);
      if (answer === "limited") return limited;
      if (answer !== (name ? answers.get(name) : "same")) {
        return { state: "inconclusive", reason: "the answers changed between requests" };
      }
    }
  }
  return {
    state: "checked",
    same: having("same"),
    refused: having("refused"),
    different: having("different"),
    unclear: having("unclear"),
  };
}

function titleOf(html: string): string | undefined {
  return parsePage(html).titles[0];
}
