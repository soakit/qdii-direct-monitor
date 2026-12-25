"use strict";
const { createAdapter } = require("./base");
const { extractPdfLinks, htmlToText, normalizeExtractedText, parseAmount: parseGenericAmount, resourceToHtml } = require("../parser");
const { readEventCache, updateNoticeTimeline } = require("../notice-events");

let noticeFetchChain = Promise.resolve();

function noticeFetchOptions(context, allowedHosts) {
  return { allowedHosts, timeoutMs: Math.max(context.timeoutMs || 35000, 50000), retries: 3 };
}

function fetchNoticeResource(context, adapter, url) {
  const options = noticeFetchOptions(context, adapter.allowedHosts);
  const task = noticeFetchChain.then(() => context.fetchResource(url, options), () => context.fetchResource(url, options));
  noticeFetchChain = task.catch(() => {});
  return task;
}

function noticeListUrl(fund) {
  return `https://fund.chinaamc.com/product/publishGgList.do?fundcode=${fund.code}`;
}

function discoverNoticeCandidates(html, baseUrl) {
  const candidates = [];
  const pattern = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]{0,240}?<div class="item">(20\d{2}-\d{2}-\d{2})<\/div>/gi;
  let match;
  while ((match = pattern.exec(String(html || "")))) {
    const title = htmlToText(match[2]).replace(/\s+/g, " ").trim();
    // ChinaAMC often puts the fund name between the verb and "申购业务"
    // ("关于…暂停华夏标普500…人民币申购业务的公告"), so a literal "暂停申购" filter misses
    // the newest notice. Accept "<verb> … 申购" within one title instead.
    if (!/(?:(?:调整|限制|暂停|恢复)[^。]{0,60}?申购|申购[^。]{0,20}?上限)/.test(title)) continue;
    if (/(节假日|非港股通|境外主要投资场所)/.test(title)) continue;
    const url = new URL(match[1], baseUrl).toString();
    candidates.push({ manager: "华夏基金", title, url, cacheKey: `${url}#pdf-attachment-v2`, publishedAt: match[3], fundCodes: [],
      currencyScope: /美元/.test(title) ? "USD" : (/人民币/.test(title) ? "CNY" : "all"), shareClasses: [],
      eventHint: /恢复[^。]{0,60}?申购/.test(title) ? "resume" : (/暂停[^。]{0,60}?申购/.test(title) && !/大额/.test(title) ? "suspend-all" : "unknown") });
  }
  return candidates.slice(0, 12);
}

function parseFundAmount(text, fund) {
  if (fund.code === "005698") {
    const value = normalizeExtractedText(text);
    if (fund.currency === "USD") {
      const usd = value.match(/本公司直销机构[\s\S]{0,800}?不超过\s*([\d,.]+)\s*美元/);
      if (usd) {
        const amount = Number(usd[1].replace(/,/g, ""));
        if (Number.isFinite(amount) && amount > 0) return { amount, currency: "USD" };
      }
    } else {
      const cny = value.match(/本公司直销机构[\s\S]{0,500}?不超过人民币\s*([\d,.]+)\s*(万)?\s*元/);
      if (cny) {
        const amount = Number(cny[1].replace(/,/g, "")) * (cny[2] ? 10000 : 1);
        if (Number.isFinite(amount) && amount > 0) return { amount, currency: "CNY" };
      }
    }
  }
  return parseGenericAmount(text);
}

const adapter = createAdapter({ id: "chinaamc", manager: "华夏基金", allowedHosts: ["chinaamc.com"], defaultSource: (fund) => `https://fund.chinaamc.com/fund/${fund.code}/index.shtml`, detailSource: (fund) => `https://fund.chinaamc.com/fund/${fund.code}/index.shtml`, parseAmount: parseFundAmount });
const collectBase = adapter.collect.bind(adapter);

adapter.collect = async function collect(fund, context) {
  const safeFund = { ...fund, officialSources: fund.officialSources?.map((source) => ({ ...source, followLinks: false })) };
  const resilientContext = {
    ...context,
    fetchResource: (url, options = {}) => context.fetchResource(url, { allowedHosts: this.allowedHosts, ...noticeFetchOptions(context, this.allowedHosts), ...options,
      allowedHosts: options.allowedHosts || this.allowedHosts })
  };
  // The notice index can contain older suspension titles. For S&P 500 shares,
  // use only a fully parsed latest notice; an index title is not a current status.
  const rows = fund.index === "sp500" ? [] : await collectBase(safeFund, resilientContext);
  try {
    const listUrl = noticeListUrl(fund);
    const index = await fetchNoticeResource(context, this, listUrl);
    const html = new TextDecoder("utf-8").decode(index.bytes);
    const candidates = discoverNoticeCandidates(html, listUrl);
    const timeline = await updateNoticeTimeline({ adapter: this, fund, context, candidates, fetchCandidate: async (candidate) => {
      const article = await fetchNoticeResource(context, this, candidate.url);
      const pdfUrl = extractPdfLinks(resourceToHtml(article), article.finalUrl)[0];
      if (!pdfUrl) return article;
      candidate.pageUrl ||= candidate.url;
      candidate.url = pdfUrl;
      return fetchNoticeResource(context, this, pdfUrl);
    } });
    if (timeline) rows.push(timeline);
  } catch (error) {
    context.warnings.push(`${fund.code} chinaamc notices: ${error.message}`);
    if (readEventCache(context.eventCacheDir, this.id, fund.code).length && context.noticeHealth) context.noticeHealth.cacheFallbacks += 1;
    const timeline = await updateNoticeTimeline({ adapter: this, fund, context, candidates: [], indexChecked: false });
    if (timeline) rows.push(timeline);
  }
  return rows.length ? rows : [this.unknownRow(fund, context.observedAt, noticeListUrl(fund))];
};

module.exports = adapter;
module.exports.discoverNoticeCandidates = discoverNoticeCandidates;
module.exports.parseFundAmount = parseFundAmount;
