"use strict";
const { createAdapter } = require("./base");
const { normalizeExtractedText, resourceToHtml } = require("../parser");
const { readEventCache, updateNoticeTimeline } = require("../notice-events");

function decodeNoticeList(resource) {
  const payload = JSON.parse(new TextDecoder().decode(resource.bytes));
  const notices = payload?.data?.content;
  if (!Array.isArray(notices)) throw new Error("official notice list shape changed");
  return notices.filter((notice) => Number.isInteger(notice?.cntId) && /^20\d{2}-\d{2}-\d{2}$/.test(notice?.date || "") &&
    /建信纳斯达克100指数型证券投资基金（QDII）/.test(notice?.title || "") && /(暂停|恢复|申购|限额)/.test(notice.title));
}

// 建信常按份额单独发限额公告（如"T类基金份额暂停大额申购"），标题点名了份额类别时只对该类生效。
function shareClassesFromTitle(title) {
  const classes = [...String(title || "").matchAll(/([A-Z])类(?:基金)?份额/g)].map((match) => match[1]);
  return [...new Set(classes)];
}

function appliesToShareClass(candidate, fund) {
  return !candidate.shareClasses.length || candidate.shareClasses.includes(fund.shareClass || "");
}

function latestLimitNotice(resource) {
  return decodeNoticeList(resource).sort((a, b) => b.date.localeCompare(a.date))[0] || null;
}

function discoverNoticeCandidates(resource) {
  return decodeNoticeList(resource).map((notice) => ({
    manager: "建信基金",
    title: notice.title,
    url: `https://www.ccbfund.cn/resource/static/content/${notice.cntId}.html`,
    publishedAt: notice.date,
    fundCodes: [],
    currencyScope: "all",
    shareClasses: shareClassesFromTitle(notice.title),
    eventHint: /恢复申购/.test(notice.title) ? "resume" : "unknown",
    cacheKey: `https://www.ccbfund.cn/resource/static/content/${notice.cntId}.html#attachment-v2`
  })).slice(0, 12);
}

function extractDocumentUrl(html, baseUrl) {
  const match = String(html || "").match(/<a\b[^>]*href=["']([^"']+\.(?:docx?|pdf)(?:\?[^"']*)?)["']/i);
  return match ? new URL(match[1], baseUrl).toString() : null;
}

function parseDirectAmount(text, fund) {
  const value = normalizeExtractedText(text);
  const directClause = value.match(/针对在建信基金直销渠道[^。；]{0,500}/)?.[0];
  if (directClause && directClause.includes(String(fund.code))) {
    const directAmount = directClause.match(/高于\s*([\d,]+(?:\.\d+)?)\s*(元|美元)/);
    if (directAmount) {
      const amount = Number(directAmount[1].replace(/,/g, ""));
      if (Number.isFinite(amount) && amount > 0) return { amount, currency: directAmount[2] === "美元" ? "USD" : "CNY" };
    }
  }
  const codesMatch = value.match(/下属分级基金的交易代码\s+((?:\d{6}\s+){1,7}\d{6})/);
  if (!codesMatch) return null;
  const codes = codesMatch[1].match(/\d{6}/g) || [];
  const index = codes.indexOf(String(fund.code));
  if (index < 0) return null;
  const tail = value.slice(codesMatch.index + codesMatch[0].length);
  // 全渠道公告的限额表混排美元/人民币份额，表头不再带“（单位：…）”，只能逐格读单位；
  // 直销渠道公告仍带单位表头，且未覆盖的份额类别记“-”，仍按 null 处理。
  const row = tail.match(/下属分级基金的限制申购金额(（单位：(人民币元|美元)）)?\s*/);
  if (!row) return null;
  const segment = tail.slice(row.index + row[0].length).split(/下属分级基金的限制定期|其他需要提示/)[0];
  const cells = segment.match(/[-—]|[\d,]+(?:\.\d+)?\s*(?:美元|元)?/g) || [];
  const raw = cells[index];
  if (!raw || /^[-—]$/.test(raw)) return null;
  const amount = Number(raw.replace(/[^\d.]/g, ""));
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const currency = /美元$/.test(raw) ? "USD" : /元$/.test(raw) ? "CNY" : (row[2] === "美元" ? "USD" : (fund.currency || "CNY"));
  return { amount, currency };
}

const NOTICE_PAGE_LIMIT = 3;

function noticeFetchOptions(context, allowedHosts) {
  return { allowedHosts, timeoutMs: Math.max(context.timeoutMs || 35000, 45000), retries: 3 };
}

function listUrlForPage(url, page) {
  if (page === 1) return url;
  return /([?&])page=\d+/.test(url)
    ? url.replace(/([?&])page=\d+/, `$1page=${page}`)
    : `${url}${url.includes("?") ? "&" : "?"}page=${page}`;
}

// 建信把同一只基金的限额公告挂在不同基金代码下，最新一页可能只有其它份额类别的公告，
// 因此按日期倒序翻页，直到出现适用于当前份额类别的公告为止。
async function loadNoticeCandidates(adapter, fund, context) {
  const base = adapter.defaultSource(fund);
  const seen = new Map();
  for (let page = 1; page <= NOTICE_PAGE_LIMIT; page += 1) {
    let list;
    try {
      list = await context.fetchResource(listUrlForPage(base, page), noticeFetchOptions(context, adapter.allowedHosts));
    } catch (error) {
      if (page === 1) throw error;
      context.warnings.push(`${fund.code} ccb notice page ${page}: ${error.message}`);
      break;
    }
    for (const candidate of discoverNoticeCandidates(list)) if (!seen.has(candidate.cacheKey)) seen.set(candidate.cacheKey, candidate);
    if ([...seen.values()].some((candidate) => appliesToShareClass(candidate, fund))) break;
  }
  return [...seen.values()];
}

const adapter = createAdapter({ id: "ccb", manager: "建信基金", allowedHosts: ["ccbfund.cn"], parseAmount: parseDirectAmount,
  focus: (text) => text,
  defaultSource: (fund) => `https://www.ccbfund.cn/website/v1/api/fund/notice?fundCode=${fund.code}&categoryId=&keyword=&start=&end=&page=1`,
  detailSource: (fund) => `https://www.ccbfund.cn/#/fund?fundCode=${fund.code}` });

adapter.collect = async function collect(fund, context) {
  const listUrl = this.defaultSource(fund);
  try {
    const candidates = await loadNoticeCandidates(this, fund, context);
    if (!candidates.length) throw new Error("no applicable official limit notice found");
    const timeline = await updateNoticeTimeline({ adapter: this, fund, context, candidates, fetchCandidate: async (candidate) => {
      const article = await context.fetchResource(candidate.url, noticeFetchOptions(context, this.allowedHosts));
      const documentUrl = extractDocumentUrl(resourceToHtml(article), article.finalUrl);
      if (!documentUrl) throw new Error("official notice has no supported attachment");
      candidate.pageUrl ||= candidate.url;
      candidate.url = documentUrl;
      return context.fetchResource(documentUrl, noticeFetchOptions(context, this.allowedHosts));
    } });
    return timeline ? [timeline] : [this.unknownRow(fund, context.observedAt, listUrl)];
  } catch (error) {
    context.warnings.push(`${fund.code} ccb notices: ${error.message}`);
    if (readEventCache(context.eventCacheDir, this.id, fund.code).length && context.noticeHealth) context.noticeHealth.cacheFallbacks += 1;
    const timeline = await updateNoticeTimeline({ adapter: this, fund, context, candidates: [], indexChecked: false });
    if (timeline) return [timeline];
    return [this.unknownRow(fund, context.observedAt, listUrl)];
  }
};

module.exports = adapter;
module.exports.discoverNoticeCandidates = discoverNoticeCandidates;
module.exports.extractDocumentUrl = extractDocumentUrl;
module.exports.latestLimitNotice = latestLimitNotice;
