import { Parser } from "htmlparser2";
import type { HiddenText, Page } from "./types.js";

const clean = (text: string) => text.replace(/\s+/g, " ").trim();
const nonContent = new Set(["head", "title", "script", "style", "template", "svg", "noscript"]);
const blocks = new Set([
  "article", "br", "div", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "li", "main",
  "nav", "p", "section", "td", "th",
]);
const mounts = new Set(["app", "root", "__next", "__nuxt"]);
const wordSegments = new Intl.Segmenter(undefined, { granularity: "word" });
const TEXT_LIMIT = 4096;
const hidingStyle =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|(?:opacity|font-size)\s*:\s*0(?:\.0+)?(?:px|pt|r?em|%)?)\s*(?:!\s*important\s*)?(?:;|$)/i;
// Class names that hide labels meant for screen readers.
const screenReader = /(?:^|\s)(?:sr-only|visually-?hidden|screen-reader-text)(?:\s|$)/i;

function hides(name: string, attrs: Record<string, string>): boolean {
  // Some sites hide the whole page until a script has run.
  if (name === "html" || name === "body" || nonContent.has(name)) return false;
  return Object.hasOwn(attrs, "hidden") || hidingStyle.test(attrs.style ?? "");
}

export function parsePage(html: string): Page {
  const page: Page = {
    lang: undefined,
    charset: undefined,
    titles: [],
    meta: new Map(),
    canonicals: [],
    alternates: [],
    icons: [],
    appleTouchIcons: [],
    h1s: [],
    jsonLd: [],
    hiddenTexts: [],
  };
  const hiddenStack: boolean[] = [];
  let bodyText = "";
  let mountDepth: number | undefined;
  let emptyMount = false;
  let hasScript = false;
  let inlineScript = false;
  let svgDepth = 0;
  let noscriptDepth = 0;
  let templateDepth = 0;
  let title: string | undefined;
  let h1: string | undefined;
  let jsonLd: string | undefined;
  let concealed: (HiddenText & { depth: number }) | undefined;
  // Depth of an element whose text is left out of the hidden text.
  let skipDepth: number | undefined;
  let line = 1;
  let lineIndex = 0;
  // Counts on from the last call, so many hidden elements stay fast.
  const lineAt = (index: number) => {
    for (let at = html.indexOf("\n", lineIndex); at >= 0 && at < index; at = html.indexOf("\n", lineIndex)) {
      line++;
      lineIndex = at + 1;
    }
    return line;
  };

  const parser = new Parser(
    {
      onopentag(name, attrs) {
        const hidden = hiddenStack.at(-1) === true || Object.hasOwn(attrs, "hidden");
        const ignoreText = nonContent.has(name);
        if (!hidden && (!ignoreText || name === "svg")) {
          mountDepth = undefined;
          if ((name === "div" || name === "main") && mounts.has(attrs.id ?? "")) {
            mountDepth = hiddenStack.length;
          }
          if (blocks.has(name) && bodyText.length <= TEXT_LIMIT) bodyText += " ";
        }
        if (!concealed && templateDepth === 0 && hides(name, attrs)) {
          concealed = {
            element: name,
            line: lineAt(parser.startIndex),
            text: "",
            depth: hiddenStack.length,
          };
        }
        if (concealed) {
          if (ignoreText || screenReader.test(attrs.class ?? "")) skipDepth ??= hiddenStack.length;
          if (blocks.has(name)) concealed.text += " ";
        }
        hiddenStack.push(hidden || ignoreText);
        if (name === "noscript") noscriptDepth++;
        if (name === "template") templateDepth++;
        if (templateDepth > 0) return;
        if (name === "script" && svgDepth === 0) {
          const type = (attrs.type ?? "").split(";")[0]!.trim().toLowerCase();
          if (!type || type === "module" || /^(text|application)\/(java|ecma)script$/.test(type)) {
            if (attrs.src?.trim()) hasScript = true;
            else inlineScript = true;
          }
        }
        if (name === "svg") svgDepth++;
        else if (name === "html") page.lang ??= attrs.lang?.trim();
        // An SVG <title> labels an image; it is not the page title.
        else if (name === "title" && svgDepth === 0) title = "";
        else if (name === "h1") h1 = "";
        else if (
          name === "script" &&
          /^\s*application\/ld\+json\s*(;|$)/i.test(attrs.type ?? "")
        ) {
          jsonLd = "";
        }
        else if (name === "img" && h1 !== undefined) h1 += ` ${attrs.alt ?? ""} `;
        else if (name === "meta") {
          if (!noscriptDepth && attrs["http-equiv"]?.trim().toLowerCase() === "refresh") {
            const target = /^\s*\d+(?:\.\d+)?\s*[;,]\s*url\s*=\s*(.+)$/i.exec(attrs.content ?? "");
            const url = target?.[1]?.trim().replace(/^(['"])(.*)\1$/, "$2").trim();
            if (url) page.refreshUrl ??= url;
          }
          const contentType =
            attrs["http-equiv"]?.trim().toLowerCase() === "content-type"
              ? /charset\s*=\s*["']?([^\s;"']+)/i.exec(attrs.content ?? "")?.[1]
              : undefined;
          page.charset ??= attrs.charset?.trim() || contentType;
          // One tag can carry both, such as name="description" with
          // property="og:description".
          const keys = [attrs.name, attrs.property]
            .map((key) => key?.trim().toLowerCase())
            .filter((key) => key !== undefined && key !== "");
          for (const key of new Set(keys as string[])) {
            const values = page.meta.get(key) ?? [];
            values.push(clean(attrs.content ?? ""));
            page.meta.set(key, values);
          }
        } else if (name === "link") {
          const rels = (attrs.rel ?? "").toLowerCase().split(/\s+/);
          if (rels.includes("canonical")) {
            page.canonicals.push((attrs.href ?? "").trim());
          }
          if (rels.includes("alternate") && attrs.hreflang !== undefined) {
            page.alternates.push({ lang: attrs.hreflang.trim(), href: (attrs.href ?? "").trim() });
          }
          if (rels.includes("apple-touch-icon") && attrs.href?.trim()) {
            page.appleTouchIcons.push(attrs.href.trim());
          }
          if (rels.includes("icon")) {
            page.icons.push((attrs.href ?? "").trim());
          }
        }
      },
      ontext(text) {
        if (templateDepth > 0) return;
        if (inlineScript && text.trim()) hasScript = true;
        if (concealed && skipDepth === undefined) concealed.text += text;
        if (!hiddenStack.at(-1)) {
          if (text.trim()) mountDepth = undefined;
          if (bodyText.length <= TEXT_LIMIT) bodyText += text.slice(0, TEXT_LIMIT + 1 - bodyText.length);
        }
        if (jsonLd !== undefined) jsonLd += text;
        else if (title !== undefined) title += text;
        else if (h1 !== undefined && svgDepth === 0) h1 += text;
      },
      onclosetag(name) {
        if (name === "noscript") noscriptDepth = Math.max(0, noscriptDepth - 1);
        const hidden = hiddenStack.pop();
        if (concealed && blocks.has(name)) concealed.text += " ";
        if (skipDepth === hiddenStack.length) skipDepth = undefined;
        if (concealed?.depth === hiddenStack.length) {
          const { element, line, text } = concealed;
          if (text.trim()) page.hiddenTexts.push({ element, line, text: clean(text) });
          concealed = undefined;
        }
        if (mountDepth === hiddenStack.length) {
          emptyMount = true;
          mountDepth = undefined;
        }
        if (!hidden && blocks.has(name) && bodyText.length <= TEXT_LIMIT) bodyText += " ";
        if (name === "template") templateDepth = Math.max(0, templateDepth - 1);
        if (templateDepth > 0) return;
        if (name === "script") inlineScript = false;
        if (name === "svg") svgDepth = Math.max(0, svgDepth - 1);
        else if (name === "script" && jsonLd !== undefined) {
          page.jsonLd.push(jsonLd);
          jsonLd = undefined;
        } else if (name === "title" && title !== undefined) {
          page.titles.push(clean(title));
          title = undefined;
        } else if (name === "h1" && h1 !== undefined) {
          page.h1s.push(clean(h1));
          h1 = undefined;
        }
      },
    },
    { decodeEntities: true },
  );
  parser.end(html);
  if (emptyMount && hasScript && bodyText.length <= TEXT_LIMIT) {
    let words = 0;
    for (const segment of wordSegments.segment(bodyText)) {
      if (segment.isWordLike) words++;
      if (words > 10) return page;
    }
    page.appShellWords = words;
  }
  return page;
}
