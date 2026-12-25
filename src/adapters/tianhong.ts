"use strict";
const { createAdapter } = require("./base");
const { normalizeExtractedText, parseAmount, parseEffectiveDate, parseStatus, resourceToText } = require("../parser");

const API_ROOT = "https://ilcapp.tianhongjijin.com.cn/face2face/th/fundInfo/viewFund";

function parseFundStatus(payload, fund) {
  const info = payload?.payload?.fundInfo;
  if (!info) throw new Error("official fund status shape changed");
  if (String(info.fundCode || "") !== String(fund.code)) throw new Error("official fund code mismatch");
  const notices = (payload.payload.marquees || []).map((item) => normalizeExtractedText(`${item?.title || ""} ${item?.subTitle || ""}`)).join(" ");
  const effectiveDate = parseEffectiveDate(notices);
  if (/暂停申购|暂停定投|暂不开放购买|不可购买/.test(notices)) return { status: "suspended", amount: null, effectiveDate };
  const amountMatch = notices.match(/(?:限购|限额|限制申购|单日[^，。；]{0,40}?不超过|累计[^，。；]{0,40}?不超过)\D{0,40}?([\d,]+(?:\.\d+)?)\s*(万)?元/);
  if (amountMatch) {
    const amount = Number(amountMatch[1].replace(/,/g, "")) * (amountMatch[2] ? 10000 : 1);
    if (Number.isFinite(amount) && amount > 0) return { status: "limited", amount, effectiveDate };
  }
  const fundStatus = String(info.fundStatus ?? "");
  // fundValidFlag=0：官网/App 当前渠道不可申购（与 fundStatus=4 限大额并存时，以不可买为准，勿用公告额度覆盖）。
  if (String(info.fundValidFlag ?? "") === "0") return { status: "suspended", amount: null, effectiveDate };
  if (fundStatus === "5" || (/暂停/.test(notices) && !/恢复申购/.test(notices))) return { status: "suspended", amount: null, effectiveDate };
  if (/限购|限额|限制申购/.test(notices)) return { status: "unknown", amount: null, effectiveDate };
  // 天弘 App 状态码 4：常见为限大额/可申购，但不一定在跑马灯里给出具体金额（D 类份额常见）。
  if (fundStatus === "4") return { status: "limited", amount: null, effectiveDate };
  if (fundStatus !== "0") return { status: "unknown", amount: null, effectiveDate };
  return { status: "open", amount: null, effectiveDate };
}

function noticeSourceFor(fund) {
  if (fund.statusNoticeUrl) return { url: fund.statusNoticeUrl };
  return null;
}

async function enrichFromPinnedNotice(fund, parsed, context, allowedHosts) {
  if (parsed.status !== "limited" || parsed.amount != null) return { parsed, noticeUrl: null };
  const notice = noticeSourceFor(fund);
  if (!notice?.url) return { parsed, noticeUrl: null };
  const resource = await context.fetchResource(notice.url, { allowedHosts, timeoutMs: context.timeoutMs });
  const text = await resourceToText(resource);
  const status = parseStatus(text);
  if (status === "suspended") return { parsed, noticeUrl: null };
  const amount = parseAmount(text);
  if (!amount?.amount) return { parsed, noticeUrl: resource.finalUrl };
  return {
    parsed: { status: "limited", amount: amount.amount, effectiveDate: parseEffectiveDate(text) || parsed.effectiveDate },
    noticeUrl: resource.finalUrl
  };
}

function reliabilityFor(parsed, noticeUrl) {
  if (parsed.status === "unknown" || (parsed.status === "limited" && parsed.amount == null)) {
    return {
      grade: "D",
      reason: noticeUrl
        ? "official notice was read but the current limit amount was not safely parsed for this share class"
        : "official fund status page indicates a limit but the current amount was not safely parsed"
    };
  }
  if (noticeUrl) return { grade: "B", reason: "official app status supplemented by pinned fund notice; logged-in purchase was not tested" };
  return { grade: "A", reason: "current official fund status page explicitly identifies the fund and subscription status" };
}

const adapter = createAdapter({
  id: "tianhong",
  manager: "天弘基金",
  allowedHosts: ["tianhongjijin.com.cn", "thfund.com.cn"],
  defaultSource: (fund) => `${API_ROOT}/${fund.code}`,
  detailSource: (fund) => `https://www.thfund.com.cn/fundinfo/${fund.code}`
});

adapter.collect = async function collect(fund, context) {
  try {
    const resource = await context.fetchResource(this.defaultSource(fund), { allowedHosts: this.allowedHosts, timeoutMs: context.timeoutMs });
    let parsed = parseFundStatus(JSON.parse(new TextDecoder("utf-8").decode(resource.bytes)), fund);
    let noticeUrl = null;
    try {
      const enriched = await enrichFromPinnedNotice(fund, parsed, context, this.allowedHosts);
      parsed = enriched.parsed;
      noticeUrl = enriched.noticeUrl;
    } catch (error) {
      context.warnings.push(`${fund.code} tianhong notice: ${error.message}`);
    }
    const notes = [];
    if (parsed.status === "unknown" || (parsed.status === "limited" && parsed.amount == null)) {
      notes.push("Do not treat as purchasable until the official amount is confirmed.");
    }
    if (noticeUrl && parsed.amount != null) notes.push("Limit amount from pinned official notice; newer per-share suspension may override on other channels.");
    return [{
      fundCode: fund.code, fundName: fund.name, manager: fund.manager, index: fund.index || "nasdaq100",
      strategy: fund.strategy || "unknown", currency: fund.currency || "CNY", shareClass: fund.shareClass || "",
      channel: { kind: "direct", access: "all" }, status: parsed.status, limitAmount: parsed.amount,
      accountBasis: "single-fund-account-daily-cumulative", observedAt: context.observedAt,
      effectiveDate: parsed.effectiveDate, salesUrl: this.salesUrl(fund),
      source: { url: noticeUrl || resource.finalUrl, kind: noticeUrl ? "notice" : "current-status", adapter: this.id },
      reliability: reliabilityFor(parsed, noticeUrl),
      notes
    }];
  } catch (error) {
    context.warnings.push(`${fund.code} tianhong status: ${error.message}`);
    return [this.unknownRow(fund, context.observedAt, this.detailSource(fund))];
  }
};

module.exports = adapter;
module.exports.parseFundStatus = parseFundStatus;
