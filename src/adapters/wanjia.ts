"use strict";
const { createAdapter } = require("./base");
const { normalizeExtractedText, parseAmount, parseShareAmount, resourceToHtml } = require("../parser");
const { readEventCache, updateNoticeTimeline } = require("../notice-events");

// 分渠道公告：代销渠道一个金额，直销渠道单独一个金额（"仍为"表示本次未调整）。
const DIRECT_CHANNEL_LIMIT = /(?:本公司)?直销渠道[^。；]{0,220}?累计金额限制(?:调整)?(?:仍)?为?\s*([\d][\d,\s]*)元/;
// 全渠道公告：直销与代销合并为一个金额，例如"全渠道（本公司直销和代销渠道）……累计金额限制调整为5元"。
// 必须点名"直销和/及代销渠道"，避免把只约束代销的额度误挂到直销入口。
const ALL_CHANNEL_LIMIT = /(?:全渠道[^。；]{0,12}?（?)?(?:本公司)?直销(?:和|及)代销渠道[^。；]{0,120}?累计金额限制(?:调整)?(?:仍)?为?\s*([\d][\d,\s]*)元/;

function matchLimit(value, pattern) {
  const match = value.match(pattern);
  if (!match) return null;
  const amount = Number(match[1].replace(/[,\s]/g, ""));
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

function parseDirectAmount(text, fund) {
  const value = normalizeExtractedText(text);
  // 分渠道语句优先，避免全渠道兜底规则覆盖更具体的直销金额。
  const amount = matchLimit(value, DIRECT_CHANNEL_LIMIT) ?? matchLimit(value, ALL_CHANNEL_LIMIT);
  if (amount) return { amount, currency: fund.currency || "CNY" };
  // 只约束代销渠道的公告（或分渠道表述无法解析）不能把额度挂到直销入口，一律按未确认处理。
  if (/代销渠道/.test(value)) return null;
  return parseShareAmount(value, fund) || parseAmount(value);
}

function discoverNoticeCandidates(html, baseUrl) {
  const candidates = [];
  const itemPattern = /<a\b[^>]*href="([^"]+)"[^>]*title="([^"]+)"[^>]*>[\s\S]*?<\/a>[\s\S]{0,300}?m-advisory-wj-news-item-time">(20\d{2}-\d{2}-\d{2})/gi;
  let item;
  while ((item = itemPattern.exec(String(html || "")))) {
    if (!/纳斯达克100/.test(item[2]) || !/(申购|限额|暂停|恢复)/.test(item[2])) continue;
    const url = new URL(item[1], baseUrl).toString();
    candidates.push({ manager: "万家基金", title: item[2], url, cacheKey: `${url}#events-v2`, publishedAt: item[3], fundCodes: [],
      currencyScope: "CNY", shareClasses: [], eventHint: /恢复申购/.test(item[2]) ? "resume" : "unknown" });
  }
  return candidates.slice(0, 12);
}

function noticeFetchOptions(context, allowedHosts) {
  return { allowedHosts, timeoutMs: Math.max(context.timeoutMs || 35000, 50000), retries: 3 };
}

const adapter = createAdapter({ id: "wanjia", manager: "万家基金", allowedHosts: ["wjasset.com"], parseAmount: parseDirectAmount, defaultSource: (f) => `https://www.wjasset.com/products/qdii/${f.code}/news/report/index.html`, detailSource: (f) => `https://www.wjasset.com/products/qdii/${f.code}/index.html` });
const collectBase = adapter.collect.bind(adapter);

adapter.collect = async function collect(fund, context) {
  const safeFund = { ...fund, officialSources: fund.officialSources?.map((source) => ({ ...source, followLinks: false })) };
  const resilientContext = {
    ...context,
    fetchResource: (url, options = {}) => context.fetchResource(url, { allowedHosts: this.allowedHosts, ...noticeFetchOptions(context, this.allowedHosts), ...options,
      allowedHosts: options.allowedHosts || this.allowedHosts })
  };
  const rows = await collectBase(safeFund, resilientContext);
  try {
    const indexUrl = fund.officialSources?.[0]?.url || this.defaultSource(fund);
    const index = await resilientContext.fetchResource(indexUrl);
    const candidates = discoverNoticeCandidates(resourceToHtml(index), index.finalUrl);
    const timeline = await updateNoticeTimeline({ adapter: this, fund, context: resilientContext, candidates });
    if (timeline) rows.push(timeline);
  } catch (error) {
    context.warnings.push(`${fund.code} wanjia notices: ${error.message}`);
    if (readEventCache(context.eventCacheDir, this.id, fund.code).length && context.noticeHealth) context.noticeHealth.cacheFallbacks += 1;
    const timeline = await updateNoticeTimeline({ adapter: this, fund, context, candidates: [], indexChecked: false });
    if (timeline) rows.push(timeline);
  }
  return rows;
};

module.exports = adapter;
module.exports.discoverNoticeCandidates = discoverNoticeCandidates;
