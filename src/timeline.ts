"use strict";

/**
 * Quota timeline built from the run history that already sits in `data/history/`.
 *
 * The dashboard only ever publishes the latest snapshot, so a limit change is visible for
 * one day and then disappears. This module condenses the history into two small shapes the
 * site can render without shipping the full payloads:
 *
 * - `days`: one point per Beijing calendar day (last snapshot of the day wins) per channel,
 *   so a fund detail page can show how the limit and the status moved.
 * - `events`: the `changes` diffs each run already computed, de-duplicated so one change is
 *   reported once instead of on every later run that kept the new state.
 */

const MAX_DAYS = 30;
const MAX_EVENTS = 12;
const GRADE_RANK: Record<string, number> = { A: 4, B: 3, C: 2, D: 1 };
const STATUS_RANK: Record<string, number> = { open: 5, limited: 4, suspended: 3, "not-sold": 2, unavailable: 1, unknown: 0 };

const beijingDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit"
});

function dayOf(instant: unknown): string {
  const date = new Date(String(instant || ""));
  return Number.isNaN(date.getTime()) ? "" : beijingDate.format(date);
}

function pointOf(row: any) {
  if (!row || typeof row !== "object") return null;
  const status = String(row.status || "unknown");
  return {
    status,
    limitAmount: status === "limited" && Number.isFinite(Number(row.limitAmount)) ? Number(row.limitAmount) : null,
    currency: String(row.currency || "CNY"),
    grade: String(row.reliability?.grade || "D")
  };
}

// One fund can expose several entries of the same channel kind (web + app, or eastmoney + manual).
// A timeline needs a single line per kind: prefer an actually open/limited point over a higher-
// grade suspended crawl, then grade, status, and amount.
function isPurchasablePoint(point: { status?: string } | null) {
  return point && ["open", "limited"].includes(String(point.status));
}

function betterPoint(next: any, prior: any) {
  if (!prior) return next;
  if (!next) return prior;
  const nextBuy = isPurchasablePoint(next);
  const priorBuy = isPurchasablePoint(prior);
  if (nextBuy && !priorBuy) return next;
  if (priorBuy && !nextBuy) return prior;
  const gradeGap = (GRADE_RANK[next.grade] || 0) - (GRADE_RANK[prior.grade] || 0);
  if (gradeGap !== 0) return gradeGap > 0 ? next : prior;
  const statusGap = (STATUS_RANK[next.status] || 0) - (STATUS_RANK[prior.status] || 0);
  if (statusGap !== 0) return statusGap > 0 ? next : prior;
  return (next.limitAmount || 0) > (prior.limitAmount || 0) ? next : prior;
}

function summarizeSnapshot(payload: any) {
  const funds: Record<string, any> = {};
  for (const row of payload?.rows || []) {
    const kind = row?.channel?.kind;
    if (!row?.fundCode || (kind !== "direct" && kind !== "agency")) continue;
    // A failed (D) or carried-forward row is not an observation of that day: plotting it would
    // draw a flat line across days where nothing was actually fetched.
    if (row.reliability?.grade === "D" || row.carriedForward === true) continue;
    const entry = funds[row.fundCode] || (funds[row.fundCode] = {});
    entry[kind] = betterPoint(pointOf(row), entry[kind]);
  }
  return {
    observedAt: String(payload?.observedAt || ""),
    changes: Array.isArray(payload?.changes) ? payload.changes : [],
    funds
  };
}

function eventKey(change: any) {
  const row = change.after || change.before;
  const channel = row?.channel || {};
  return [change.type, row?.fundCode, channel.kind, channel.access, channel.name || "",
    change.after?.status || "", change.after?.limitAmount ?? "", change.before?.status || "", change.before?.limitAmount ?? ""].join("|");
}

function buildFundTimeline(summaries: any[], code: string) {
  const ordered = (summaries || [])
    .filter((item) => item && item.observedAt)
    .slice()
    .sort((left, right) => String(left.observedAt).localeCompare(String(right.observedAt)));
  const byDay = new Map<string, any>();
  const events: any[] = [];
  let lastEventKey = "";
  for (const summary of ordered) {
    const date = dayOf(summary.observedAt);
    if (!date) continue;
    const entry = summary.funds?.[code];
    if (entry) {
      // Later runs on the same day overwrite earlier ones: the closing snapshot of a trading
      // day is the state that actually mattered.
      byDay.set(date, { date, direct: entry.direct || null, agency: entry.agency || null });
    }
    for (const change of summary.changes || []) {
      const row = change?.after || change?.before;
      if (!row || String(row.fundCode) !== String(code)) continue;
      const channel = row.channel || {};
      if (channel.kind !== "direct" && channel.kind !== "agency") continue;
      // Later runs keep comparing against the row they already published, so the same
      // transition is re-reported each time. Collapse runs of identical events only:
      // a genuine back-and-forth still shows up as separate points.
      const key = eventKey(change);
      if (key === lastEventKey) continue;
      lastEventKey = key;
      events.push({
        at: String(summary.observedAt),
        date,
        type: change.type,
        channel: { kind: channel.kind, access: channel.access, ...(channel.name ? { name: channel.name } : {}) },
        before: pointOf(change.before),
        after: pointOf(change.after)
      });
    }
  }
  const days = [...byDay.values()].sort((left, right) => left.date.localeCompare(right.date)).slice(-MAX_DAYS);
  events.sort((left, right) => right.at.localeCompare(left.at));
  return {
    code,
    days,
    events: events.slice(0, MAX_EVENTS),
    firstDate: days.length ? days[0].date : "",
    lastDate: days.length ? days[days.length - 1].date : ""
  };
}

function buildTimelines(summaries: any[]): Record<string, any> {
  const codes = new Set<string>();
  for (const summary of summaries || []) {
    for (const code of Object.keys(summary?.funds || {})) codes.add(code);
  }
  const timelines: Record<string, any> = {};
  for (const code of codes) timelines[code] = buildFundTimeline(summaries, code);
  return timelines;
}

module.exports = { MAX_DAYS, MAX_EVENTS, buildFundTimeline, buildTimelines, dayOf, summarizeSnapshot };
