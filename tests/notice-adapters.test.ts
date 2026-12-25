"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const gf = require("../src/adapters/gf");
const wanjia = require("../src/adapters/wanjia");

test("Gf marks continued suspension notices as restriction confirmations", () => {
  const text = `var FundPost4 = {"RECORDS":[
    {"DOCTITLE":"关于广发纳斯达克100交易型开放式指数证券投资基金联接基金（QDII）继续暂停申购业务的提示性公告","DOCPUBURL":"http://www.gffunds.com.cn/confirm.pdf","DOCRELTIME":"2026.10.29 08:44:00"}
  ]};`;
  const candidate = gf.discoverNoticeCandidates(text, { code: "270042", currency: "CNY" })[0];
  assert.equal(candidate.eventHint, "confirm-restriction");
  assert.equal(candidate.cacheKey, "https://www.gffunds.com.cn/confirm.pdf#events-v4");
});

test("Wanjia parses a direct limit that remains unchanged", async () => {
  const text = "公告送出日期：2026年10月21日 下属分级基金的交易代码 019441 019442 下属分级基金的限制申购金额（单位：人民币元）5 5 代销渠道累计金额限制调整为5元；直销渠道单日单个基金账户累计金额限制仍为100元（A类、C类份额分别计算）。";
  const context = { observedAt: "2026-10-21T00:00:00Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => ({ bytes: Buffer.from(text), contentType: "text/html", finalUrl: url }) };
  for (const code of ["019441", "019442"]) {
    const rows = await wanjia.collect({ code, name: "万家纳指", manager: "万家基金", currency: "CNY", shareClass: code === "019441" ? "A" : "C",
      officialSources: [{ url: "https://www.wjasset.com/x", kind: "notice", channel: { kind: "direct", access: "all" } }] }, context);
    assert.equal(rows[0].status, "limited");
    assert.equal(rows[0].limitAmount, 100);
  }
});

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { preferEvidence } = require("../src/collector");
const { mergeEventCache } = require("../src/notice-events");
const { resourceToText } = require("../src/parser");
const { renderFundHtml } = require("../src/report");

const gfNoticeUrl = "https://www.gffunds.com.cn/jjgg/zdsj/202612/P020261204309454026971.pdf";

function gfFund(code, shareClass) {
  return { code, name: "广发纳指100联接", manager: "广发基金", adapter: "gf", currency: "CNY", shareClass };
}

test("Wanjia applies an all-channel limit from the 2026-12-11 notice PDF", async () => {
  const bytes = fs.readFileSync(path.join(__dirname, "fixtures/wanjia-20261211-all-channel-limit.pdf"));
  const context = { observedAt: "2026-12-11T02:00:00Z", warnings: [], timeoutMs: 200,
    fetchResource: async (url) => ({ bytes, contentType: "application/pdf", finalUrl: url }) };
  for (const [code, shareClass] of [["019441", "A"], ["019442", "C"]]) {
    const rows = await wanjia.collect({ code, name: "万家纳指", manager: "万家基金", currency: "CNY", shareClass,
      officialSources: [{ url: "https://www.wjasset.com/products/qdii/019441/news/report/index.html", kind: "notice-index", followLinks: true }] }, context);
    const row = rows.find((item) => item.status !== "unknown" && item.channel.kind === "direct");
    assert.ok(row, `${code} should yield a direct row`);
    assert.equal(row.status, "limited");
    assert.equal(row.limitAmount, 5);
    assert.equal(row.effectiveDate, "2026-12-11");
    assert.deepEqual(row.channel, { kind: "direct", access: "all" });
    assert.equal(row.reliability.grade, "B");
  }
});

test("the original GF PDF replaces a cached unlimited result and reaches the fund page", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qdii-gf-pdf-"));
  const bytes = fs.readFileSync(path.join(__dirname, "fixtures/gf-20261204-resume-with-limits.pdf"));
  const observedAt = "2026-12-07T01:10:00Z";
  const index = 'var FundPost4 = {"RECORDS":[{"DOCTITLE":"广发纳指100ETF联接（QDII）A类、C类及F类人民币份额恢复申购业务的公告","DOCPUBURL":"' + gfNoticeUrl + '","DOCRELTIME":"2026.12.04 08:35:00"}]};';
  let incident = "download";
  let fetches = 0;
  const context = { observedAt, warnings: [], eventCacheDir: root, timeoutMs: 100,
    fetchResource: async (url) => {
      if (url === gfNoticeUrl) {
        fetches += 1;
        if (incident === "download") throw new Error("temporary network failure");
        if (incident === "parse") return { bytes: Buffer.from("270042 006479 恢复申购"), contentType: "text/html", finalUrl: gfNoticeUrl + ".html" };
        return { bytes, contentType: "application/pdf", finalUrl: url };
      }
      return { bytes: Buffer.from(url.includes("/web/search") ? index : "立即申购"), contentType: "text/html", finalUrl: url };
    }
  };
  try {
    for (const [code, shareClass, amount] of [["270042", "A", 5], ["006479", "C", 5], ["021778", "F", 200]]) {
      const fund = gfFund(code, shareClass);
      mergeEventCache(root, "gf", code, [{ fundCode: code, shareClass, currency: "CNY", channel: { kind: "direct", access: "all" },
        action: "resume", amount: null, effectiveAt: "2026-12-04", publishedAt: "2026-12-04", sourceUrl: gfNoticeUrl, sourceAdapter: "gf" }], observedAt);
      incident = "download";
      let rows = preferEvidence(await gf.collect(fund, context));
      assert.equal(rows[0].status, "unknown");
      assert.equal(rows[0].source.url, gfNoticeUrl);

      incident = "parse";
      rows = preferEvidence(await gf.collect(fund, context));
      assert.equal(rows[0].status, "unknown");
      assert.equal(rows[0].reliability.grade, "D");
      assert.match(renderFundHtml({ rows, observedAt }, code), /<td>待核验<\/td>/);

      incident = null;
      rows = preferEvidence(await gf.collect(fund, context));
      assert.equal(rows[0].status, "limited");
      assert.equal(rows[0].limitAmount, amount);
      assert.equal(rows[0].effectiveDate, "2026-12-04");
      const html = renderFundHtml({ rows, observedAt }, code);
      assert.match(html, new RegExp("<td>限额申购</td><td>" + amount + " 元</td>"));
      assert.doesNotMatch(html, />不限额</);
      assert.equal(preferEvidence(await gf.collect(fund, context))[0].limitAmount, amount);
    }
    assert.equal(fetches, 9);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a missing GF limit cannot borrow its neighbouring share's limit", async () => {
  const bytes = fs.readFileSync(path.join(__dirname, "fixtures/gf-20261204-resume-with-limits.pdf"));
  const text = await resourceToText({ bytes, contentType: "application/pdf", finalUrl: gfNoticeUrl });
  const damaged = text.replace(/为 5\.00 元/, "为 —");
  for (const fund of [gfFund("270042", "A"), gfFund("006479", "C"), gfFund("999999", "F")]) {
    const [row] = await gf.parseResource({ bytes: Buffer.from(damaged), contentType: "text/html", finalUrl: gfNoticeUrl + ".html" },
      fund, { kind: "notice" }, "2026-12-07T01:10:00Z");
    assert.equal(row.status, "unknown");
    assert.equal(row.limitAmount, null);
    assert.equal(row.reliability.grade, "D");
  }
});

test("a generic notice needs direct evidence before publishing an unlimited or dealer-specific amount", async () => {
  for (const [terms, expected] of [
    ["恢复申购，继续执行申购限额", "unknown"],
    ["恢复申购，取消申购金额限制", "open"],
    ["恢复申购，代销渠道单日单个基金账户申购金额不超过5元", "unknown"],
    ["恢复申购，但未取消申购金额限制", "unknown"]
  ]) {
    const [row] = await gf.parseResource({ bytes: Buffer.from("270042 自2026年12月4日起" + terms),
      contentType: "text/html", finalUrl: "https://www.gffunds.com.cn/notice.shtml" },
    gfFund("270042", "A"), { kind: "notice" }, "2026-12-07T01:10:00Z");
    assert.equal(row.status, expected);
  }
});

test("Dacheng keeps its direct limit independent of the agency limit", async () => {
  const dacheng = require("../src/adapters/dacheng");
  const text = "基金主代码000834 调整大额申购起始日 2026 年 11 月 30 日 下属基金份额的交易代码 000834 008971。" +
    "投资人通过本公司直销渠道（包含大成基金 APP 、官 网 、 微信公众号和直销柜台等）申购本基金 A 类或 C 类份额 " +
    "单日单个基金账户的申购及定期定额投资累计金额应不超过 50 元人民币，各类基金份额的申请金额单独计算。" +
    "投资人通过各代销机构申购本基金 A 类或 C 类份额单日单个基金账户的申购及定期定额投资累计金额应不超过 5 元人民币。";
  for (const [code, shareClass] of [["000834", "A"], ["008971", "C"]]) {
    for (const [terms, status, amount] of [[text, "limited", 50], [text.replace("50 元", "— 元"), "unknown", null]]) {
      const [row] = await dacheng.parseResource({ bytes: Buffer.from(terms), contentType: "text/html",
        finalUrl: "https://www.dcfund.com.cn/notice.shtml" }, { code, shareClass, currency: "CNY" },
      { kind: "notice", channel: { kind: "direct", access: "all" } }, "2026-12-07T01:10:00Z");
      assert.equal(row.status, status);
      assert.equal(row.limitAmount, amount);
      assert.equal(row.effectiveDate, "2026-11-30");
    }
  }
});

test("ChinaAMC 015299 direct-platform suspension notice suspends the direct entry", async () => {
  const chinaamc = require("../src/adapters/chinaamc");
  const bytes = fs.readFileSync(path.join(__dirname, "fixtures/chinaamc-20260807-direct-platform-suspend.pdf"));
  const observedAt = "2026-12-12T00:00:00Z";
  for (const [code, shareClass] of [["015299", "A"], ["015300", "C"]]) {
    const rows = await chinaamc.parseResource({ bytes, contentType: "application/pdf", finalUrl: "https://fund.chinaamc.com/x.pdf" },
      { code, name: "华夏纳斯达克100ETF发起式联接（QDII）", manager: "华夏基金", currency: "CNY", shareClass },
      { kind: "notice", channel: { kind: "direct", access: "all" } }, observedAt);
    assert.equal(rows.length, 1, code);
    // The notice names only the direct e-trading platform plus the counter/dealers, so the
    // suspension covers every direct entry; no quota amount may be attached.
    assert.equal(rows[0].status, "suspended");
    assert.equal(rows[0].limitAmount, null);
    assert.equal(rows[0].effectiveDate, "2026-08-10");
    assert.deepEqual(rows[0].channel, { kind: "direct", access: "all" });
  }
});

test("JPMorgan parses the 2026-12-18 batch notice with split agency and direct rules", async () => {
  const jpmorgan = require("../src/adapters/jpmorgan");
  const bytes = fs.readFileSync(path.join(__dirname, "fixtures/jpmorgan-20261218-batch-rules.pdf"));
  const observedAt = "2026-12-25T00:00:00Z";
  const pdfUrl = "https://www.cifm.com/aboutus/xxpl/202612/P020261217515747058414.pdf";
  const rowsA = await jpmorgan.parseResource({ bytes, contentType: "application/pdf", finalUrl: pdfUrl },
    { code: "017641", name: "摩根标普500指数（QDII）人民币A", manager: "摩根基金", index: "sp500", currency: "CNY", shareClass: "A" },
    { kind: "notice", channel: { kind: "direct", access: "all" } }, observedAt);
  const directA = rowsA.find((row) => row.channel.kind === "direct");
  const agencyA = rowsA.find((row) => row.channel.kind === "agency");
  assert.equal(directA.status, "suspended");
  assert.equal(directA.limitAmount, null);
  assert.equal(directA.effectiveDate, "2026-12-18");
  assert.equal(agencyA.status, "limited");
  assert.equal(agencyA.limitAmount, 1);
  const rowsC = await jpmorgan.parseResource({ bytes, contentType: "application/pdf", finalUrl: pdfUrl },
    { code: "019305", name: "摩根标普500指数（QDII）人民币C", manager: "摩根基金", index: "sp500", currency: "CNY", shareClass: "C" },
    { kind: "notice", channel: { kind: "direct", access: "all" } }, observedAt);
  assert.equal(rowsC.find((row) => row.channel.kind === "direct").status, "suspended");
  assert.equal(rowsC.find((row) => row.channel.kind === "agency").status, "suspended");
});

test("JPMorgan applies the 2026-07-24 S&P 500 limit to both RMB share classes", async () => {
  const jpmorgan = require("../src/adapters/jpmorgan");
  const bytes = fs.readFileSync(path.join(__dirname, "fixtures/jpmorgan-20260724-sp500-limit.pdf"));
  const observedAt = "2026-12-12T00:00:00Z";
  for (const [code, shareClass] of [["017641", "A"], ["019305", "C"]]) {
    const rows = await jpmorgan.parseResource({ bytes, contentType: "application/pdf", finalUrl: "https://www.cifm.com/fund/017641/announce/202607/P020260724555676027312.pdf" },
      { code, name: "摩根标普500指数（QDII）", manager: "摩根基金", currency: "CNY", shareClass },
      { kind: "notice", channel: { kind: "direct", access: "all" } }, observedAt);
    assert.equal(rows.length, 1, code);
    assert.equal(rows[0].status, "limited");
    assert.equal(rows[0].limitAmount, 10);
    assert.equal(rows[0].effectiveDate, "2026-07-27");
  }
});

test("JPMorgan keeps fund families apart when one search page lists several of them", () => {
  const jpmorgan = require("../src/adapters/jpmorgan");
  const html = [
    '<div><a href="https://www.cifm.com/fund/019172/announce/202607/A.pdf"><p class="title">摩根纳斯达克100指数型发起式证券投资基金(QDII)调整大额申购业务限制金额的公告</p></a><p class="category">类别: 基金公告：2026-07-24</p></div>',
    '<div><a href="https://www.cifm.com/fund/017641/announce/202607/B.pdf"><p class="title">摩根标普500指数型发起式证券投资基金(QDII)调整大额申购业务限制金额的公告</p></a><p class="category">类别: 基金公告：2026-07-20</p></div>'
  ].join("");
  assert.equal(jpmorgan.pickLatestNotice(html).url, "https://www.cifm.com/fund/019172/announce/202607/A.pdf");
  assert.equal(jpmorgan.pickLatestNotice(html, undefined, "摩根标普500").url, "https://www.cifm.com/fund/017641/announce/202607/B.pdf");
  const batch = [
    '<div><a href="https://www.cifm.com/aboutus/xxpl/202612/P020261217515747058414.pdf"><p class="title">摩根基金管理（中国）有限公司关于旗下部分基金调整申购、定期定额投资及转换转入业务限制规则的公告</p></a><p class="category">类别: 基金公告：2026-12-18</p></div>',
    '<div><a href="https://www.cifm.com/fund/017641/announce/202607/B.pdf"><p class="title">摩根标普500指数型发起式证券投资基金(QDII)调整大额申购业务限制金额的公告</p></a><p class="category">类别: 基金公告：2026-07-20</p></div>'
  ].join("");
  assert.equal(jpmorgan.pickLatestNotice(batch, undefined, "摩根标普500").url, "https://www.cifm.com/aboutus/xxpl/202612/P020261217515747058414.pdf");
});

test("Tianhong 007721 keeps the September suspension for the S&P 500 FOF", async () => {
  const tianhong = require("../src/adapters/tianhong");
  const bytes = fs.readFileSync(path.join(__dirname, "fixtures/tianhong-007721-fundinfo.json"));
  const observedAt = "2026-12-12T00:00:00Z";
  for (const [code, shareClass] of [["007721", "A"], ["007722", "C"]]) {
    const payload = JSON.parse(bytes.toString("utf8"));
    payload.payload = { fundInfo: { ...payload.fundInfo, fundCode: code }, marquees: payload.marquees };
    const context = { observedAt, warnings: [], timeoutMs: 10,
      fetchResource: async (url) => ({ bytes: Buffer.from(JSON.stringify(payload)), contentType: "application/json", finalUrl: url }) };
    const rows = await tianhong.collect({ code, name: "天弘标普500（QDII-FOF）", manager: "天弘基金", index: "sp500", currency: "CNY", shareClass }, context);
    assert.equal(rows[0].status, "suspended", code);
    assert.equal(rows[0].limitAmount, null);
    assert.equal(rows[0].effectiveDate, "2026-09-21");
    assert.equal(rows[0].reliability.grade, "A");
  }
});
