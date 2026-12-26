"use strict";
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const huaan = require("../src/adapters/huaan");
const huitianfu = require("../src/adapters/huitianfu");
const southern = require("../src/adapters/southern");
const tianhong = require("../src/adapters/tianhong");
const igwfmc = require("../src/adapters/igwfmc");
const chinaamc = require("../src/adapters/chinaamc");
const gf = require("../src/adapters/gf");
const baoying = require("../src/adapters/baoying");
const cmf = require("../src/adapters/cmf");
const dacheng = require("../src/adapters/dacheng");
const jpmorgan = require("../src/adapters/jpmorgan");
const guotai = require("../src/adapters/guotai");
const wanjia = require("../src/adapters/wanjia");
const efunds = require("../src/adapters/efunds");
const { adapters } = require("../src/adapters");

test("official adapter produces a direct observation with evidence", async () => {
  const html = "<html><body>040046 交易状态 单日单账户限额直销100元 代销10元限额申购</body></html>";
  const context = { observedAt: "2026-08-29T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => ({ bytes: Buffer.from(html), contentType: "text/html", finalUrl: url }) };
  const rows = await huaan.collect({ code: "040046", name: "华安纳指", manager: "华安基金", currency: "CNY", shareClass: "A", officialSources: [{ url: "https://www.huaan.com.cn/funds/040046/index.shtml", kind: "product" }] }, context);
  assert.equal(rows[0].channel.kind, "direct");
  assert.equal(rows[0].status, "limited");
  assert.equal(rows[0].limitAmount, 100);
  assert.equal(rows[0].reliability.grade, "A");
  assert.equal(rows[0].salesUrl, "https://www.huaan.com.cn/funds/040046/index.shtml");
});

test("unparseable official page is unknown, never open", async () => {
  const context = { observedAt: "2026-08-29T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => ({ bytes: Buffer.from("<html>layout changed</html>"), contentType: "text/html", finalUrl: url }) };
  const rows = await huaan.collect({ code: "040046", name: "华安纳指", manager: "华安基金", officialSources: [{ url: "https://www.huaan.com.cn/x", kind: "product" }] }, context);
  assert.equal(rows[0].status, "unknown");
  assert.equal(rows[0].reliability.grade, "D");
});

test("a notice for another explicit fund code cannot change the requested fund", async () => {
  const context = { observedAt: "2026-10-31T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => ({ bytes: Buffer.from("019442 暂停申购，自2026年10月31日起执行"), contentType: "text/html", finalUrl: url }) };
  const rows = await huaan.collect({ code: "040046", name: "华安纳指", manager: "华安基金", officialSources: [{ url: "https://www.huaan.com.cn/x", kind: "notice" }] }, context);
  assert.equal(rows[0].status, "unknown");
  assert.equal(rows[0].reliability.grade, "D");
});

test("a notice applies when PDF extraction splits the fund code across text runs", async () => {
  const context = { observedAt: "2026-10-31T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => ({ bytes: Buffer.from("019736 01973 7 限制申购金额（单位：人民币元）10.00 暂停大额申购"), contentType: "text/html", finalUrl: url }) };
  const rows = await huaan.collect({ code: "019737", name: "宝盈纳斯达克100指数发起（QDII）C人民币", manager: "宝盈基金", currency: "CNY", shareClass: "C",
    officialSources: [{ url: "https://www.huaan.com.cn/x", kind: "notice", channel: { kind: "direct", access: "web" } }] }, context);
  assert.equal(rows[0].status, "limited");
  assert.equal(rows[0].limitAmount, 10);
  assert.equal(rows[0].reliability.grade, "B");
});

test("one notice can explicitly cover web, app, and counter direct channels", async () => {
  const context = { observedAt: "2026-08-29T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => ({ bytes: Buffer.from("040046 限制申购金额（单位：人民币元） 100.00 暂停大额申购"), contentType: "text/html", finalUrl: url }) };
  const channels = ["web", "app", "counter"].map((access) => ({ kind: "direct", access }));
  const rows = await huaan.collect({ code: "040046", name: "华安纳指", manager: "华安基金", officialSources: [{ url: "https://www.huaan.com.cn/x", kind: "notice", channels }] }, context);
  assert.deepEqual(rows.map((row) => row.channel.access), ["web", "app", "counter"]);
  assert.ok(rows.every((row) => row.limitAmount === 100 && row.reliability.grade === "B"));
});

test("Huitianfu uses the current A/C/E share-table values instead of an older amount mentioned later", async () => {
  const text = "基金主代码 018966 下属基金份额的交易代码 018966 018967 018969 018968 021773 下属基金份额的限制申购金额 10,000.00 10,000.00 1,500.00 1,500.00 10,000.00 注：此前限制金额为10人民币元 暂停大额申购";
  const context = { observedAt: "2026-08-29T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => ({ bytes: Buffer.from(text), contentType: "text/html", finalUrl: url }) };
  for (const [code, shareClass] of [["018966", "A"], ["018967", "C"], ["021773", "E"]]) {
    const rows = await huitianfu.collect({ code, name: `汇添富纳指${shareClass}`, manager: "汇添富基金", currency: "CNY", shareClass,
      officialSources: [{ url: "https://www.99fund.com/x", kind: "notice", channel: { kind: "direct", access: "all" } }] }, context);
    assert.equal(rows[0].status, "limited");
    assert.equal(rows[0].limitAmount, 10000);
  }
});

test("funds with official notice indexes do not also pin stale notice PDFs", () => {
  const config = require("../config/funds.example.json");
  for (const fund of config.funds) {
    const indexes = fund.officialSources.filter((source) => source.kind === "notice-index");
    if (!indexes.length) continue;
    assert.ok(indexes.every((source) => source.followLinks === true), fund.code);
    assert.equal(fund.officialSources.filter((source) => source.kind === "notice").length, 0, fund.code);
  }
});

test("adapters with stable notice indexes never pin historical notice attachments", () => {
  const config = require("../config/funds.example.json");
  for (const fund of config.funds.filter((item) => ["ccb", "chinaamc", "huitianfu", "wanjia"].includes(item.adapter))) {
    assert.ok(fund.officialSources.some((source) => source.kind === "notice-index"), fund.code);
    assert.equal(fund.officialSources.some((source) => source.kind === "notice" || /\.(?:pdf|docx?)(?:$|\?)/i.test(source.url)), false, fund.code);
  }
});

test("discovery-capable adapters never pin a time-sensitive notice document", () => {
  const config = require("../config/funds.example.json");
  for (const fund of config.funds.filter((item) => ["baoying", "ccb", "chinaamc", "cmf", "dacheng", "huitianfu", "jpmorgan", "southern", "tianhong", "wanjia"].includes(item.adapter))) {
    assert.equal(fund.officialSources.some((source) => source.kind === "notice"), false, fund.code);
    assert.equal(fund.officialSources.some((source) => /\.(?:pdf|docx?)(?:$|\?)/i.test(source.url || "")), false, fund.code);
  }
});

test("Huitianfu parses 001668 suspension notices instead of a stale status list", async () => {
  const text = "关于汇添富全球移动互联灵活配置混合型证券投资基金暂停申购、定期定额投资业务的公告 公告送出日期：2026年10月23日 下属基金份额的交易代码 001668 015202 015203 006426 该基金份额是否暂停上述业务 是 是 是 否 暂停申购起始日 2026年10月23日";
  const rows = await huitianfu.parseResource({ bytes: Buffer.from(text), contentType: "text/html", finalUrl: "https://www.99fund.com/notice.html" },
    { code: "001668", name: "汇添富全球移动互联混合（QDII）人民币A", manager: "汇添富基金", index: "globalMobileInternet", currency: "CNY", shareClass: "A" },
    { kind: "notice", channel: { kind: "direct", access: "all" } }, "2026-10-31T00:00:00Z");
  assert.equal(rows[0].status, "suspended");
  assert.equal(rows[0].index, "globalMobileInternet");
  assert.equal(rows[0].reliability.grade, "B");
});

test("Huitianfu discovers 001668 global mobile internet purchase notices", () => {
  const html = `<table>
    <tr><td><a href="/main/a/20261023/12868100.shtml">关于汇添富全球移动互联灵活配置混合型证券投资基金暂停申购、定期定额投资业务的公告</a></td><td>2026-10-23</td></tr>
    <tr><td><a href="/main/a/20261027/report.shtml">汇添富全球移动互联混合2026年第三季度报告</a></td><td>2026-10-27</td></tr>
  </table>`;
  const candidates = huitianfu.discoverNoticeCandidates(html, "https://www.99fund.com/cgi-bin/news/Article", { code: "001668", index: "globalMobileInternet" });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].url, "https://www.99fund.com/main/a/20261023/12868100.shtml");
  assert.equal(candidates[0].eventHint, "suspend-all");
});

test("Huitianfu parses the 2026-12-22 001668 resumption notice against the per-share-class table", async () => {
  // Real notice PDF: "恢复申购、定期定额投资业务的公告". The per-class table is split by PDF row extraction
  // ("下属基金份 额的交易代 001668 … / 该基金份额 是否恢复上 是 是 是 - 是 述业务").
  const bytes = require("node:fs").readFileSync(require("node:path").join(__dirname, "fixtures/huitianfu-20261222-resume-001668.pdf"));
  const rows = await huitianfu.parseResource({ bytes, contentType: "application/pdf", finalUrl: "https://www.99fund.com/announcement/zx/upload/2026/20261222/9e9dfbcfb7094178b317b0ab550b9d3d.pdf" },
    { code: "001668", name: "汇添富全球移动互联混合（QDII）人民币A", manager: "汇添富基金", index: "globalMobileInternet", currency: "CNY", shareClass: "A" },
    { kind: "notice", channel: { kind: "direct", access: "all" } }, "2026-12-23T02:21:25.349Z");
  assert.equal(rows[0].status, "open");
  assert.equal(rows[0].limitAmount, null);
  assert.equal(rows[0].effectiveDate, "2026-12-23");
  assert.deepEqual(rows[0].channel, { kind: "direct", access: "all" });
  assert.equal(rows[0].reliability.grade, "B");
});

test("Huitianfu keeps the USD share class unknown when the resumption table marks it '-'", async () => {
  const bytes = require("node:fs").readFileSync(require("node:path").join(__dirname, "fixtures/huitianfu-20261222-resume-001668.pdf"));
  const rows = await huitianfu.parseResource({ bytes, contentType: "application/pdf", finalUrl: "https://www.99fund.com/announcement/zx/upload/2026/20261222/9e9dfbcfb7094178b317b0ab550b9d3d.pdf" },
    { code: "006426", name: "汇添富全球移动互联混合（QDII）美元现汇", manager: "汇添富基金", index: "globalMobileInternet", currency: "USD", shareClass: "A" },
    { kind: "notice", channel: { kind: "direct", access: "all" } }, "2026-12-23T02:21:25.349Z");
  assert.equal(rows[0].status, "unknown");
  assert.equal(rows[0].reliability.grade, "D");
});

test("Huitianfu keeps the same-day 暂停大额申购 notice limited instead of open", async () => {
  // Same 2026-12-22 batch: 恢复申购 + 暂停大额申购(30 元/30 美元). The notice also says
  // "恢复大额申购…的具体时间将另行公告", so a naive 恢复 match would wrongly reopen the class.
  const bytes = require("node:fs").readFileSync(require("node:path").join(__dirname, "fixtures/huitianfu-20261222-limit-001668.pdf"));
  const rows = await huitianfu.parseResource({ bytes, contentType: "application/pdf", finalUrl: "https://www.99fund.com/announcement/zx/upload/2026/20261222/b1d45c130fc340e39738ae0b9258feba.pdf" },
    { code: "001668", name: "汇添富全球移动互联混合（QDII）人民币A", manager: "汇添富基金", index: "globalMobileInternet", currency: "CNY", shareClass: "A" },
    { kind: "notice", channel: { kind: "direct", access: "all" } }, "2026-12-23T02:26:25.989Z");
  assert.equal(rows[0].status, "limited");
  assert.equal(rows[0].limitAmount, 30);
  assert.equal(rows[0].effectiveDate, "2026-12-23");
});

test("Huitianfu does not infer a resumption without a per-share-class table", async () => {
  const text = "关于汇添富全球移动互联灵活配置混合型证券投资基金恢复申购业务的公告 恢复申购日 2026年12月23日 特此公告";
  const rows = await huitianfu.parseResource({ bytes: Buffer.from(text), contentType: "text/html", finalUrl: "https://www.99fund.com/notice.html" },
    { code: "001668", name: "汇添富全球移动互联混合（QDII）人民币A", manager: "汇添富基金", index: "globalMobileInternet", currency: "CNY", shareClass: "A" },
    { kind: "notice", channel: { kind: "direct", access: "all" } }, "2026-12-23T00:00:00Z");
  assert.equal(rows[0].status, "unknown");
  assert.equal(rows[0].reliability.grade, "D");
});

test("Huitianfu never turns a suspension notice into open just because it mentions 恢复", async () => {
  const text = "关于汇添富全球移动互联灵活配置混合型证券投资基金暂停申购、定期定额投资业务的公告 下属基金份额的交易代码 001668 015202 该基金份额是否暂停上述业务 是 是 暂停申购起始日 2026年10月23日 原恢复申购日作废";
  const rows = await huitianfu.parseResource({ bytes: Buffer.from(text), contentType: "text/html", finalUrl: "https://www.99fund.com/notice.html" },
    { code: "001668", name: "汇添富全球移动互联混合（QDII）人民币A", manager: "汇添富基金", index: "globalMobileInternet", currency: "CNY", shareClass: "A" },
    { kind: "notice", channel: { kind: "direct", access: "all" } }, "2026-10-31T00:00:00Z");
  assert.equal(rows[0].status, "suspended");
});

test("Southern reads the current official status API instead of a pinned notice", async () => {
  const payload = { code: "ETS-5BP00000", data: { fundlist: [
    { fundCode: "016452", fundName: "南方纳斯达克100指数发起（QDII）A", sgStatus: "1", remark: "自2026年7月9日起，本基金A类份额的大额申购（含定投和转换转入）限额调整为10元。" },
    { fundCode: "016453", fundName: "南方纳斯达克100指数发起（QDII）C", sgStatus: "0", remark: "暂停申购" }
  ] } };
  const context = { observedAt: "2026-08-29T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => ({ bytes: Buffer.from(JSON.stringify(payload)), contentType: "application/json", finalUrl: url }) };
  const rowsA = await southern.collect({ code: "016452", name: "南方纳指A", manager: "南方基金", currency: "CNY", shareClass: "A" }, context);
  const rowsC = await southern.collect({ code: "016453", name: "南方纳指C", manager: "南方基金", currency: "CNY", shareClass: "C" }, context);
  assert.equal(rowsA[0].status, "limited");
  assert.equal(rowsA[0].limitAmount, 10);
  assert.equal(rowsA[0].effectiveDate, "2026-07-09");
  assert.equal(rowsA[0].reliability.grade, "A");
  assert.equal(rowsC[0].status, "suspended");
});

test("Tianhong reads a current limit from the official fund status API", () => {
  const payload = { payload: { fundInfo: { fundCode: "018043", fundStatus: "0" }, marquees: [
    { title: "限购提示", subTitle: "自2026年8月1日起，单日单个基金账户累计申购金额不超过100元" }
  ] } };
  const parsed = tianhong.parseFundStatus(payload, { code: "018043", currency: "CNY" });
  assert.equal(parsed.status, "limited");
  assert.equal(parsed.amount, 100);
  assert.equal(parsed.effectiveDate, "2026-08-01");
});

test("Tianhong page shape changes fail closed", async () => {
  const context = { observedAt: "2026-09-01T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => ({ bytes: Buffer.from("018043 页面升级中"), contentType: "text/html", finalUrl: url }) };
  const rows = await tianhong.collect({ code: "018043", name: "天弘纳指A", manager: "天弘基金", currency: "CNY", shareClass: "A",
    officialSources: [{ url: "https://www.thfund.com.cn/fund/018043", kind: "product", channel: { kind: "direct", access: "web" } }] }, context);
  assert.equal(rows[0].status, "unknown");
  assert.equal(rows[0].limitAmount, null);
  assert.equal(rows[0].reliability.grade, "D");
});

test("Tianhong rejects a status payload for another fund code", () => {
  assert.throws(() => tianhong.parseFundStatus({ payload: { fundInfo: { fundCode: "018044", fundStatus: "0" }, marquees: [] } }, { code: "018043" }), /fund code mismatch/);
});

test("Southern does not infer suspension from a missing subscription field", () => {
  const parsed = southern.parseStatusEntry({ fundCode: "016452", remark: "" }, { code: "016452" });
  assert.equal(parsed.status, "unknown");
  const suspended = southern.parseStatusEntry({ fundCode: "016452", sgStatus: "0", remark: "限额100元" }, { code: "016452" });
  assert.equal(suspended.status, "suspended");
});

test("Wanjia separates the current direct limit from the agency limit", async () => {
  const text = "公告送出日期：2026年9月9日 暂停大额申购起始日 2026年9月9日 下属分级基金的交易代码 019441 019442 下属分级基金的限制申购金额（单位：人民币元）5,000 5,000 万家纳斯达克100指数发起式（QDII）A类份额和C类份额代销渠道单日单个基金账户累计金额限制调整为5,000元；本公司直销渠道单日单个基金账户累计金额限制为2 0,000元（A类、C类份额分别计算）。";
  const context = { observedAt: "2026-09-09T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => ({ bytes: Buffer.from(text), contentType: "text/html", finalUrl: url }) };
  for (const [code, shareClass] of [["019441", "A"], ["019442", "C"]]) {
    const rows = await wanjia.collect({ code, name: `万家纳指${shareClass}`, manager: "万家基金", currency: "CNY", shareClass,
      officialSources: [{ url: "https://www.wjasset.com/x", kind: "notice" }] }, context);
    assert.equal(rows[0].status, "limited");
    assert.equal(rows[0].limitAmount, 20000);
    assert.equal(rows[0].effectiveDate, "2026-09-09");
    assert.equal(rows[0].channel.kind, "direct");
  }
});

test("Wanjia channel-split notice shape changes fail closed", async () => {
  const text = "019441 019442 下属分级基金的限制申购金额（单位：人民币元）5,000 5,000 暂停大额申购 代销渠道累计金额限制为5,000元；直销渠道额度请见销售页面。";
  const context = { observedAt: "2026-09-09T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => ({ bytes: Buffer.from(text), contentType: "text/html", finalUrl: url }) };
  const rows = await wanjia.collect({ code: "019441", name: "万家纳指A", manager: "万家基金", currency: "CNY", shareClass: "A",
    officialSources: [{ url: "https://www.wjasset.com/x", kind: "notice" }] }, context);
  assert.equal(rows[0].status, "unknown");
  assert.equal(rows[0].limitAmount, null);
  assert.equal(rows[0].reliability.grade, "D");
});

test("Wanjia all-channel wording binds the direct entry to the same amount", async () => {
  const text = "公告送出日期：2026年12月11日 下属分级基金的交易代码 019441 019442 031256 下属分级基金的限制申购（含定期定额投资）金额（单位：人民币元）5 5 - 决定自2026年12月11日起，A类份额和C类份额全渠道（本公司直销和代销渠道）单日单个基金账户单笔或多笔申购（含定期定额投资）累计金额限制调整为5元（不含5元）（A类、C类份额不合并计算）。";
  const context = { observedAt: "2026-12-11T02:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => ({ bytes: Buffer.from(text), contentType: "text/html", finalUrl: url }) };
  for (const [code, shareClass] of [["019441", "A"], ["019442", "C"]]) {
    const rows = await wanjia.collect({ code, name: `万家纳指${shareClass}`, manager: "万家基金", currency: "CNY", shareClass,
      officialSources: [{ url: "https://www.wjasset.com/x", kind: "notice" }] }, context);
    assert.equal(rows[0].status, "limited");
    assert.equal(rows[0].limitAmount, 5);
    assert.equal(rows[0].effectiveDate, "2026-12-11");
    assert.equal(rows[0].channel.kind, "direct");
  }
});

test("Wanjia prefers an explicit direct amount over the all-channel clause", async () => {
  const text = "019441 019442 下属分级基金的限制申购金额（单位：人民币元）5 5 暂停大额申购 全渠道（本公司直销和代销渠道）说明；代销渠道单日单个基金账户累计金额限制调整为5元；本公司直销渠道单日单个基金账户累计金额限制仍为100元（A类、C类份额分别计算）。";
  const context = { observedAt: "2026-10-21T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => ({ bytes: Buffer.from(text), contentType: "text/html", finalUrl: url }) };
  const rows = await wanjia.collect({ code: "019441", name: "万家纳指A", manager: "万家基金", currency: "CNY", shareClass: "A",
    officialSources: [{ url: "https://www.wjasset.com/x", kind: "notice" }] }, context);
  assert.equal(rows[0].status, "limited");
  assert.equal(rows[0].limitAmount, 100);
});

test("Wanjia does not turn an agency-only amount into a direct all-channel limit", async () => {
  const text = "019441 下属分级基金的限制申购金额（单位：人民币元）5 暂停大额申购 代销渠道单日单个基金账户累计金额限制调整为5元，全渠道暂停大额申购。";
  const context = { observedAt: "2026-12-11T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => ({ bytes: Buffer.from(text), contentType: "text/html", finalUrl: url }) };
  const rows = await wanjia.collect({ code: "019441", name: "万家纳指A", manager: "万家基金", currency: "CNY", shareClass: "A",
    officialSources: [{ url: "https://www.wjasset.com/x", kind: "notice" }] }, context);
  assert.equal(rows[0].status, "unknown");
  assert.equal(rows[0].limitAmount, null);
  assert.equal(rows[0].reliability.grade, "D");
});

test("Wanjia config follows the official notice index instead of pinning an old PDF", () => {
  const config = require("../config/funds.example.json");
  for (const code of ["019441", "019442"]) {
    const fund = config.funds.find((item) => item.code === code);
    assert.equal(fund.officialSources.length, 1);
    assert.equal(fund.officialSources[0].kind, "notice-index");
    assert.equal(fund.officialSources[0].followLinks, true);
    assert.doesNotMatch(fund.officialSources[0].url, /\.pdf$/i);
  }
});

test("new manager adapters are registered", () => {
  for (const id of ["guotai", "baoying", "huataipb", "ccb", "jpmorgan", "wanjia", "tianhong", "igwfmc", "chinaamc"]) assert.ok(adapters[id], id);
});

test("every configured fund has a secure official direct website entry", () => {
  const config = require("../config/funds.example.json");
  for (const fund of config.funds) {
    const adapter = adapters[fund.adapter];
    const salesUrl = adapter.salesUrl(fund);
    const parsed = new URL(salesUrl);
    assert.equal(parsed.protocol, fund.adapter === "baoying" ? "http:" : "https:", fund.code);
    assert.ok(adapter.allowedHosts.some((host) => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`)), `${fund.code} ${parsed.hostname}`);
    assert.doesNotMatch(parsed.pathname, /\.pdf$/i, fund.code);
    // A helper that expects a bare code but receives the fund object renders
    // "product_code=[object Object]" as a working URL — valid to `new URL`, useless to a buyer.
    assert.ok(decodeURIComponent(parsed.href).includes(fund.code), `${fund.code} sales entry must reference its own fund code: ${salesUrl}`);
  }
});

test("every configured fund has an explicit active/passive strategy", () => {
  const config = require("../config/funds.example.json");
  assert.ok(config.funds.every((fund) => ["active", "passive"].includes(fund.strategy)));
  assert.deepEqual(config.funds.filter((fund) => fund.strategy === "active").map((fund) => fund.code), ["001668", "005698"]);
});

test("ChinaAMC reads the direct CNY limit from the latest purchase-limit notice", () => {
  const text = "华夏全球科技先锋混合型证券投资基金（QDII）调整申购及定期定额申购业务上限的公告 即自2026年7月21日起，单个投资者通过本公司直销机构单日累计申购（含定期定额申购）申请华夏全球科技先锋混合（QDII）A（人民币）或华夏全球科技先锋混合（QDII）C的金额各类别均应不超过人民币1万元，单个投资者通过本公司直销机构单日累计申购申请华夏全球科技先锋混合（QDII）A（美元现钞）或A（美元现汇）的金额均应不超过1,600美元；单个投资者通过代销机构单日累计申购（含定期定额申购）申请A（人民币）或C的金额各类别均应不超过人民币5,000元。";
  assert.deepEqual(chinaamc.parseFundAmount(text, { code: "005698", currency: "CNY" }), { amount: 10000, currency: "CNY" });
  assert.deepEqual(chinaamc.parseFundAmount(text, { code: "005698", currency: "USD" }), { amount: 1600, currency: "USD" });
});

test("ChinaAMC discovers purchase-limit notices from its official notice list", () => {
  const html = `
    <div class="li middle-box"><div class="middle-cont"><div class="div">
      <div class="item"><a href="../c/2026-07-21/994290.shtml">华夏全球科技先锋混合型证券投资基金（QDII）调整申购及定期定额申购业务上限的公告</a></div>
      <div class="item">2026-07-21</div>
    </div></div></div>
    <div class="li middle-box"><div class="middle-cont"><div class="div">
      <div class="item"><a href="../c/2026-01-14/921497.shtml">华夏全球科技先锋混合型证券投资基金（QDII）在境外主要投资场所2026年节假日暂停申购、赎回等业务的公告</a></div>
      <div class="item">2026-01-14</div>
    </div></div></div>`;
  const candidates = chinaamc.discoverNoticeCandidates(html, "https://fund.chinaamc.com/product/publishGgList.do?fundcode=005698");
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].url, "https://fund.chinaamc.com/c/2026-07-21/994290.shtml");
  assert.equal(candidates[0].publishedAt, "2026-07-21");
});

test("ChinaAMC uses the official limit notice instead of the open product label", async () => {
  const notice = "华夏全球科技先锋混合型证券投资基金（QDII）调整申购及定期定额申购业务上限的公告 公告日期：2026-07-21 即自2026年7月21日起，单个投资者通过本公司直销机构单日累计申购申请华夏全球科技先锋混合（QDII）A（人民币）的金额应不超过人民币1万元；通过代销机构单日累计申购的金额应不超过人民币5,000元。";
  const list = `<div class="li middle-box"><div class="middle-cont"><div class="div"><div class="item"><a href="../c/2026-07-21/994290.shtml">华夏全球科技先锋混合型证券投资基金（QDII）调整申购及定期定额申购业务上限的公告</a></div><div class="item">2026-07-21</div></div></div></div>`;
  const context = { observedAt: "2026-10-31T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => {
      if (url.includes("publishGgList.do")) return { bytes: Buffer.from(list), contentType: "text/html", finalUrl: url };
      return { bytes: Buffer.from(notice), contentType: "text/html", finalUrl: url };
    } };
  const rows = await chinaamc.collect({ code: "005698", name: "华夏全球科技先锋混合（QDII）A人民币", manager: "华夏基金", index: "globalTechnology", currency: "CNY", shareClass: "A",
    officialSources: [{ url: "https://fund.chinaamc.com/product/publishGgList.do?fundcode=005698", kind: "notice-index", followLinks: true }] }, context);
  const direct = rows.find((row) => row.channel.kind === "direct" && row.reliability.grade === "B");
  assert.equal(direct.status, "limited");
  assert.equal(direct.limitAmount, 10000);
  assert.match(direct.source.url, /994290\.shtml/);
});

test("config tracks 广发美元A Nasdaq-100 share 000055", () => {
  const config = require("../config/funds.example.json");
  const fund = config.funds.find((item) => item.code === "000055");
  assert.deepEqual(fund && {
    name: fund.name,
    manager: fund.manager,
    adapter: fund.adapter,
    currency: fund.currency,
    shareClass: fund.shareClass,
    source: fund.officialSources[0]
  }, {
    name: "广发纳指100ETF联接（QDII）美元A",
    manager: "广发基金",
    adapter: "gf",
    currency: "USD",
    shareClass: "A",
    source: {
      url: "https://www.gffunds.com.cn/funds/?fundcode=000055",
      kind: "product",
      channel: { kind: "direct", access: "all" }
    }
  });
});

test("景顺长城 adapter parses a closed official subscription status", async () => {
  const context = { observedAt: "2026-09-06T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => ({ bytes: Buffer.from("017091 申购状态：关闭 赎回状态：开放"), contentType: "text/html", finalUrl: url }) };
  const rows = await igwfmc.collect({ code: "017091", name: "景顺长城纳斯达克科技ETF联接（QDII）A人民币", manager: "景顺长城基金", index: "nasdaqTechnology", currency: "CNY", shareClass: "A",
    officialSources: [{ url: "https://www.igwfmc.com/main/jjcp/product/017091/detail.html", kind: "product", channel: { kind: "direct", access: "all" } }] }, context);
  assert.equal(rows[0].status, "suspended");
  assert.equal(rows[0].index, "nasdaqTechnology");
  assert.equal(rows[0].currency, "CNY");
  assert.equal(rows[0].reliability.grade, "A");
});

test("config tracks 景顺长城 Nasdaq technology A/C/E RMB shares", () => {
  const config = require("../config/funds.example.json");
  const shares = [["017091", "A"], ["017093", "C"], ["019118", "E"]];
  for (const [code, shareClass] of shares) {
    const fund = config.funds.find((item) => item.code === code);
    assert.deepEqual(fund && {
      name: fund.name,
      manager: fund.manager,
      adapter: fund.adapter,
      index: fund.index,
      currency: fund.currency,
      shareClass: fund.shareClass,
      source: fund.officialSources[0]
    }, {
      name: `景顺长城纳斯达克科技ETF联接（QDII）${shareClass}人民币`,
      manager: "景顺长城基金",
      adapter: "igwfmc",
      index: "nasdaqTechnology",
      currency: "CNY",
      shareClass,
      source: {
        url: `https://www.igwfmc.com/main/jjcp/product/${code}/detail.html`,
        kind: "product",
        channel: { kind: "direct", access: "all" }
      }
    }, code);
    assert.deepEqual(config.portfolioMappings[code], { portfolioCode: "景顺长城纳指科技ETF", sourceCode: "159509", exposure: "look-through" }, code);
  }
});

test("config tracks 汇添富全球移动互联人民币A share 001668", () => {
  const config = require("../config/funds.example.json");
  const fund = config.funds.find((item) => item.code === "001668");
  assert.deepEqual(fund && {
    name: fund.name,
    manager: fund.manager,
    adapter: fund.adapter,
    index: fund.index,
    currency: fund.currency,
    shareClass: fund.shareClass,
    source: fund.officialSources[0]
  }, {
    name: "汇添富全球移动互联混合（QDII）人民币A",
    manager: "汇添富基金",
    adapter: "huitianfu",
    index: "globalMobileInternet",
    currency: "CNY",
    shareClass: "A",
    source: {
      url: "https://www.99fund.com/main/products/pofund/001668/fundgg.shtml",
      kind: "notice-index",
      followLinks: true
    }
  });
});

test("config tracks 华夏全球科技先锋人民币A share 005698", () => {
  const config = require("../config/funds.example.json");
  const fund = config.funds.find((item) => item.code === "005698");
  assert.deepEqual(fund && {
    name: fund.name,
    manager: fund.manager,
    adapter: fund.adapter,
    index: fund.index,
    currency: fund.currency,
    shareClass: fund.shareClass,
    source: fund.officialSources[0]
  }, {
    name: "华夏全球科技先锋混合（QDII）A人民币",
    manager: "华夏基金",
    adapter: "chinaamc",
    index: "globalTechnology",
    currency: "CNY",
    shareClass: "A",
    source: {
      url: "https://fund.chinaamc.com/product/publishGgList.do?fundcode=005698",
      kind: "notice-index",
      followLinks: true
    }
  });
});

test("Ccb reads the direct-channel limit from the attached Word notice", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { resourceToText } = require("../src/parser");
  const ccb = require("../src/adapters/ccb");
  const bytes = fs.readFileSync(path.join(__dirname, "fixtures", "ccb-notice.doc"));
  const text = await resourceToText({ bytes, contentType: "application/msword", finalUrl: "https://www.ccbfund.cn/notice.doc" });
  assert.match(text, /下属分级基金的交易代码/);
  assert.deepEqual(ccb.parseAmount(text, { code: "539001", currency: "CNY" }), { amount: 10000, currency: "CNY" });
  assert.deepEqual(ccb.parseAmount(text, { code: "012752", currency: "CNY" }), { amount: 10000, currency: "CNY" });
  const currentText = `${text} 公告送出日期：2026年8月19日 暂停大额申购起始日 2026年8月20日 其他需要提示的事项 （2）针对在建信基金直销渠道投资建信纳斯达克100指数型证券投资基金（QDII）人民币份额（基金代码：539001（A类）、012752（C类））的情况，如投资者单日单个基金账户单笔或多笔累计申购、定投金额高于50元（不同份额分别计算），本基金管理人有权拒绝高于50元的部分金额。`;
  assert.deepEqual(ccb.parseAmount(currentText, { code: "012752", currency: "CNY" }), { amount: 50, currency: "CNY" });
  const context = { observedAt: "2026-10-31T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => {
      if (url.includes("/website/v1/api/fund/notice")) return { bytes: Buffer.from(JSON.stringify({ data: { content: [
        { date: "2026-08-12", cntId: 303418, title: "建信纳斯达克100指数型证券投资基金（QDII）在直销渠道暂停大额申购、定期定额投资公告" },
        { date: "2026-08-19", cntId: 303658, title: "建信纳斯达克100指数型证券投资基金（QDII）暂停大额申购、定期定额投资公告" }
      ] } })), contentType: "application/json", finalUrl: url };
      if (url.includes("303658.html")) return { bytes: Buffer.from('<a href="/notice/current.doc">附件</a>'), contentType: "text/html", finalUrl: url };
      return { bytes: Buffer.from(currentText), contentType: "text/html", finalUrl: `${url}.html` };
    } };
  const rows = await ccb.collect({ code: "012752", name: "建信纳指C", manager: "建信基金", currency: "CNY", shareClass: "C",
    officialSources: [{ url: "https://www.ccbfund.cn/website/v1/api/fund/notice?fundCode=012752", kind: "notice-index" }] }, context);
  assert.equal(rows[0].status, "limited");
  assert.equal(rows[0].limitAmount, 50);
  assert.equal(rows[0].effectiveDate, "2026-08-20");
  assert.equal(rows[0].reliability.grade, "B");
  const aRows = await ccb.collect({ code: "539001", name: "建信纳指A", manager: "建信基金", currency: "CNY", shareClass: "A",
    officialSources: [{ url: "https://www.ccbfund.cn/website/v1/api/fund/notice?fundCode=539001", kind: "notice-index" }] }, context);
  assert.equal(aRows[0].status, "limited");
  assert.equal(aRows[0].limitAmount, 50);
  assert.equal(aRows[0].effectiveDate, "2026-08-20");
});

test("Ccb scopes a share-class-only notice to that class", () => {
  const ccb = require("../src/adapters/ccb");
  const resource = { bytes: Buffer.from(JSON.stringify({ data: { content: [
    { date: "2026-12-11", cntId: 307782, title: "建信纳斯达克100指数型证券投资基金（QDII）T类基金份额暂停大额申购、定期定额投资公告" },
    { date: "2026-08-19", cntId: 303656, title: "建信纳斯达克100指数型证券投资基金（QDII）暂停大额申购、定期定额投资公告" }
  ] } })) };
  const [tNotice, fundNotice] = ccb.discoverNoticeCandidates(resource);
  assert.deepEqual(tNotice.shareClasses, ["T"]);
  assert.deepEqual(fundNotice.shareClasses, []);
});

test("Ccb reads the D-class all-channel limit when the direct clause omits D", async () => {
  const ccb = require("../src/adapters/ccb");
  const noticeText = "建信纳斯达克100指数型证券投资基金（QDII）暂停大额申购、定期定额投资公告 公告送出日期：2026年8月19日 暂停大额申购起始日 2026年8月20日 下属分级基金的交易代码 012751 539001 012753 012752 023422 该分级基金是否暂停大额申购、定期定额投资 是 是 是 是 是 下属分级基金的限制申购金额 1美元 10元 1美元 10元 10元 下属分级基金的限制定期定额投资金额 1美元 10元 1美元 10元 10元 （2）针对在建信基金直销渠道投资建信纳斯达克100指数型证券投资基金（QDII）人民币份额（基金代码：539001（A类）、012752（C类））的情况，如投资者单日单个基金账户单笔或多笔累计申购、定投金额高于50元（不同份额分别计算），本基金管理人有权拒绝高于50元的部分金额。";
  assert.deepEqual(ccb.parseAmount(noticeText, { code: "023422", currency: "CNY" }), { amount: 10, currency: "CNY" });
  assert.deepEqual(ccb.parseAmount(noticeText, { code: "012752", currency: "CNY" }), { amount: 50, currency: "CNY" });
  const page = (items) => ({ bytes: Buffer.from(JSON.stringify({ data: { content: items } })), contentType: "application/json" });
  const health = { candidatesDiscovered: 0, newNotices: 0, parsedNotices: 0, rejectedNotices: 0, conflicts: 0, cacheFallbacks: 0, staleTimelines: 0, timelines: [] };
  const context = { observedAt: "2026-12-11T02:00:00Z", warnings: [], timeoutMs: 10, noticeHealth: health,
    fetchResource: async (url) => {
      if (url.includes("/website/v1/api/fund/notice")) return { ...page([
        { date: "2026-12-11", cntId: 307782, title: "建信纳斯达克100指数型证券投资基金（QDII）T类基金份额暂停大额申购、定期定额投资公告" },
        { date: "2026-08-19", cntId: 303656, title: "建信纳斯达克100指数型证券投资基金（QDII）暂停大额申购、定期定额投资公告" }
      ]), finalUrl: url };
      if (url.endsWith(".html")) return { bytes: Buffer.from('<a href="/resource/notice/current.doc">附件</a>'), contentType: "text/html", finalUrl: url };
      return { bytes: Buffer.from(noticeText), contentType: "text/html", finalUrl: "https://www.ccbfund.cn/resource/notice/current.html" };
    } };
  const rows = await ccb.collect({ code: "023422", name: "建信纳指D", manager: "建信基金", currency: "CNY", shareClass: "D",
    officialSources: [{ url: "https://www.ccbfund.cn/website/v1/api/fund/notice?fundCode=023422&page=1", kind: "notice-index" }] }, context);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "limited");
  assert.equal(rows[0].limitAmount, 10);
  assert.equal(rows[0].shareClass, "D");
  assert.equal(rows[0].effectiveDate, "2026-08-20");
  assert.equal(rows[0].reliability.grade, "B");
});

test("Ccb keeps the A/C limit when the newest notice only covers the T class", async () => {
  const ccb = require("../src/adapters/ccb");
  const noticeText = "建信纳斯达克100指数型证券投资基金（QDII）暂停大额申购、定期定额投资公告 公告送出日期：2026年8月19日 暂停大额申购起始日 2026年8月20日 下属分级基金的交易代码 012751 539001 012753 012752 023422 下属分级基金的限制申购金额 1美元 10元 1美元 10元 10元 （2）针对在建信基金直销渠道投资建信纳斯达克100指数型证券投资基金（QDII）人民币份额（基金代码：539001（A类）、012752（C类））的情况，如投资者单日单个基金账户单笔或多笔累计申购、定投金额高于50元（不同份额分别计算），本基金管理人有权拒绝高于50元的部分金额。";
  const page = (items) => ({ bytes: Buffer.from(JSON.stringify({ data: { content: items } })), contentType: "application/json" });
  const tNotice = { date: "2026-12-11", cntId: 307782, title: "建信纳斯达克100指数型证券投资基金（QDII）T类基金份额暂停大额申购、定期定额投资公告" };
  const fundNotice = { date: "2026-08-19", cntId: 303656, title: "建信纳斯达克100指数型证券投资基金（QDII）暂停大额申购、定期定额投资公告" };
  const health = { candidatesDiscovered: 0, newNotices: 0, parsedNotices: 0, rejectedNotices: 0, conflicts: 0, cacheFallbacks: 0, staleTimelines: 0, timelines: [] };
  const context = { observedAt: "2026-12-11T02:00:00Z", warnings: [], timeoutMs: 10, noticeHealth: health,
    fetchResource: async (url) => {
      if (url.includes("/website/v1/api/fund/notice")) return { ...page(/page=2/.test(url) ? [fundNotice] : [tNotice]), finalUrl: url };
      if (url.endsWith(".html")) return { bytes: Buffer.from('<a href="/resource/notice/current.doc">附件</a>'), contentType: "text/html", finalUrl: url };
      return { bytes: Buffer.from(noticeText), contentType: "text/html", finalUrl: "https://www.ccbfund.cn/resource/notice/current.html" };
    } };
  const rows = await ccb.collect({ code: "012752", name: "建信纳指C", manager: "建信基金", currency: "CNY", shareClass: "C",
    officialSources: [{ url: "https://www.ccbfund.cn/website/v1/api/fund/notice?fundCode=012752&page=1", kind: "notice-index" }] }, context);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "limited");
  assert.equal(rows[0].limitAmount, 50);
  assert.equal(rows[0].effectiveDate, "2026-08-20");
  assert.equal(health.timelines[0].status, "current");
  assert.equal(context.warnings.length, 0);
});

test("Ccb selects the newest applicable limit notice and ignores later sales notices", () => {
  const ccb = require("../src/adapters/ccb");
  const resource = { bytes: Buffer.from(JSON.stringify({ data: { content: [
    { date: "2026-10-28", cntId: 306846, title: "关于新增证券公司为建信纳斯达克100指数型证券投资基金（QDII）销售机构的公告" },
    { date: "2026-08-12", cntId: 303418, title: "建信纳斯达克100指数型证券投资基金（QDII）在直销渠道暂停大额申购、定期定额投资公告" },
    { date: "2026-08-19", cntId: 303658, title: "建信纳斯达克100指数型证券投资基金（QDII）暂停大额申购、定期定额投资公告" }
  ] } })) };
  assert.deepEqual(ccb.latestLimitNotice(resource), { date: "2026-08-19", cntId: 303658, title: "建信纳斯达克100指数型证券投资基金（QDII）暂停大额申购、定期定额投资公告" });
  const candidates = ccb.discoverNoticeCandidates(resource);
  assert.deepEqual(candidates.map((item) => item.publishedAt), ["2026-08-12", "2026-08-19"]);
});


test("Gf picks the latest applicable official notice for the share class", () => {
  const notices = `var FundPost4 = {"RECORDS":[
    {"DOCTITLE":"广发基金管理有限公司关于旗下基金2026年第3季度报告提示性公告","DOCPUBURL":"http://www.gffunds.com.cn/q3.pdf","DOCRELTIME":"2026.10.27 08:45:00"},
    {"DOCTITLE":"关于广发纳斯达克100交易型开放式指数证券投资基金联接基金（QDII）继续暂停申购（包含转换转入、定期定额及不定额投资）业务的提示性公告","DOCPUBURL":"http://www.gffunds.com.cn/jjgg/zdsj/202610/P020261029315000918826.pdf","DOCRELTIME":"2026.10.29 08:44:00"},
    {"DOCTITLE":"关于广发纳斯达克100交易型开放式指数证券投资基金联接基金（QDII）人民币份额暂停申购（含转换转入、定期定额和不定额投资）业务的公告","DOCPUBURL":"http://www.gffunds.com.cn/jjgg/zdsj/202610/P020261014313441350967.pdf","DOCRELTIME":"2026.10.14 08:42:00"},
    {"DOCTITLE":"关于广发纳斯达克100交易型开放式指数证券投资基金联接基金（QDII）人民币份额恢复申购（含转换转入、定期定额和不定额投资）业务的公告","DOCPUBURL":"http://www.gffunds.com.cn/jjgg/zdsj/202610/P020261012571415396720.pdf","DOCRELTIME":"2026.10.12 15:52:00"},
    {"DOCTITLE":"关于广发纳斯达克100交易型开放式指数证券投资基金联接基金（QDII）美元份额暂停申购（含定期定额和不定额投资）业务的公告","DOCPUBURL":"http://www.gffunds.com.cn/jjgg/zdsj/202609/P020260910307983942745.pdf","DOCRELTIME":"2026.09.10 08:33:00"}
  ]};`;
  for (const currency of ["USD", "CNY"]) {
    const notice = gf.pickLatestNotice(notices, { code: currency === "USD" ? "000055" : "270042", currency });
    assert.equal(notice.url, "http://www.gffunds.com.cn/jjgg/zdsj/202610/P020261029315000918826.pdf");
    assert.equal(notice.date, "2026-10-29");
  }
  const scoped = `var FundPost4 = {"RECORDS":[
    {"DOCTITLE":"关于广发纳斯达克100交易型开放式指数证券投资基金联接基金（QDII）人民币份额恢复申购（含转换转入、定期定额和不定额投资）业务的公告","DOCPUBURL":"http://www.gffunds.com.cn/resume-rmb.pdf","DOCRELTIME":"2026.10.12 15:52:00"},
    {"DOCTITLE":"关于广发纳斯达克100交易型开放式指数证券投资基金联接基金（QDII）美元份额暂停申购（含定期定额和不定额投资）业务的公告","DOCPUBURL":"http://www.gffunds.com.cn/suspend-usd.pdf","DOCRELTIME":"2026.09.10 08:33:00"}
  ]};`;
  assert.equal(gf.pickLatestNotice(scoped, { code: "000055", currency: "USD" }).url, "http://www.gffunds.com.cn/suspend-usd.pdf");
  assert.equal(gf.pickLatestNotice(scoped, { code: "270042", currency: "CNY" }).url, "http://www.gffunds.com.cn/resume-rmb.pdf");
});

test("Gf discovers normalized notice candidates for the event pipeline", () => {
  const notices = `var FundPost4 = {"RECORDS":[
    {"DOCTITLE":"关于广发纳斯达克100交易型开放式指数证券投资基金联接基金（QDII）人民币份额恢复申购业务的公告","DOCPUBURL":"http://www.gffunds.com.cn/resume.pdf","DOCRELTIME":"2026.10.12 15:52:00"},
    {"DOCTITLE":"关于广发纳斯达克100交易型开放式指数证券投资基金联接基金（QDII）美元份额暂停申购业务的公告","DOCPUBURL":"http://www.gffunds.com.cn/usd.pdf","DOCRELTIME":"2026.09.10 08:33:00"}
  ]};`;
  const candidates = gf.discoverNoticeCandidates(notices, { code: "270042", currency: "CNY" });
  assert.equal(candidates.length, 1);
  assert.deepEqual(candidates[0], {
    manager: "广发基金",
    title: "关于广发纳斯达克100交易型开放式指数证券投资基金联接基金（QDII）人民币份额恢复申购业务的公告",
    url: "https://www.gffunds.com.cn/resume.pdf",
    publishedAt: "2026-10-12",
    fundCodes: [],
    currencyScope: "CNY",
    shareClasses: [],
    eventHint: "resume"
  });
});

test("Huitianfu discovers purchase notices from its public POST response", () => {
  const html = `<table><tr><td><a href="/main/a/20260924/12867748.shtml?v=1">关于汇添富纳斯达克100ETF发起式联接（QDII）暂停申购业务的公告</a></td><td>2026-09-24</td><td><a href="/cgi-bin/fundproduct/FundProductAction?function=DownLoad&amp;downId=12867748">下载</a></td></tr>
    <tr><td><a href="/main/a/report.shtml">汇添富纳斯达克100ETF联接2026年季度报告</a></td><td>2026-10-27</td><td><a href="/download-report">下载</a></td></tr></table>`;
  const candidates = huitianfu.discoverNoticeCandidates(html, "https://www.99fund.com/cgi-bin/news/Article");
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].url, "https://www.99fund.com/main/a/20260924/12867748.shtml?v=1");
  assert.equal(candidates[0].publishedAt, "2026-09-24");
  assert.equal(candidates[0].eventHint, "suspend-all");
});

test("Wanjia associates each purchase notice with its adjacent date", () => {
  const html = `<div class="m-advisory-wj-news-item clearfix"><div class="fn-left"><a href="/upload/pdf/latest.pdf" title="关于万家纳斯达克100指数型发起式证券投资基金（QDII）调整大额申购业务金额限制的公告">公告</a></div><div class="fn-right m-advisory-wj-news-item-time">2026-10-21</div></div>
    <div class="m-advisory-wj-news-item clearfix"><div><a href="/upload/pdf/report.pdf" title="万家纳斯达克100指数基金季度报告">报告</a></div><div class="fn-right m-advisory-wj-news-item-time">2026-10-27</div></div>`;
  const candidates = wanjia.discoverNoticeCandidates(html, "https://www.wjasset.com/products/x/index.html");
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].url, "https://www.wjasset.com/upload/pdf/latest.pdf");
  assert.equal(candidates[0].publishedAt, "2026-10-21");
});


test("Baoying picks the latest fund-level limit notice and ignores holiday notices", () => {
  const payload = { data: { list: [
    { title: "宝盈纳斯达克100指数型发起式证券投资基金（QDII）2026年第3季度报告", pubDate: "2026-10-27 08:30:01", attachmentUrl: "/q3.pdf" },
    { title: "宝盈纳斯达克100指数型发起式证券投资基金（QDII）2027年境外主要市场节假日及非交易日暂停申购、赎回等交易类业务的公告", pubDate: "2026-12-01 08:00:00", attachmentUrl: "/holiday.pdf" },
    { title: "宝盈纳斯达克100指数型发起式证券投资基金（QDII）调整大额申购、定期定额投资业务限制金额的公告", pubDate: "2026-09-24 08:49:58", attachmentUrl: "/limit.pdf" },
    { title: "宝盈纳斯达克100指数型发起式证券投资基金（QDII）暂停申购、定期定额投资业务的公告", pubDate: "2026-01-12 08:44:14", attachmentUrl: "/suspend.pdf" }
  ] } };
  const notice = baoying.pickLatestNotice(payload);
  assert.equal(notice.attachmentUrl, "/limit.pdf");
  assert.equal(notice.pubDate, "2026-09-24 08:49:58");
});


test("Dacheng discovers the latest official subscription notice list", () => {
  const payload = { results: [{ data: [
    { pub_date: "2026-10-27 09:00:00", title: "大成纳斯达克100交易型开放式指数证券投资基金联接基金（QDII）2026年第3季度报告", attachment_url: "/q3.pdf" },
    { pub_date: "2026-09-01 09:00:00", title: "关于旗下部分基金2026年境外主要市场节假日暂停申购赎回安排的公告", attachment_url: "/holiday.pdf" },
    { pub_date: "2026-06-03 09:00:00", title: "关于大成纳斯达克100交易型开放式指数证券投资基金联接基金（QDII）调整大额申购（含定期定额申购）的公告", attachment_url: "/limit.pdf" }
  ] }] };
  const candidates = dacheng.discoverNoticeCandidates(payload, "https://www.dcfund.com.cn");
  assert.equal(candidates[0].url, "https://www.dcfund.com.cn/limit.pdf");
  assert.equal(candidates[0].publishedAt, "2026-06-03");
});

test("Tianhong maps fundStatus 4 without pause marquee to limited", () => {
  const parsed = tianhong.parseFundStatus({
    payload: { fundInfo: { fundCode: "022523", fundStatus: "4", fundValidFlag: "1" }, marquees: [] }
  }, { code: "022523", currency: "CNY" });
  assert.equal(parsed.status, "limited");
  assert.equal(parsed.amount, null);
});

test("Tianhong treats fundValidFlag 0 as direct suspension even when fundStatus is 4", () => {
  const parsed = tianhong.parseFundStatus({
    payload: { fundInfo: { fundCode: "022523", fundStatus: "4", fundValidFlag: "0" }, marquees: [] }
  }, { code: "022523", currency: "CNY" });
  assert.equal(parsed.status, "suspended");
  assert.equal(parsed.amount, null);
});

test("Tianhong 022525 direct is suspended when official API marks fundValidFlag 0", async () => {
  const api = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/tianhong-022525-fundinfo.json"), "utf8"));
  const context = {
    observedAt: "2026-12-26T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => ({ bytes: Buffer.from(JSON.stringify(api)), contentType: "application/json", finalUrl: url })
  };
  const rows = await tianhong.collect({
    code: "022525", name: "天弘纳斯达克100指数发起（QDII）D", manager: "天弘基金", strategy: "passive", currency: "CNY", shareClass: "D",
    officialSources: [{ url: "https://ilcapp.tianhongjijin.com.cn/face2face/th/fundInfo/viewFund/022525", kind: "current-status" }]
  }, context);
  assert.equal(rows[0].status, "suspended");
  assert.equal(rows[0].limitAmount, null);
  assert.equal(rows[0].reliability.grade, "A");
  assert.equal(rows[0].salesUrl, "https://www.thfund.com.cn/fundinfo/022525");
});

test("Tianhong 022523 direct is suspended when official API marks fundValidFlag 0", async () => {
  const api = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/tianhong-022523-fundinfo.json"), "utf8"));
  const noticeText = "天弘标普500发起式证券投资基金恢复申购公告 恢复申购日 2026年9月2日 下属分级基金的交易代码 007721 007722 022523 该分级基金是否恢复申购业务 是 是 是 自2026年9月2日起恢复办理本基金的申购并于同日起限制大额申购业务即暂停本基金单个基金份额单笔金额100元以上不含100元的申购申请且单个基金账户单日累计申购单个基金份额的金额不得超过100元不含100元";
  const context = {
    observedAt: "2026-12-25T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => {
      if (String(url).includes("viewFund/022523")) return { bytes: Buffer.from(JSON.stringify(api)), contentType: "application/json", finalUrl: url };
      return { bytes: Buffer.from(`<html><body>${noticeText}</body></html>`, "utf8"), contentType: "text/html", finalUrl: url };
    }
  };
  const rows = await tianhong.collect({
    code: "022523", name: "天弘标普500发起（QDII-FOF）D", manager: "天弘基金", index: "sp500", currency: "CNY", shareClass: "D",
    statusNoticeUrl: "http://cdn-thweb.tianhongjijin.com.cn/fundnotice/dfca051dd3c690d265ddd3380bc5be5b",
    officialSources: [{ url: "https://ilcapp.tianhongjijin.com.cn/face2face/th/fundInfo/viewFund/022523", kind: "current-status" }]
  }, context);
  assert.equal(rows[0].status, "suspended");
  assert.equal(rows[0].limitAmount, null);
  assert.equal(rows[0].reliability.grade, "A");
  assert.equal(rows[0].salesUrl, "https://www.thfund.com.cn/fundinfo/022523");
  assert.equal(rows[0].source.kind, "current-status");
});

test("Tianhong reads suspension from the current official fund status API", () => {
  const payload = { payload: { fundInfo: { fundCode: "018043", fundStatus: "5" }, marquees: [
    { title: "纳指标普暂停申购", subTitle: "为保证基金平稳运作，保护投资者利益，自2026年9月21日起，该产品暂停申购及定投业务，赎回业务正常办理" }
  ] } };
  const parsed = tianhong.parseFundStatus(payload, { code: "018043", currency: "CNY" });
  assert.equal(parsed.status, "suspended");
  assert.equal(parsed.effectiveDate, "2026-09-21");
});

test("CMF discovers the latest product announcement instead of a pinned notice", () => {
  const html = [
    '<li><a class="item" href="/web/noticedetails/226718/index.html" target="_blank"><p>招商基金管理有限公司旗下基金2026年第3季度报告提示性公告</p><span class="date">2026-10-27</span></a></li>',
    '<li><a class="item" href="/web/noticedetails/226476/index.html" target="_blank"><p>关于暂停招商纳斯达克100交易型开放式指数证券投资基金发起式联接基金（QDII）申购（含定期定额投资）业务的公告</p><span class="date">2026-10-14</span></a></li>',
    '<li><a class="item" href="/web/noticedetails/226016/index.html" target="_blank"><p>关于旗下部分基金2026年9月7日因境外主要投资市场节假日暂停申购、赎回、转换、定期定额投资业务的公告</p><span class="date">2026-09-03</span></a></li>',
    '<li><a class="item" href="/web/noticedetails/226000/index.html" target="_blank"><p>关于调整招商纳斯达克100交易型开放式指数证券投资基金发起式联接基金（QDII）在直销机构大额申购（含定期定额投资）业务的公告</p><span class="date">2026-09-01</span></a></li>'
  ].join("");
  const candidates = cmf.discoverNoticeCandidates(html, "https://www.cmfchina.com/web/fundDetail/019547/index.html");
  assert.equal(candidates[0].url, "https://www.cmfchina.com/web/noticedetails/226476/index.html");
  assert.equal(candidates[0].publishedAt, "2026-10-14");
});

test("JPMorgan picks the latest official subscription-limit notice instead of a stale direct-channel notice", () => {
  const html = [
    '<div><a href="https://www.cifm.com/fund/019172/announce/202608/P020260831.pdf"><p class="title">摩根纳斯达克100指数型发起式证券投资基金(QDII)2026年中期报告</p></a><p class="category">类别: 基金公告：2026-08-31</p></div>',
    '<div><a href="https://www.cifm.com/fund/019172/announce/202607/P020260724.pdf"><p class="title">摩根纳斯达克100指数型发起式证券投资基金(QDII)调整大额申购、定期定额投资及转换转入业务限制金额的公告</p></a><p class="category">类别: 基金公告：2026-07-24</p></div>',
    '<div><a href="https://www.cifm.com/fund/019172/announce/202607/P020260709.pdf"><p class="title">摩根纳斯达克100指数型发起式证券投资基金(QDII)调整直销渠道大额申购、定期定额投资及转换转入业务限制金额的公告</p></a><p class="category">类别: 基金公告：2026-07-09</p></div>',
    '<div><a href="https://www.cifm.com/fund/019172/announce/202601/P020260109.pdf"><p class="title">摩根纳斯达克100指数型发起式证券投资基金(QDII)2026年境外主要市场节假日暂停申购、赎回、定期定额投资及转换转入业务的公告</p></a><p class="category">类别: 基金公告：2026-01-09</p></div>'
  ].join("");
  const notice = jpmorgan.pickLatestNotice(html);
  assert.equal(notice.url, "https://www.cifm.com/fund/019172/announce/202607/P020260724.pdf");
  assert.equal(notice.publishedAt, "2026-07-24");
});

test("JPMorgan prefers the fund-page batch notice when site search is stale", async () => {
  const searchHtml = '<div><a href="https://www.cifm.com/fund/017641/announce/202607/P020260724555676027312.pdf"><p class="title">摩根标普500指数型发起式证券投资基金(QDII)调整大额申购业务限制金额的公告</p></a><p class="category">类别: 基金公告：2026-07-24</p></div>';
  const fundPageHtml = '<a href="../../aboutus/xxpl/202612/P020261217515747058414.pdf"><span>摩根基金管理（中国）有限公司关于旗下部分基金调整申购、定期定额投资及转换转入业务限制规则的公告</span></a>';
  const batchPdf = fs.readFileSync(path.join(__dirname, "fixtures/jpmorgan-20261218-batch-rules.pdf"));
  const health = { candidatesDiscovered: 0, newNotices: 0, parsedNotices: 0, rejectedNotices: 0, conflicts: 0, cacheFallbacks: 0, staleTimelines: 0, timelines: [] };
  const context = { observedAt: "2026-12-25T00:00:00Z", warnings: [], timeoutMs: 10, noticeHealth: health,
    fetchResource: async (url) => {
      if (url.includes("/web/search")) return { bytes: Buffer.from(searchHtml), contentType: "text/html", finalUrl: url };
      if (url.includes("/fund/017641")) return { bytes: Buffer.from(fundPageHtml), contentType: "text/html", finalUrl: "https://www.cifm.com/fund/017641/" };
      return { bytes: batchPdf, contentType: "application/pdf", finalUrl: url };
    } };
  const rows = await jpmorgan.collect({
    code: "017641", name: "摩根标普500指数（QDII）人民币A", manager: "摩根基金", index: "sp500", currency: "CNY", shareClass: "A",
    noticeKeyword: "摩根标普500 申购",
    officialSources: [{ url: "https://www.cifm.com/fund/017641/", kind: "product", channel: { kind: "direct", access: "all" } }]
  }, context);
  const direct = rows.find((row) => row.channel.kind === "direct");
  assert.match(direct.source.url, /P020261217515747058414/);
  assert.equal(direct.status, "suspended");
  assert.equal(rows.find((row) => row.channel.kind === "agency").limitAmount, 1);
  assert.equal(health.timelines[0].status, "current");
  assert.equal(health.timelines[0].latestRelevantNotice, "2026-12-18");
  assert.equal(health.staleTimelines, 0);
});

test("JPMorgan reads the latest all-channel notice for both RMB shares", async () => {
  const searchHtml = '<div><a href="https://www.cifm.com/fund/019172/announce/202607/t20260724.html"><p class="title">摩根纳斯达克100指数型发起式证券投资基金(QDII)调整大额申购、定期定额投资及转换转入业务限制金额的公告</p></a><p class="category">类别: 基金公告：2026-07-24</p></div>';
  const noticeHtml = "019172 019173 019174 019175 限制申购金额（单位：人民币元） 10.00 暂停大额申购";
  const context = { observedAt: "2026-10-31T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => {
      if (url.includes("/web/search")) return { bytes: Buffer.from(searchHtml), contentType: "text/html", finalUrl: url };
      if (/\/fund\/\d{6}\/$/.test(url)) return { bytes: Buffer.from("<html></html>"), contentType: "text/html", finalUrl: url };
      return { bytes: Buffer.from(noticeHtml), contentType: "text/html", finalUrl: url };
    } };
  for (const [code, shareClass] of [["019172", "A"], ["019173", "C"]]) {
    const rows = await jpmorgan.collect({ code, name: `摩根纳斯达克100指数（QDII）人民币${shareClass}`, manager: "摩根基金", currency: "CNY", shareClass,
      officialSources: [{ url: "https://www.cifm.com/fund/019172/announce/202607/P020260724.pdf", kind: "notice", channel: { kind: "direct", access: "all" } }] }, context);
    assert.equal(rows[0].status, "limited");
    assert.equal(rows[0].limitAmount, 10);
    assert.equal(rows[0].reliability.grade, "B");
  }
});

test("JPMorgan search failure returns unknown instead of trusting a product label", async () => {
  const fund = { code: "019172", name: "摩根纳斯达克100指数（QDII）人民币A", manager: "摩根基金", currency: "CNY", shareClass: "A" };
  const context = { observedAt: "2026-11-10T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => {
      if (url.includes("/web/search")) throw new Error("search unavailable");
      return { bytes: Buffer.from("019172 开放申购"), contentType: "text/html", finalUrl: url };
    } };
  const rows = await jpmorgan.collect(fund, context);
  assert.equal(rows[0].status, "unknown");
  assert.equal(rows[0].reliability.grade, "D");
});

test("Guotai checks live subscription status before publishing the daily allowance", async () => {
  const html = (declare, accumulation = 100, code = "160213", subscribe = false) => [
    "var gtOptions = {",
    'limits: {"buy":{"high":100,"accumulation":' + JSON.stringify(accumulation) + '}},',
    'flags: {"subscribe_state":' + JSON.stringify(subscribe) + ',"declare_state":' + JSON.stringify(declare) + ',"closed":false},',
    "fundcode: '" + code + "',",
    'fund_status: "created"};'
  ].join("\n");
  const fund = { code: "160213", name: "国泰纳斯达克100", manager: "国泰基金", currency: "CNY", shareClass: "A" };
  const observedAt = "2026-12-07T08:41:12Z";
  for (const [body, status, amount, grade] of [
    [html(false), "suspended", null, "A"],
    [html(true), "limited", 100, "A"],
    [html(true, 10, "160213", false), "limited", 10, "A"],
    [html(true, null), "open", null, "A"],
    [html(null), "unknown", null, "D"],
    [html(true, 100, "160216"), "unknown", null, "D"],
    ["<html>layout changed</html>", "unknown", null, "D"]
  ]) {
    const rows = await guotai.collect(fund, { observedAt, warnings: [], timeoutMs: 10,
      fetchResource: async (url) => ({ bytes: Buffer.from(body), contentType: "text/html", finalUrl: url }) });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].channel.access, "web");
    assert.equal(rows[0].status, status);
    assert.equal(rows[0].limitAmount, amount);
    assert.equal(rows[0].reliability.grade, grade);
  }
});

test("Efunds reads the public product page purchase banner after the 直销 cart pages turned login-only", async () => {
  // 2026-12-24: e.efunds.com.cn/cart/aips 与 /cart/subscriptions 全部 302 到登录首页，匿名不可访问。
  // 真实页面：www.efunds.com.cn/fund/012860.shtml，横幅「暂停申购提醒 / 为了基金的平稳运作，本基金暂停申购、定投等业务」+ 购买按钮 is-disabled。
  const html = require("node:fs").readFileSync(require("node:path").join(__dirname, "fixtures/efunds-012860-official-page.html"));
  const rows = await efunds.parseResource({ bytes: html, contentType: "text/html", finalUrl: "https://www.efunds.com.cn/fund/012860.shtml" },
    { code: "012860", name: "易方达标普500指数（QDII-LOF）C人民币", manager: "易方达基金", currency: "CNY", shareClass: "C" },
    { kind: "product", channel: { kind: "direct", access: "web" } }, "2026-12-24T02:30:00Z");
  assert.equal(rows[0].status, "suspended");
  assert.equal(rows[0].limitAmount, null);
  // 页面上还有「成立日期 2021-07-19」和一堆公告日期，不能当生效日。
  assert.equal(rows[0].effectiveDate, null);
  assert.equal(rows[0].reliability.grade, "A");
  assert.deepEqual(rows[0].channel, { kind: "direct", access: "web" });
});

test("Efunds fails closed when the cart page only returns the login landing page", async () => {
  const html = require("node:fs").readFileSync(require("node:path").join(__dirname, "fixtures/efunds-login-gate.html"));
  const rows = await efunds.parseResource({ bytes: html, contentType: "text/html", finalUrl: "https://e.efunds.com.cn/" },
    { code: "012860", name: "易方达标普500指数（QDII-LOF）C人民币", manager: "易方达基金", currency: "CNY", shareClass: "C" },
    { kind: "product", channel: { kind: "direct", access: "web" } }, "2026-12-24T02:30:00Z");
  assert.equal(rows[0].status, "unknown");
  assert.equal(rows[0].reliability.grade, "D");
});

test("Efunds reads a 限大额 banner with an explicit amount as limited", async () => {
  const html = [
    '<html><body><h2><span class="fundname">易方达某基金</span>',
    '<button class="e-button e-button--yellow e-button--long">购买</button></h2>',
    '<div class="e-detail-banner__labels p-0">',
    '<span class="e-detail-banner__label">股票型</span>',
    '<span class="e-detail-banner__label e-detail-banner__label--warn">限大额</span>',
    '<div class="e-fund-pane-popover__content"><p>012860 单日累计购买上限10元</p></div>',
    '</div></section></body></html>'
  ].join("");
  const rows = await efunds.parseResource({ bytes: Buffer.from(html), contentType: "text/html", finalUrl: "https://www.efunds.com.cn/fund/012860.shtml" },
    { code: "012860", name: "易方达标普500指数（QDII-LOF）C人民币", manager: "易方达基金", currency: "CNY", shareClass: "C" },
    { kind: "product", channel: { kind: "direct", access: "web" } }, "2026-12-24T02:30:00Z");
  assert.equal(rows[0].status, "limited");
  assert.equal(rows[0].limitAmount, 10);
  assert.equal(rows[0].reliability.grade, "A");
});

test("Efunds marks a 暂停申赎 banner caused by 港股通/境外休市 as a temporary suspension", async () => {
  // 真实页面：www.efunds.com.cn/fund/005827.shtml，横幅「暂停申赎提醒 / 因港股通下午不提供服务，暂停申购、赎回等业务」。
  // 当天确实买不了（仍是 suspended），但属于当日安排，页面要标「临时暂停」。
  const html = require("node:fs").readFileSync(require("node:path").join(__dirname, "fixtures/efunds-005827-temporary-banner.html"));
  const rows = await efunds.parseResource({ bytes: html, contentType: "text/html", finalUrl: "https://www.efunds.com.cn/fund/005827.shtml" },
    { code: "005827", name: "易方达蓝筹精选混合", manager: "易方达基金", currency: "CNY", shareClass: "" },
    { kind: "product", channel: { kind: "direct", access: "web" } }, "2026-12-25T01:50:00Z");
  assert.equal(rows[0].status, "suspended");
  assert.equal(rows[0].limitAmount, null);
  assert.equal(rows[0].temporarySuspension, "港股通当日不提供服务");
  assert.equal(rows[0].reliability.grade, "A");
});

test("Efunds leaves a plain 暂停申购 banner without a 港股通/休市 reason unmarked", async () => {
  // 012860 的横幅只说「为了基金的平稳运作，本基金暂停申购、定投等业务」，这不是临时暂停，
  // 不能挂「临时」标签，否则页面会把长期暂停读成当天休市。
  const html = require("node:fs").readFileSync(require("node:path").join(__dirname, "fixtures/efunds-012860-official-page.html"));
  const rows = await efunds.parseResource({ bytes: html, contentType: "text/html", finalUrl: "https://www.efunds.com.cn/fund/012860.shtml" },
    { code: "012860", name: "易方达标普500指数（QDII-LOF）C人民币", manager: "易方达基金", currency: "CNY", shareClass: "C" },
    { kind: "product", channel: { kind: "direct", access: "web" } }, "2026-12-25T01:50:00Z");
  assert.equal(rows[0].status, "suspended");
  assert.equal(rows[0].temporarySuspension, undefined);
});

test("Efunds reads an enabled 购买 button without any alert label as open", async () => {
  const html = [
    '<html><body><h2><span class="fundname">易方达某基金</span>',
    '<button class="e-button e-button--yellow e-button--long">购买</button></h2>',
    '<div class="e-detail-banner__labels p-0">',
    '<span class="e-detail-banner__label">股票型</span>',
    '<span class="e-detail-banner__label">中风险(R3)</span>',
    '</div></section></body></html>'
  ].join("");
  const rows = await efunds.parseResource({ bytes: Buffer.from(html), contentType: "text/html", finalUrl: "https://www.efunds.com.cn/fund/012860.shtml" },
    { code: "012860", name: "易方达标普500指数（QDII-LOF）C人民币", manager: "易方达基金", currency: "CNY", shareClass: "C" },
    { kind: "product", channel: { kind: "direct", access: "web" } }, "2026-12-24T02:30:00Z");
  assert.equal(rows[0].status, "open");
  assert.equal(rows[0].limitAmount, null);
  assert.equal(rows[0].reliability.grade, "A");
});
