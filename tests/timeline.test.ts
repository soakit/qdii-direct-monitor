"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildFundTimeline, buildTimelines, summarizeSnapshot } = require("../src/timeline");
const { renderFundHtml } = require("../src/report");

function row(overrides = {}) {
  return {
    fundCode: "019441", fundName: "万家纳斯达克100指数（QDII）A", manager: "万家基金", currency: "CNY", shareClass: "A",
    channel: { kind: "direct", access: "web" }, status: "limited", limitAmount: 1000,
    observedAt: "2026-12-10T01:00:00.000Z", reliability: { grade: "B", reason: "official notice" }, notes: [], ...overrides
  };
}

function snapshot(observedAt, rows, changes = []) {
  return summarizeSnapshot({ observedAt, rows, changes });
}

test("summary prefers a usable manual agency point over a higher-grade suspended crawl", () => {
  const summary = snapshot("2026-12-25T14:00:00.000Z", [
    row({ fundCode: "022523", status: "suspended", limitAmount: null, channel: { kind: "agency", access: "eastmoney", name: "天天基金" }, reliability: { grade: "B" } }),
    row({ fundCode: "022523", status: "limited", limitAmount: 100, channel: { kind: "agency", access: "broker", name: "京东金融" }, reliability: { grade: "C" } })
  ]);
  assert.equal(summary.funds["022523"].agency.limitAmount, 100);
  assert.equal(summary.funds["022523"].agency.grade, "C");
});

test("summary keeps only trusted, freshly observed rows and prefers the stronger channel", () => {
  const summary = snapshot("2026-12-10T01:00:00.000Z", [
    row({ limitAmount: 1000, channel: { kind: "direct", access: "web" } }),
    row({ limitAmount: 500, channel: { kind: "direct", access: "app" } }),
    row({ status: "unknown", limitAmount: null, reliability: { grade: "D", reason: "fetch failed" }, channel: { kind: "agency", access: "eastmoney" } }),
    row({ carriedForward: true, channel: { kind: "agency", access: "eastmoney" } })
  ]);
  assert.equal(summary.funds["019441"].direct.limitAmount, 1000);
  assert.equal(summary.funds["019441"].agency, undefined);
});

test("timeline keeps the last run of each Beijing day and starts a new day at 16:00 UTC", () => {
  const summaries = [
    snapshot("2026-12-10T01:00:00.000Z", [row({ limitAmount: 1000 })]),
    snapshot("2026-12-10T06:30:00.000Z", [row({ limitAmount: 500 })]),
    // 2026-12-10T16:30Z is already 2026-12-11 in Beijing.
    snapshot("2026-12-10T16:30:00.000Z", [row({ limitAmount: 200 })])
  ];
  const timeline = buildFundTimeline(summaries, "019441");
  assert.deepEqual(timeline.days.map((day) => day.date), ["2026-12-10", "2026-12-11"]);
  assert.equal(timeline.days[0].direct.limitAmount, 500);
  assert.equal(timeline.days[1].direct.limitAmount, 200);
});

test("a change is reported once even though later runs keep repeating it", () => {
  const change = {
    type: "amount-changed",
    before: row({ limitAmount: 1000 }),
    after: row({ limitAmount: 500, observedAt: "2026-12-11T01:00:00.000Z" })
  };
  const summaries = [
    snapshot("2026-12-11T01:00:00.000Z", [row({ limitAmount: 500 })], [change]),
    snapshot("2026-12-11T02:00:00.000Z", [row({ limitAmount: 500 })]),
    snapshot("2026-12-12T01:00:00.000Z", [row({ limitAmount: 500 })], [change])
  ];
  const timeline = buildFundTimeline(summaries, "019441");
  assert.equal(timeline.events.length, 1);
});

test("timeline ignores other funds and unrelated channel kinds", () => {
  const change = {
    type: "status-changed",
    before: row({ status: "limited", limitAmount: 1000 }),
    after: row({ status: "suspended", limitAmount: null })
  };
  const otherFund = { ...change, after: row({ fundCode: "019442", status: "suspended", limitAmount: null }) };
  const timeline = buildFundTimeline([snapshot("2026-12-11T01:00:00.000Z", [row()], [change, otherFund])], "019441");
  assert.equal(timeline.events.length, 1);
  const timelines = buildTimelines([snapshot("2026-12-11T01:00:00.000Z", [row()], [change, otherFund])]);
  assert.deepEqual(Object.keys(timelines).sort(), ["019441"]);
});

test("fund detail page renders the timeline card only when history exists", () => {
  const payload = { observedAt: "2026-12-11T01:00:00.000Z", rows: [row()], fees: [], holdings: [] };
  const timeline = buildFundTimeline([
    snapshot("2026-12-10T01:00:00.000Z", [row({ limitAmount: 1000 })]),
    snapshot("2026-12-11T01:00:00.000Z", [row({ limitAmount: 500 })])
  ], "019441");
  const withTimeline = renderFundHtml(payload, "019441", "https://example.com/", timeline);
  assert.match(withTimeline, /额度变化时间线/);
  assert.match(withTimeline, /500 元/);
  const withoutTimeline = renderFundHtml(payload, "019441", "https://example.com/");
  assert.doesNotMatch(withoutTimeline, /额度变化时间线/);
});
