import type { Finding, FirewallResult } from "../types.js";

/** Report how the site answered requests that used AI crawlers' names. */
export function checkFirewall(result: FirewallResult): Finding {
  const finding = { id: "firewall", group: "Crawlers", status: "info" as const, weight: 0 };
  if (result.state === "skipped") {
    return { ...finding, message: `Firewall check skipped: ${result.reason}` };
  }
  if (result.state === "inconclusive") {
    return { ...finding, message: `Firewall check inconclusive: ${result.reason}` };
  }

  const { same, refused, different, unclear } = result;
  const parts = [
    refused.length > 0 && `may be blocked: ${refused.join(", ")}`,
    different.length > 0 && `may get a challenge page: ${different.join(", ")}`,
    unclear.length > 0 && `inconclusive: ${unclear.join(", ")}`,
    same.length > 0 && `no block seen: ${same.join(", ")}`,
  ].filter(Boolean);
  return {
    ...finding,
    message: `Firewall check: ${parts.join("; ")}`,
    fix:
      refused.length + different.length > 0
        ? "If you did not intend this, check the bot rules in your firewall or CDN. The real crawlers may still get in if it checks IP addresses."
        : "This test only copies crawler names. A firewall that checks IP addresses can still block the real crawlers.",
  };
}
