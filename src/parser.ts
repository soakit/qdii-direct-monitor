"use strict";

function clean(value) { return String(value || "").replace(/\s+/g, " ").trim(); }

function normalizeExtractedText(value) {
  return clean(value)
    .replace(/([\p{Script=Han}])\s+(?=[\p{Script=Han}])/gu, "$1")
    .replace(/\s*([（）：])\s*/g, "$1")
    .replace(/(\d)\s*\.\s*(?=\d)/g, "$1.")
    .replace(/(\d)\s+(?=\d\.\d)/g, "$1");
}

function htmlToText(html) {
  return clean(String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/gi, " ").replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">"));
}

function pdfItemsToText(items) {
  const positioned = items
    .filter((item) => typeof item?.str === "string" && item.str.trim())
    .map((item, order) => ({ text: item.str, x: Number(item.transform?.[4]) || 0, y: Number(item.transform?.[5]) || 0, order }));
  if (!positioned.some((item) => item.x || item.y)) return positioned.map((item) => item.text).join(" ");
  const rows: any[] = [];
  for (const item of positioned.sort((a, b) => b.y - a.y || a.x - b.x || a.order - b.order)) {
    let row = rows.find((candidate) => Math.abs(candidate.y - item.y) <= 2);
    if (!row) { row = { y: item.y, items: [] }; rows.push(row); }
    row.items.push(item);
  }
  return rows
    .sort((a, b) => b.y - a.y)
    .map((row) => row.items.sort((a, b) => a.x - b.x || a.order - b.order).map((item) => item.text).join(" "))
    .join("\n");
}

function resourceToHtml(resource) {
  let charset = String(resource.contentType || "").match(/charset\s*=\s*([^;\s]+)/i)?.[1]?.replace(/["']/g, "").toLowerCase();
  if (!charset && /html/i.test(String(resource.contentType || ""))) {
    const head = new TextDecoder("latin1").decode(resource.bytes.slice(0, 4096));
    charset = head.match(/charset\s*=\s*["']?([a-z0-9-]+)/i)?.[1]?.toLowerCase();
  }
  const encoding = charset === "gb2312" || charset === "gbk" || charset === "gb18030" ? "gb18030" : "utf-8";
  return new TextDecoder(encoding).decode(resource.bytes);
}

async function resourceToText(resource) {
  const isPdf = /pdf/i.test(resource.contentType) || /\.pdf(?:$|\?)/i.test(resource.finalUrl);
  const isDoc = /msword|wordprocessingml/i.test(resource.contentType) || /\.doc(?:$|\?)/i.test(resource.finalUrl);
  if (isDoc) {
    const WordExtractor = require("word-extractor");
    const document = await new WordExtractor().extract(Buffer.from(resource.bytes));
    return clean(document.getBody());
  }
  if (!isPdf) return htmlToText(resourceToHtml(resource));
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: Uint8Array.from(resource.bytes), useWorkerFetch: false, isEvalSupported: false }).promise;
  const pages = [];
  for (let i = 1; i <= Math.min(doc.numPages, 12); i += 1) {
    const content = await (await doc.getPage(i)).getTextContent();
    pages.push(pdfItemsToText(content.items));
  }
  return clean(pages.join(" "));
}

function parseAmount(text) {
  const value = normalizeExtractedText(text);
  const patterns = [
    /(?:限制(?:申购|大额申购)?(?:（含[^）]{0,30}）)?金额|单日累计(?:购买|申购)上限|单日(?:单个基金账户)?(?:累计)?(?:申购|购买)(?:及[^，。；]{0,20})?(?:金额)?(?:应)?不超过|单日单账户限额|直销)\D{0,30}([\d,]+(?:\.\d+)?)\s*(万|人民币元|元|美元)/,
    /([\d,]+(?:\.\d+)?)\s*(万|人民币元|元|美元)\s*(?:限额申购|限购|上限)/,
    /(?:单日[^，。；]{0,120}(?:不应超过|应不超过|不得超过|业务限额为|金额超过)|申请金额大于)\s*([\d,\s]+(?:\.\d+)?)\s*(万|人民币元|元|美元)/
  ];
  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (!match) continue;
    const amount = Number(match[1].replace(/[,\s]/g, ""));
    if (Number.isFinite(amount) && amount > 0) return { amount: match[2] === "万" ? amount * 10000 : amount, currency: match[2] === "美元" ? "USD" : "CNY" };
  }
  const unitBefore = value.match(/(?:限制申购(?:（含[^）]{0,30}）)?金额|下属(?:基金份额|分级基金)的限制(?:申购)?(?:（含[^）]{0,30}）)?金额)\s*（[^）]*(人民币元|元|美元)）\s*([\d,]+(?:\.\d+)?)/);
  if (unitBefore) {
    const value = Number(unitBefore[2].replace(/[,\s]/g, ""));
    if (Number.isFinite(value) && value > 0) return { amount: value, currency: unitBefore[1] === "美元" ? "USD" : "CNY" };
  }
  return null;
}

function parseScopedNoticeLimit(text, fund) {
  const value = normalizeExtractedText(text).replace(/\s+/g, "");
  const sections = [...value.matchAll(/本基金((?:[A-Z]类(?:人民币|美元)?(?:份额?)?[、和及与]?)+)调整投资者单日([^。；]*)/g)];
  if (!sections.length) return undefined;

  const currency = fund.currency || "CNY";
  const unit = currency === "USD" ? "美元" : "人民币";
  const amounts = new Set<number>();
  for (const [, shares, terms] of sections) {
    const classes = shares.split(/[、和及与]/).map((share) => share.match(/^([A-Z])类/)?.[1]);
    const currencies = new Set(shares.match(/人民币|美元/g));
    if (!classes.includes(fund.shareClass) || currencies.size !== 1 || !currencies.has(unit)) continue;
    const limit = terms.match(/业务限额为([\d,]+(?:\.\d+)?)(万?)(人民币元|美元|元)(?=$|[,，])/);
    if (!limit || (limit[3] === "美元") !== (currency === "USD")) return null;
    amounts.add(Number(limit[1].replace(/,/g, "")) * (limit[2] ? 10000 : 1));
  }
  const [amount] = amounts;
  const effectiveDate = parseEffectiveDate(text);
  return amounts.size === 1 && Number.isFinite(amount) && amount > 0 && effectiveDate ? { amount, currency, effectiveDate } : null;
}

function explicitlyUnlimited(text) {
  return /申购(?:金额)?(?:不设上限|不设限额|无上限|不限额)|(?<!不|未|拟|暂不|尚未)(?:取消|解除)(?:本基金)?(?:大额)?申购(?:业务)?(?:的)?(?:金额限制|限额|限制)/.test(normalizeExtractedText(text));
}

// A resumption notice ("恢复申购、定期定额投资业务的公告") reverses an earlier suspension and must not be
// read off the fund-focused window: the per-share-class "是否恢复上述业务" table sits far from the code.
// Fail closed: require the notice to list this fund code in that table and flag it 是, and require an explicit
// 恢复申购 date. A "-" (not applicable, e.g. the USD class) or 否 means this share class is not restored.
function parseResumeNotice(text, fund) {
  if (!fund?.code) return null;
  const spaced = clean(text).replace(/\s*([（）：])\s*/g, "$1");
  const value = spaced.replace(/\s+/g, "");
  if (!/(?:恢复(?:大额)?申购|恢复定期定额投资)/.test(value)) return null;
  // Same-day notices can pair a resumption with a fresh "暂停大额申购"; the suspension clause wins.
  if (/(?:暂停(?:大额)?申购|停止申购|暂不开放购买|不可购买)/.test(value)) return null;
  // PDF row extraction splits table labels with spaces ("下属基金份 额的交易代"), so the label is matched
  // with optional whitespace between characters.
  const spacedLabel = (label: string): string => Array.from(label).map((char: string) => char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*");
  const codeRow = spaced.match(new RegExp(`(?:${spacedLabel("下属基金份额")}|${spacedLabel("下属分级基金")})[^0-9]{0,20}((?:\\d{6}\\s*){1,8})`));
  if (!codeRow) return null;
  const codes: string[] = codeRow[1].replace(/\s+/g, "").match(/\d{6}/g) || [];
  const index = codes.indexOf(String(fund.code));
  if (index < 0) return null;
  const tail = spaced.slice(codeRow.index + codeRow[0].length);
  const label = new RegExp(`是否\\s*(?:恢复|暂停)\\s*上`).exec(tail);
  if (!label) return null;
  const flags: string[] = [];
  let rest = tail.slice(label.index + label[0].length);
  while (flags.length < codes.length) {
    const token = /^[\s　]*(是|否|-)/.exec(rest);
    if (!token) break;
    flags.push(token[1]);
    rest = rest.slice(token[0].length);
  }
  if (flags.length < codes.length || flags[index] !== "是") return null;
  const dates = [...value.matchAll(/恢复(?:大额)?申购(?:日|日期)?[:：]?(20\d{2})年(\d{1,2})月(\d{1,2})日/g)]
    .map((match) => `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`);
  return dates.length ? { effectiveDate: dates.sort().at(-1) } : null;
}

function parseLimitEvent(text, fund) {
  const value = normalizeExtractedText(text);
  const shareAmount = fund ? parseShareAmount(value, fund) : null;
  const dates = [...value.matchAll(/(?:自|起始日[:：]?|生效日[:：]?)\s*(20\d{2})年(\d{1,2})月(\d{1,2})日/g)];
  const dated = [];
  for (let index = 0; index < dates.length; index += 1) {
    const match = dates[index];
    const end = dates[index + 1]?.index ?? Math.min(value.length, match.index + 500);
    const segment = value.slice(match.index, end);
    const amount = fund ? (parseShareAmount(segment, fund) || parseAmount(segment)) : parseAmount(segment);
    if (!amount || /(?:原|此前|调整前)[^，。；]{0,40}(?:限额|限制金额)/.test(segment.slice(0, 100))) continue;
    dated.push({ ...amount, effectiveDate: `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}` });
  }
  if (dated.length) {
    const latestDate = dates.map((match) => `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`).sort().at(-1);
    const latestEvent = dated.sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate)).at(-1);
    return latestEvent?.effectiveDate === latestDate ? latestEvent : null;
  }
  if (dates.length) return null;
  const amount = shareAmount || parseAmount(value);
  return amount ? { ...amount, effectiveDate: parseEffectiveDate(value) } : null;
}

function parseEffectiveDate(text) {
  const value = normalizeExtractedText(text).replace(/\s+/g, "");
  const matches = [...value.matchAll(/(?:(?:调整|暂停|恢复)(?:大额)?申购[^年月日]{0,50}?(?:起始日|日)[:：]?|自)(20\d{2})年(\d{1,2})月(\d{1,2})日/g)];
  const fallback = value.match(/公告送出日期[:：]?(20\d{2})年(\d{1,2})月(\d{1,2})日/);
  const dates = (matches.length ? matches : (fallback ? [fallback] : [])).map((match) =>
    `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`);
  return dates.sort().at(-1) || null;
}

function parseShareAmount(text, fund) {
  const value = normalizeExtractedText(text);
  const codeRows = [...value.matchAll(/下属(?:基金份额|分级基金)的(?:交易)?代码\s+((?:(?:\d\s*){6})(?:\s*(?:\d\s*){6}){0,6})/g)];
  for (const match of codeRows) {
    const codes: string[] = match[1].replace(/\s+/g, "").match(/\d{6}/g) || [];
    const fundIndex = codes.indexOf(String(fund.code));
    if (fundIndex < 0) continue;
    const tail = value.slice(match.index + match[0].length);
    const label = tail.match(/(?:下属(?:基金份额|分级基金)的限制申购(?:（含[^）]{0,30}）)?金额|该基金份额的限制金额)（?[^\d]{0,30}(人民币元|元|美元)?）?\s*/);
    if (!label) continue;
    const amounts = tail.slice(label.index + label[0].length).match(/[\d,]+(?:\.\d{1,2})?(?:\s*万)?/g) || [];
    if (!amounts[fundIndex]) continue;
    const raw = amounts[fundIndex];
    const amount = Number(raw.replace(/[,\s万]/g, "")) * (raw.includes("万") ? 10000 : 1);
    if (Number.isFinite(amount) && amount > 0) return { amount, currency: label[1] === "美元" ? "USD" : (fund.currency || "CNY") };
  }
  return null;
}

function parseStatus(text) {
  const value = normalizeExtractedText(text);
  if (/(暂停申购|停止申购|暂不开放购买|不可购买|申购状态[:：]?\s*(?:关闭|暂停))/.test(value)) return "suspended";
  if (/(限制大额申购|暂停大额申购|限大额|限额申购|限购|单日单账户限额)/.test(value)) return "limited";
  if (/(恢复申购|开放申购|开放购买|立即申购)/.test(value)) return "open";
  return "unknown";
}

function extractMentionedCodes(text) {
  const value = normalizeExtractedText(text);
  const codes = new Set<string>(value.match(/\b\d{6}\b/g) || []);
  for (const match of value.matchAll(/(?<!\d)(\d(?:\s*\d){5})(?!\d)/g)) codes.add(match[1].replace(/\s+/g, ""));
  return [...codes];
}

function focusText(text, fund, radius = 900) {
  const value = clean(text);
  let index = value.indexOf(fund.code);
  if (index < 0 && fund.code) {
    const splitCode = new RegExp(String(fund.code).split("").join("\\s*"));
    const match = splitCode.exec(value);
    if (match) index = match.index;
  }
  if (index < 0) {
    const token = String(fund.name || "").replace(/[（(].*$/, "").slice(0, 16);
    if (token) index = value.indexOf(token);
  }
  return index < 0 ? value.slice(0, radius * 2) : value.slice(Math.max(0, index - radius), index + radius);
}

function inferChannels(text) {
  const result: any[] = [];
  if (/(线上直销|网上直销)/.test(text)) result.push({ kind: "direct", access: "web" });
  if (/(直销柜台|直销中心)/.test(text)) result.push({ kind: "direct", access: "counter" });
  if (/(基金公司APP|本公司APP|APP直销)/i.test(text)) result.push({ kind: "direct", access: "app" });
  if (/(直销机构|本公司直销|直销渠道|直销\s*[\d,]+(?:\.\d+)?\s*(?:万|元|美元))/.test(text) && !result.some((c) => c.kind === "direct")) result.push({ kind: "direct", access: "all" });
  if (/(天天基金|东方财富)/.test(text)) result.push({ kind: "agency", access: "eastmoney", name: "天天基金" });
  if (/(其他销售渠道|非直销销售机构|代销机构|非直销)/.test(text)) result.push({ kind: "agency", access: "all" });
  return result;
}

function extractRelevantLinks(html, baseUrl, fund) {
  const links = [];
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = re.exec(String(html || "")))) {
    const label = htmlToText(match[2]);
    if (!/(申购|限额|暂停|恢复)/.test(label)) continue;
    const nameToken = String(fund.name || "").replace(/[（(].*$/, "").slice(0, 12);
    if (!(label.includes(fund.code) || (nameToken && label.includes(nameToken)) || label.includes("纳斯达克") || label.includes("纳指"))) continue;
    const date = label.match(/(20\d{2})[年./-](\d{1,2})[月./-](\d{1,2})日?/) || match[0].match(/(20\d{2})[年./-](\d{1,2})[月./-](\d{1,2})日?/);
    const publishedAt = date ? `${date[1]}-${date[2].padStart(2, "0")}-${date[3].padStart(2, "0")}` : null;
    try { links.push({ url: new URL(match[1], baseUrl).toString(), label, publishedAt, exact: label.includes(fund.code) || Boolean(nameToken && label.includes(nameToken)) }); } catch { /* malformed link */ }
  }
  return [...new Map(links.map((link) => [link.url, link])).values()]
    .sort((a: any, b: any) => Number(b.exact) - Number(a.exact) || String(b.publishedAt || "").localeCompare(String(a.publishedAt || "")))
    .slice(0, 12)
    .map(({ exact, ...link }) => link);
}

function extractPdfLinks(html, baseUrl) {
  const links: string[] = [];
  const re = /<a\b[^>]*href=["']([^"']+\.pdf(?:\?[^"']*)?)["'][^>]*>/gi;
  let match;
  while ((match = re.exec(String(html || "")))) {
    try { links.push(new URL(match[1], baseUrl).toString()); } catch { /* malformed link */ }
  }
  return [...new Set(links)].slice(0, 2);
}

module.exports = { clean, explicitlyUnlimited, extractMentionedCodes, extractPdfLinks, extractRelevantLinks, focusText, htmlToText, inferChannels, normalizeExtractedText, parseAmount, parseEffectiveDate, parseLimitEvent, parseResumeNotice, parseScopedNoticeLimit, parseShareAmount, parseStatus, pdfItemsToText, resourceToHtml, resourceToText };
