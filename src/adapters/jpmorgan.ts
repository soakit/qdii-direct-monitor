"use strict";
const { createAdapter } = require("./base");
const { htmlToText, normalizeExtractedText, parseEffectiveDate, resourceToHtml, resourceToText } = require("../parser");
const { recordTimelineHealth } = require("../notice-events");

const SEARCH_URL = "https://www.cifm.com/web/search?channelid=207436";
const DEFAULT_KEYWORD = "摩根纳斯达克100 申购";

// Each J.P. Morgan fund family has its own announcement line; the same site search
// serves all of them, so the keyword and the title family come from the fund entry.
function noticeKeyword(fund) {
  return fund?.noticeKeyword || DEFAULT_KEYWORD;
}
function noticeFamily(keyword) {
  return String(keyword).replace(/\s*申购\s*$/, "");
}

function pickLatestNotice(html, baseUrl = SEARCH_URL, family = noticeFamily(DEFAULT_KEYWORD)) {
  const results = [];
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>\s*<p class="title">([\s\S]*?)<\/p>[\s\S]*?<p class="category">([\s\S]*?)<\/p>/gi;
  for (const match of String(html || "").matchAll(re)) {
    const title = htmlToText(match[2]).replace(/\s+/g, " ").trim();
    const category = htmlToText(match[3]);
    const publishedAt = category.match(/(20\d{2})-(\d{2})-(\d{2})/)?.[0] || null;
    if (!publishedAt || /节假日|非交易日/.test(title)) continue;
  // 同一 PDF 会覆盖纳指/标普多只基金；标题不含族名时仍可能出现在族名关键词搜索结果中。
    if (!title.includes(family) && !/旗下部分基金/.test(title)) continue;
    if (!/(调整|暂停|限制).{0,20}(申购|限额)|(?:申购|限额).{0,20}(调整|暂停|限制)/.test(title)) continue;
    let url;
    try { url = new URL(match[1], baseUrl).toString(); } catch { continue; }
    if (!/^https:\/\/www\.cifm\.com\//.test(url)) continue;
    results.push({ url, title, publishedAt });
  }
  return [...new Map(results.map((item) => [item.url, item])).values()]
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))[0] || null;
}

function discoverFundPageNotices(html, baseUrl, family) {
  const results = [];
  const re = /<a\b[^>]*href=["']([^"']+\.pdf[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of String(html || "").matchAll(re)) {
    const title = htmlToText(match[2]).replace(/\s+/g, " ").trim();
    if (/节假日|非交易日/.test(title)) continue;
    if (!title.includes(family) && !/旗下部分基金/.test(title)) continue;
    if (!/(调整|暂停|限制).{0,30}(申购|限额)|旗下部分基金/.test(title)) continue;
    let url;
    try { url = new URL(match[1], baseUrl).toString(); } catch { continue; }
    if (!/^https:\/\/www\.cifm\.com\//.test(url)) continue;
    const pathMonth = url.match(/\/(20\d{2})(\d{2})\//);
    const publishedAt = pathMonth ? `${pathMonth[1]}-${pathMonth[2]}-28` : null;
    if (!publishedAt) continue;
    results.push({ url, title, publishedAt });
  }
  return results;
}

function resolveLatestNotice(candidates) {
  return [...new Map((candidates || []).filter(Boolean).map((item) => [item.url, item])).values()]
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))[0] || null;
}

function parseJpmorganBatchRules(fullText, fund) {
  const text = normalizeExtractedText(fullText);
  if (!/适用基金及限制规则|旗下部分基金/.test(text)) return null;
  const code = String(fund.code);
  const rowMatch = text.match(new RegExp(`(?:代销机构[:：]限额\\s*[\\d,.]+\\s*元\\s*)?${code}[\\s\\S]*?(?=\\s\\d{6}\\s|二、特别提示|$)`));
  if (!rowMatch) return null;
  const segment = rowMatch[0];
  const rules = [];
  const agencyLimit = segment.match(/代销机构[:：]\s*限额\s*([\d,.]+)\s*元/);
  if (agencyLimit) {
    const amount = Number(agencyLimit[1].replace(/,/g, ""));
    if (Number.isFinite(amount) && amount > 0) {
      rules.push({ channel: { kind: "agency", access: "all" }, status: "limited", limitAmount: amount });
    }
  }
  if (/直销机构[:：]\s*暂停申购/.test(segment)) {
    rules.push({ channel: { kind: "direct", access: "all" }, status: "suspended", limitAmount: null });
  }
  if (!agencyLimit && !/直销机构/.test(segment) && /暂停申购/.test(segment)) {
    rules.push({ channel: { kind: "direct", access: "all" }, status: "suspended", limitAmount: null });
    rules.push({ channel: { kind: "agency", access: "all" }, status: "suspended", limitAmount: null });
  } else if (!agencyLimit && !/直销机构/.test(segment) && !/暂停申购/.test(segment)) {
    const plainLimit = segment.match(/限额\s*([\d,.]+)\s*元/);
    if (plainLimit) {
      const amount = Number(plainLimit[1].replace(/,/g, ""));
      if (Number.isFinite(amount) && amount > 0) {
        rules.push({ channel: { kind: "direct", access: "all" }, status: "limited", limitAmount: amount });
      }
    }
  }
  if (!rules.length) return null;
  const effectiveDate = parseEffectiveDate(text) || null;
  return rules.map((rule) => ({
    fundCode: fund.code, fundName: fund.name, manager: fund.manager, index: fund.index || "nasdaq100", strategy: fund.strategy || "unknown",
    currency: fund.currency || "CNY", shareClass: fund.shareClass || "", channel: rule.channel, status: rule.status, limitAmount: rule.limitAmount,
    accountBasis: "single-fund-account-daily-cumulative", observedAt: null, effectiveDate,
    salesUrl: null, source: null, reliability: null, notes: []
  }));
}

const adapter = createAdapter({ id: "jpmorgan", manager: "摩根基金", allowedHosts: ["cifm.com"], defaultSource: (f) => `https://www.cifm.com/fund/${f.code}/` });
const parseResourceBase = adapter.parseResource.bind(adapter);
adapter.parseResource = async function parseResource(resource, fund, source, observedAt) {
  const fullText = await resourceToText(resource);
  const batch = parseJpmorganBatchRules(fullText, fund);
  if (batch) {
    return batch.map((row) => ({
      ...row,
      observedAt,
      salesUrl: this.salesUrl(fund),
      source: { url: resource.finalUrl, pageUrl: source.pageUrl, kind: source.kind || "notice", adapter: this.id },
      reliability: { grade: "B", reason: "official batch limit notice lists this share class and channel scope explicitly; logged-in purchase was not tested" },
      notes: row.status === "suspended" && row.channel.kind === "direct"
        ? ["Direct subscription is suspended per the official notice; agency rows are listed separately when applicable."]
        : []
    }));
  }
  return parseResourceBase(resource, fund, source, observedAt);
};
adapter.collect = async function collect(fund, context) {
  const keyword = noticeKeyword(fund);
  const family = noticeFamily(keyword);
  const fundPageUrl = this.defaultSource(fund);
  try {
    const search = await context.fetchResource(SEARCH_URL, {
      allowedHosts: this.allowedHosts, timeoutMs: context.timeoutMs,
      method: "POST", body: new URLSearchParams({ searchword: keyword }).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded" }
    });
    const candidates = [pickLatestNotice(resourceToHtml(search), search.finalUrl || SEARCH_URL, family)];
    try {
      const fundPage = await context.fetchResource(fundPageUrl, { allowedHosts: this.allowedHosts, timeoutMs: context.timeoutMs });
      candidates.push(...discoverFundPageNotices(resourceToHtml(fundPage), fundPage.finalUrl, family));
    } catch (error) {
      context.warnings.push(`${fund.code} jpmorgan fund page: ${error.message}`);
    }
    const notice = resolveLatestNotice(candidates);
    if (!notice) throw new Error("latest subscription-limit notice not found");
    const resource = await context.fetchResource(notice.url, { allowedHosts: this.allowedHosts, timeoutMs: context.timeoutMs });
    const rows = await this.parseResource(resource, fund, {
      kind: "notice", channel: { kind: "direct", access: "all" }, pageUrl: fundPageUrl
    }, context.observedAt);
    const parsed = rows.find((row) => row.status !== "unknown");
    const parsedEventDate = parsed?.effectiveDate || null;
    // 基金产品页 PDF 路径月份常被写成月末占位日（如 2026-12-28），不得高于正文生效日，否则会误报「未安全解析」。
    const latestRelevantNotice = parsedEventDate || notice.publishedAt;
    recordTimelineHealth(context, this.id, fund.code, latestRelevantNotice, parsedEventDate, true, !parsed);
    return rows;
  } catch (error) {
    context.warnings.push(`${fund.code} jpmorgan notices: ${error.message}`);
  }
  return [this.unknownRow(fund, context.observedAt, SEARCH_URL)];
};

module.exports = adapter;
module.exports.pickLatestNotice = pickLatestNotice;
module.exports.discoverFundPageNotices = discoverFundPageNotices;
module.exports.resolveLatestNotice = resolveLatestNotice;
module.exports.parseJpmorganBatchRules = parseJpmorganBatchRules;
