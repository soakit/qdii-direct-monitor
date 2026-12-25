"use strict";

import type { CollectorContext, FeeObservation, Fund, HoldingObservation, MonitorConfig, Observation, ObservationInput, PortfolioPlan, QuoteObservation, Snapshot } from "./types";

const path = require("node:path");
const { adapters: untypedAdapters } = require("./adapters");
const { collectEastmoney, collectManual } = require("./agency");
const { collectOperatingFees } = require("./fees");
const { collectHoldings } = require("./holdings");
const { DEFAULT_TIMEOUT_MS, fetchResource } = require("./http");
const { buildSnapshot, compareSnapshots, normalizeObservation } = require("./model") as typeof import("./model");
const { notify } = require("./notify");
const { emptyNoticeHealth } = require("./notice-events");
const { collectOnsiteQuotes } = require("./onsite/collect");
const { summarizeQuotes } = require("./onsite/premium");
const { readJson, saveRun } = require("./store");

const GRADE = { A: 4, B: 3, C: 2, D: 1 };
const adapters = untypedAdapters as Record<string, { collect: (fund: Fund, context: CollectorContext) => Promise<ObservationInput[]> }>;

function effectiveTime(value) {
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

// Exchange snapshots only change while the A-share session runs. Outside it a failed fetch
// is expected, not an incident, so it must not append a fresh warning or another copy of the
// same note on every scheduled run (the payload used to carry four identical notes per quote).
const ONSITE_SESSION = { openMinute: 9 * 60 + 25, closeMinute: 15 * 60 + 35 };
const beijingClock = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Shanghai", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});

function inOnsiteSession(instant: string | Date): boolean {
  const date = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(date.getTime())) return false;
  const parts = beijingClock.formatToParts(date);
  const value = (type: string) => parts.find((part) => part.type === type)?.value || "";
  if (["Sat", "Sun"].includes(value("weekday"))) return false;
  const minutes = Number(value("hour")) * 60 + Number(value("minute"));
  return minutes >= ONSITE_SESSION.openMinute && minutes <= ONSITE_SESSION.closeMinute;
}

function uniqueNotes(notes: string[] = []): string[] {
  return [...new Set(notes.filter((note) => Boolean(note)))];
}

function prefersEvidence(row: Observation, prior: Observation): boolean {
  const pending = (item: Observation) => item.status === "unknown" && item.source?.kind === "notice-pending";
  if (pending(row) !== pending(prior)) {
    // A separate, verified live status endpoint can still establish the current policy.
    const other = pending(row) ? prior : row;
    const verifiedLiveStatus = other.source?.kind === "current-status" && other.reliability.grade === "A";
    return pending(row) !== verifiedLiveStatus;
  }
  const gradeDifference = GRADE[row.reliability.grade] - GRADE[prior.reliability.grade];
  const rowTime = effectiveTime(row.effectiveDate);
  const priorTime = effectiveTime(prior.effectiveDate);
  const trustedNotices = row.reliability.grade !== "D" && prior.reliability.grade !== "D" &&
    row.source?.kind === "notice" && prior.source?.kind === "notice";
  if (trustedNotices && rowTime !== priorTime) return rowTime > priorTime;
  return gradeDifference > 0 || (gradeDifference === 0 && rowTime > priorTime);
}

function preferEvidence(rows: unknown[]): Observation[] {
  const selected = new Map<string, Observation>();
  for (const raw of rows) {
    const row = normalizeObservation(raw);
    const prior = selected.get(row.key);
    if (!prior || prefersEvidence(row, prior)) selected.set(row.key, row);
  }
  return [...selected.values()].sort((a, b) => a.key.localeCompare(b.key));
}

const PINNED_NOTICE_CONFLICT_DAYS = 90;
const PINNED_NOTICE_REVIEW_DAYS = 180;

function auditStalePinnedNotices(funds: Fund[], rows: Observation[], observedAt: string, warnings: string[]): void {
  const pinned = new Map<string, { effectiveDate: string | null }>();
  for (const fund of funds) {
    for (const source of fund.officialSources || []) {
      if (source.kind === "notice" && source.url && source.effectiveDate) pinned.set(source.url, { effectiveDate: source.effectiveDate });
    }
  }
  const now = effectiveTime(observedAt);
  for (const row of rows) {
    if (row.channel.kind !== "direct" || row.source?.kind !== "notice" || row.status === "unknown") continue;
    const pin = pinned.get(row.source.url || "");
    if (!pin) continue;
    const pinnedTime = effectiveTime(pin.effectiveDate || row.effectiveDate);
    if (!Number.isFinite(pinnedTime) || pinnedTime === Number.NEGATIVE_INFINITY) continue;
    const ageDays = Math.floor((now - pinnedTime) / 86400000);
    if (ageDays < PINNED_NOTICE_CONFLICT_DAYS) continue;
    const agency = rows.find((item) => item.fundCode === row.fundCode && item.channel.kind === "agency");
    // 「平台不代售」（not-sold）只说明代销入口没卖这只份额，不是基金层面的状态证据，
    // 不能拿它和直销公告做冲突判定。
    const comparable = Boolean(agency) && agency!.status !== "not-sold";
    const conflict = comparable && (agency!.status !== row.status ||
      (agency!.status === "limited" && row.status === "limited" && Number(agency!.limitAmount) !== Number(row.limitAmount)));
    if (conflict) {
      warnings.push(`${row.fundCode} ${row.channel.kind}/${row.channel.access}: pinned official notice is ${ageDays} days old and conflicts with the current public agency observation; direct amount withheld until official re-verification`);
      row.status = "unknown";
      row.limitAmount = null;
      row.reliability = { grade: "D", reason: "pinned official notice is stale and conflicts with the current public agency status; direct channel needs official re-verification" };
      row.notes = [...(row.notes || []), "Pinned notice is stale; configure latest-notice discovery for this manager."];
    } else if (ageDays >= PINNED_NOTICE_REVIEW_DAYS) {
      warnings.push(`${row.fundCode} ${row.channel.kind}/${row.channel.access}: pinned official notice is ${ageDays} days old; configure a latest-notice discovery source`);
    }
  }
}

function portfolioPlanKey(plan: Pick<PortfolioPlan, "portfolioCode" | "sourceCode" | "exposure">): string {
  return `${plan.portfolioCode}|${plan.sourceCode}|${plan.exposure}`;
}

function noticePageUrls(funds: Fund[]): Record<string, string> {
  const pages: Record<string, string> = {};
  for (const fund of funds) {
    const source = (fund.officialSources || []).find((item) => item.kind === "notice-index" && item.url);
    if (source?.url) pages[fund.code] = source.url;
  }
  return pages;
}

function stableSnapshot(
  observedAt: string,
  rows: Observation[],
  before: Snapshot | null,
  fees: FeeObservation[] = [],
  holdings: HoldingObservation[] = [],
  quotes: QuoteObservation[] = [],
  closeByDate: Record<string, Record<string, number>> = {}
): Snapshot {
  const fresh = buildSnapshot(observedAt, rows, fees, holdings, quotes, closeByDate);
  if (!before?.byKey) return fresh;
  // A failed fetch must not erase a trusted amount only because the adapter reported a
  // different channel access this run (e.g. direct/web -> direct/all after falling back to
  // salesUrl). Index the trusted rows by fund/share-class/channel kind so one unambiguous
  // prior row can still be carried forward.
  const trustedByFundChannel: Record<string, Observation[]> = {};
  for (const prior of before.rows || []) {
    if (prior.reliability?.grade === "D") continue;
    const looseKey = [prior.fundCode, prior.currency, prior.shareClass || "", prior.channel.kind, prior.accountBasis].join("|");
    (trustedByFundChannel[looseKey] ||= []).push(prior);
  }
  const stableRows = fresh.rows.map((row) => {
    if (row.reliability.grade !== "D") return row;
    const prior = before.byKey[row.key];
    if (prior && prior.reliability?.grade !== "D") return { ...prior, carriedForward: true };
    if (row.channel.kind !== "direct") return row;
    const candidates = trustedByFundChannel[[row.fundCode, row.currency, row.shareClass || "", row.channel.kind, row.accountBasis].join("|")] || [];
    // Two trusted direct rows (for example web + app) make the fallback ambiguous:
    // keep the explicit unknown instead of guessing which quota applies.
    return candidates.length === 1 ? { ...candidates[0], carriedForward: true } : row;
  });
  const stableFees = fees.map((fee) => {
    const prior = before.feesByFund?.[fee.fundCode];
    return fee.reliability?.grade === "D" && prior && prior.reliability?.grade !== "D" ? prior : fee;
  });
  const stableHoldings = holdings.map((item) => {
    const prior = before.holdingsByFund?.[item.fundCode];
    return item.reliability?.grade === "D" && prior && prior.reliability?.grade !== "D" ? prior : item;
  });
  // A failed on-exchange fetch must not overwrite the last trusted A-C quote: keep the
  // prior value, mark it carriedForward and keep its original observedAt so the payload
  // never passes an old number off as a current one.
  const onsiteSession = inOnsiteSession(observedAt);
  const stableQuotes = quotes.map((quote) => {
    // 今日零成交是结论，不是抓取失败：一旦用上一交易日的旧价格把它顶掉，页面就会把
    // 「停牌无成交」读成「本次抓取失败」。所以这类行原样保留，不参与沿用。
    if (quote.noTrade === true) return quote;
    const prior = before.quotesByCode?.[quote.code];
    if (quote.reliability?.grade === "D" && prior && prior.reliability?.grade !== "D") {
      return {
        ...prior,
        linksOtcCode: quote.linksOtcCode,
        carriedForward: true,
        // Counting the carry instead of appending another copy of the same sentence keeps
        // the payload honest: four failed runs used to mean four identical notes.
        carriedRuns: Number(prior.carriedRuns || 0) + (onsiteSession ? 1 : 0),
        notes: uniqueNotes([...(prior.notes || []), onsiteSession
          ? "Onsite data fetch failed during the trading session; carried forward the last trusted value."
          : "Outside the A-share session; kept the last trusted quote without re-fetching premium data."])
      };
    }
    return quote;
  });
  return buildSnapshot(observedAt, stableRows, stableFees, stableHoldings, stableQuotes, closeByDate);
}

async function mapLimit<T, R>(items: T[], concurrency: number, iterator: (item: T, index: number) => Promise<R> | R): Promise<R[]> {
  const result = new Array<R>(items.length); let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    while (next < items.length) { const index = next++; result[index] = await iterator(items[index], index); }
  });
  await Promise.all(workers); return result;
}

function shareFetches(fetchResource: CollectorContext["fetchResource"]): CollectorContext["fetchResource"] {
  const succeeded = new Map<string, Awaited<ReturnType<CollectorContext["fetchResource"]>>>();
  const inflight = new Map<string, ReturnType<CollectorContext["fetchResource"]>>();
  return (url, options) => {
    const key = `${options?.method || "GET"}\n${url}\n${options?.body || ""}\n${[...(options?.allowedHosts || [])].sort().join(",")}`;
    const cached = succeeded.get(key);
    if (cached) return Promise.resolve(cached);
    const pending = inflight.get(key);
    if (pending) return pending;
    const task = Promise.resolve()
      .then(() => fetchResource(url, options))
      .then((resource) => {
        succeeded.set(key, resource);
        return resource;
      })
      .finally(() => {
        if (inflight.get(key) === task) inflight.delete(key);
      });
    inflight.set(key, task);
    return task;
  };
}

async function run(config: MonitorConfig, options: { observedAt?: string; fetchResource?: CollectorContext["fetchResource"]; baseDir?: string; save?: boolean } = {}) {
  const observedAt = options.observedAt || new Date().toISOString();
  const warnings: string[] = [];
  const outputDir = path.resolve(options.baseDir || process.cwd(), config.outputDir || "data");
  const noticeHealth = emptyNoticeHealth();
  const context: CollectorContext = {
    observedAt,
    warnings,
    timeoutMs: config.fetch?.timeoutMs || DEFAULT_TIMEOUT_MS,
    fetchResource: shareFetches(options.fetchResource || fetchResource),
    eventCacheDir: options.save === false ? null : path.join(outputDir, "events"),
    noticeHealth
  };
  const enabledFunds = config.funds.filter((f) => f.enabled !== false);
  const batches = await mapLimit(enabledFunds, config.fetch?.concurrency || 3, async (fund) => {
    const adapter = adapters[fund.adapter];
    if (!adapter) throw new Error(`unknown adapter for ${fund.code}: ${fund.adapter}`);
    const [direct, agency] = await Promise.all([
      adapter.collect(fund, context),
      fund.agency?.eastmoney === false ? Promise.resolve([]) : collectEastmoney(fund, context).then((row) => [row])
    ]);
    return [...direct, ...agency, ...collectManual(fund, observedAt, warnings)];
  });
  const rows = preferEvidence(batches.flat());
  auditStalePinnedNotices(enabledFunds, rows, observedAt, warnings);
  const fetchedFees = ((await mapLimit(enabledFunds, config.fetch?.feeConcurrency || 1, (fund) => collectOperatingFees(fund, context))) as FeeObservation[])
    .sort((a, b) => a.fundCode.localeCompare(b.fundCode));
  const mappings = config.portfolioMappings || {};
  const plans = [...new Map<string, PortfolioPlan | null>(enabledFunds.map((fund) => {
    const mapping = mappings[fund.code];
    const plan = mapping ? { portfolioCode: mapping.portfolioCode, sourceCode: mapping.sourceCode, exposure: mapping.exposure } : null;
    return [plan ? `${plan.portfolioCode}|${plan.sourceCode}|${plan.exposure}` : `missing|${fund.code}`, plan];
  })).values()].filter((plan): plan is PortfolioPlan => plan !== null);
  const portfolioResults = await mapLimit(plans, config.fetch?.holdingsConcurrency || 3, (plan) => collectHoldings(plan, context));
  const portfolioByKey = new Map(portfolioResults.map((item) => [portfolioPlanKey(item), item]));
  const fetchedHoldings: HoldingObservation[] = enabledFunds.map((fund) => {
    const mapping = mappings[fund.code];
    const item = mapping && portfolioByKey.get(portfolioPlanKey(mapping));
    if (item) return { ...item, fundCode: fund.code };
    warnings.push(`${fund.code} holdings: portfolio source is not configured`);
    return { fundCode: fund.code, portfolioCode: fund.code, sourceCode: null, exposure: "unknown", asOf: null, items: [], observedAt,
      source: null, reliability: { grade: "D", reason: "holdings source is not configured" } };
  }).sort((a, b) => a.fundCode.localeCompare(b.fundCode));
  const before = readJson(path.join(outputDir, "state.json"), null) as Snapshot | null;
  const onsiteFunds = (config.onsiteFunds || []).filter((fund) => fund.enabled !== false);
  const onsiteEnabled = config.onsite?.enabled !== false && onsiteFunds.length > 0;
  let onsite: Awaited<ReturnType<typeof collectOnsiteQuotes>> | null = null;
  if (onsiteEnabled) {
    try {
      onsite = await collectOnsiteQuotes(onsiteFunds, config.onsite || {}, context, before?.closeByDate || {});
    } catch (error) {
      // On-exchange collection must never block the direct/agency quota part of the run.
      warnings.push(`onsite quotes: ${error.message}`);
    }
  }
  let fetchedQuotes: QuoteObservation[] = onsite?.quotes || [];
  let closeByDate = onsite?.closeByDate || before?.closeByDate || {};
  const onsiteSession = inOnsiteSession(observedAt);
  if (onsiteEnabled && !onsite && before?.quotes?.length) {
    const note = onsiteSession
      ? "Onsite collection failed during the trading session; carried forward the last trusted value."
      : "Outside the A-share session; kept the last trusted quote without re-fetching premium data.";
    fetchedQuotes = before.quotes.map((quote) => ({
      ...quote,
      carriedForward: true,
      carriedRuns: Number(quote.carriedRuns || 0) + (onsiteSession ? 1 : 0),
      notes: uniqueNotes([...(quote.notes || []), note])
    }));
    warnings.push(`onsite collection failed; carried forward ${fetchedQuotes.length} last trusted quote(s)`);
  }
  const snapshot = stableSnapshot(observedAt, rows, before, fetchedFees, fetchedHoldings, fetchedQuotes, closeByDate);
  const fees = snapshot.fees || fetchedFees;
  const holdings = snapshot.holdings || fetchedHoldings;
  const quotes = snapshot.quotes || [];
  const finalCloseByDate = snapshot.closeByDate || closeByDate;
  const premiumSummary = summarizeQuotes(quotes, config.onsite || {}, observedAt);
  const exchangeHealth = onsite?.health || { officialOk: 0, fallback: 0, failed: 0, degradedCodes: [] };
  const changes = compareSnapshots(before, snapshot);
  const payload: any = {
    schemaVersion: 4,
    observedAt,
    rows: snapshot.rows,
    fees,
    holdings,
    quotes,
    quotesByCode: snapshot.quotesByCode || Object.fromEntries(quotes.map((quote) => [quote.code, quote])),
    premiumSummary,
    closeByDate: finalCloseByDate,
    changes,
    warnings,
    noticePages: noticePageUrls(enabledFunds),
    health: {
      status: rows.some((r) => r.reliability.grade !== "D") && noticeHealth.staleTimelines === 0 && !noticeHealth.timelines.some((entry) => entry.status === "unavailable") ? "ok" : "degraded",
      staleNoticeTimelines: noticeHealth.staleTimelines,
      exchange: exchangeHealth
    },
    noticeHealth,
    snapshot
  };
  // Count what the page actually shows as carried, not only exact-key hits: a failed run may
  // match the prior trusted row through a different channel access.
  const held = snapshot.rows.filter((row) => row.carriedForward === true).length;
  if (held) warnings.push(`${held} degraded observation(s) kept the last trusted value instead of showing unknown`);
  const heldFees = fetchedFees.filter((fee) => fee.reliability?.grade === "D" && before?.feesByFund?.[fee.fundCode]?.reliability?.grade !== "D").length;
  if (heldFees) warnings.push(`${heldFees} degraded fee record(s) reused the last trusted fee snapshot`);
  const heldHoldings = fetchedHoldings.filter((item) => item.reliability?.grade === "D" && before?.holdingsByFund?.[item.fundCode]?.reliability?.grade !== "D").length;
  if (heldHoldings) warnings.push(`${heldHoldings} degraded holdings record(s) reused the last trusted holdings snapshot`);
  const carriedQuotes = (snapshot.quotes || []).filter((quote) => quote.carriedForward === true).length;
  // Carrying a close price overnight is the normal path, not a warning; only a fetch that fails
  // while the exchange is live means the premium data is actually missing.
  if (carriedQuotes && onsiteSession) warnings.push(`${carriedQuotes} onsite quote(s) failed this run and the last trusted values were carried forward`);
  try { payload.notification = await notify(payload, config.notifications || {}); }
  catch (error) { payload.notification = { sent: false, reason: "webhook-error", message: error.message }; warnings.push(`notification failed: ${error.message}`); }
  if (options.save !== false) saveRun(outputDir, payload, config.historyLimit || 180);
  return payload;
}

export { auditStalePinnedNotices, mapLimit, noticePageUrls, preferEvidence, run, shareFetches, stableSnapshot };
