"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { renderFundHtml, renderOnsiteFundHtml } = require("./report");
const { buildTimelines, summarizeSnapshot } = require("./timeline");
const { siteUrl } = require("./site-url");

const SITE_URL = siteUrl();
// History files are full snapshots (several hundred KB each). Read the newest slice and keep
// only the condensed per-fund points, so a 30-day timeline costs a few MB instead of hundreds.
const HISTORY_FILES = 150;

function loadTimelines(dataDir) {
  const historyDir = path.join(dataDir, "history");
  let files: string[] = [];
  try {
    files = fs.readdirSync(historyDir).filter((file) => file.endsWith(".json")).sort();
  } catch {
    return {};
  }
  const summaries: any[] = [];
  for (const file of files.slice(-HISTORY_FILES)) {
    try {
      summaries.push(summarizeSnapshot(JSON.parse(fs.readFileSync(path.join(historyDir, file), "utf8"))));
    } catch {
      // One unreadable history file must not take the whole site build down.
    }
  }
  return buildTimelines(summaries);
}

function escapeXml(value) {
  return String(value).replace(/[<>&'"]/g, (character) => ({
    "<": "&lt;",
    ">": "&gt;",
    "&": "&amp;",
    "'": "&apos;",
    '"': "&quot;"
  }[character]));
}

function buildSite(options: any = {}) {
  const dataDir = path.resolve(options.dataDir || "data");
  const siteDir = path.resolve(options.siteDir || "site");
  const socialImage = path.resolve(options.socialImage || "assets/og.png");
  const htmlSource = path.join(dataDir, "latest.html");
  const jsonSource = path.join(dataDir, "latest.json");
  for (const source of [htmlSource, jsonSource]) {
    if (!fs.existsSync(source)) throw new Error(`missing generated monitor output: ${source}`);
  }
  fs.mkdirSync(siteDir, { recursive: true });
  fs.copyFileSync(htmlSource, path.join(siteDir, "index.html"));
  fs.copyFileSync(htmlSource, path.join(siteDir, "latest.html"));
  fs.copyFileSync(jsonSource, path.join(siteDir, "latest.json"));
  if (!fs.existsSync(socialImage)) throw new Error(`missing social preview image: ${socialImage}`);
  fs.copyFileSync(socialImage, path.join(siteDir, "og.png"));
  fs.writeFileSync(path.join(siteDir, ".nojekyll"), "", "utf8");
  const payload: any = JSON.parse(fs.readFileSync(jsonSource, "utf8"));
  const timelines: Record<string, any> = loadTimelines(dataDir);
  const fundCodes = [...new Set<string>((payload.rows || [])
    .map((row) => String(row.fundCode || ""))
    .filter((code) => /^\d{6}$/.test(code)))]
    .sort();
  for (const code of fundCodes) {
    const html = renderFundHtml(payload, code, SITE_URL, timelines[code] || null);
    if (!html) continue;
    const detailPath = path.join(siteDir, "funds", code, "index.html");
    fs.mkdirSync(path.dirname(detailPath), { recursive: true });
    fs.writeFileSync(detailPath, html, "utf8");
  }

  const onsiteWarnings: string[] = [];
  const quoteCodeSet = new Set<string>();
  const quoteList: any[] = Array.isArray(payload.quotes) ? payload.quotes : [];
  for (const quote of quoteList) {
    const code = String(quote?.code || "");
    if (/^\d{6}$/.test(code)) quoteCodeSet.add(code);
  }
  const quoteCodes = [...quoteCodeSet].sort();
  const onsiteCodes: string[] = [];
  for (const code of quoteCodes) {
    let html: string | null = null;
    try {
      html = renderOnsiteFundHtml(payload, code, SITE_URL);
    } catch (error: any) {
      onsiteWarnings.push(`onsite/${code}: ${error?.message || "renderer failed"}`);
      continue;
    }
    if (!html) {
      onsiteWarnings.push(`onsite/${code}: renderer returned no page, skipped`);
      continue;
    }
    const detailPath = path.join(siteDir, "onsite", code, "index.html");
    fs.mkdirSync(path.dirname(detailPath), { recursive: true });
    fs.writeFileSync(detailPath, html, "utf8");
    onsiteCodes.push(code);
  }

  const lastmod = payload.observedAt
    ? new Date(payload.observedAt).toISOString().slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const urls = [
    SITE_URL,
    ...fundCodes.map((code) => SITE_URL + "funds/" + code + "/"),
    ...onsiteCodes.map((code) => SITE_URL + "onsite/" + code + "/")
  ];
  fs.writeFileSync(
    path.join(siteDir, "robots.txt"),
    "User-agent: *\nAllow: /\n\nSitemap: " + SITE_URL + "sitemap.xml\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(siteDir, "sitemap.xml"),
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n"
      + urls.map((url) => "  <url><loc>" + escapeXml(url) + "</loc><lastmod>" + lastmod + "</lastmod></url>").join("\n")
      + "\n</urlset>\n",
    "utf8"
  );

  return {
    siteDir,
    files: [
      "index.html",
      "latest.html",
      "latest.json",
      "og.png",
      ".nojekyll",
      "robots.txt",
      "sitemap.xml",
      ...fundCodes.map((code) => "funds/" + code + "/index.html"),
      ...onsiteCodes.map((code) => "onsite/" + code + "/index.html")
    ],
    warnings: onsiteWarnings
  };
}

if (require.main === module) console.log(JSON.stringify(buildSite(), null, 2));

module.exports = { buildSite, loadTimelines };
