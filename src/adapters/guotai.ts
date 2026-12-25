"use strict";
const { createAdapter } = require("./base");
const { resourceToHtml } = require("../parser");

function parseInlineStatus(html, fundCode) {
  const options = String(html || "").match(/\bvar\s+gtOptions\s*=\s*\{([\s\S]*?)\};/)?.[1];
  if (!options) return null;
  const code = options.match(/fundcode:\s*['"](\d{6})['"]/)?.[1]
    ?? options.match(/"code"\s*:\s*"(\d{6})"/)?.[1];
  if (!code || code !== fundCode) return null;
  const flagsJson = options.match(/^\s*flags:\s*(\{[^\r\n]*\})\s*,/m)?.[1];
  try {
    const flags = JSON.parse(flagsJson || "null");
    if (flags?.closed === true || flags?.liquidated === true) return { status: "suspended", limitAmount: null };
    // subscribe_state 是认购期开关；日常申购看 declare_state（与 limits.buy.accumulation 一致）。
    if (flags?.declare_state === false) return { status: "suspended", limitAmount: null };
    if (flags?.declare_state !== true) return null;
    const limitsJson = options.match(/^\s*limits:\s*(\{[^\r\n]*\})\s*,/m)?.[1];
    const amount = JSON.parse(limitsJson || "null")?.buy?.accumulation;
    if (Number.isFinite(amount) && amount > 0) return { status: "limited", limitAmount: amount };
    if (flags.declare_state === true) return { status: "open", limitAmount: null };
  } catch { return null; }
  return null;
}

const adapter = createAdapter({ id: "guotai", manager: "国泰基金", allowedHosts: ["gtfund.com"], defaultSource: (fund) => "https://e.gtfund.com/etrade/Jijin/view/id/" + fund.code });

adapter.collect = async function collect(fund, context) {
  const url = this.defaultSource(fund);
  let evidenceUrl = url;
  let current = null;
  try {
    const resource = await context.fetchResource(url, { allowedHosts: this.allowedHosts, timeoutMs: context.timeoutMs });
    evidenceUrl = resource.finalUrl;
    current = parseInlineStatus(resourceToHtml(resource), fund.code);
    if (!current) context.warnings.push(fund.code + " guotai: current direct web subscription status or daily limit could not be verified");
  } catch (error) {
    context.warnings.push(fund.code + " guotai status: " + error.message);
  }
  return [{
    fundCode: fund.code, fundName: fund.name, manager: fund.manager, index: fund.index || "nasdaq100",
    strategy: fund.strategy || "unknown", currency: fund.currency || "CNY", shareClass: fund.shareClass || "",
    channel: { kind: "direct", access: "web" }, status: current?.status || "unknown", limitAmount: current?.limitAmount ?? null,
    accountBasis: "single-fund-account-daily-cumulative", observedAt: context.observedAt, effectiveDate: null,
    salesUrl: this.salesUrl(fund),
    source: { url: evidenceUrl, kind: "product", adapter: this.id },
    reliability: current
      ? { grade: "A", reason: "current official product page explicitly identifies the channel" }
      : { grade: "D", reason: "official source unavailable or not parseable" },
    notes: []
  }];
};

module.exports = adapter;
