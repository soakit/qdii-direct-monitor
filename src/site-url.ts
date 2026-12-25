"use strict";

const LEGACY_SITE_URL = "https://tanghuaizhe.github.io/qdii-direct-monitor/";
const LEGACY_REPOSITORY_URL = "https://github.com/TangHuaiZhe/qdii-direct-monitor";

function normalizeSiteUrl(value: string): string {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";
  return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
}

function defaultSiteUrl(): string {
  const repo = String(process.env.GITHUB_REPOSITORY || "").trim();
  if (!repo.includes("/")) return LEGACY_SITE_URL;
  const [owner, name] = repo.split("/");
  return `https://${owner.toLowerCase()}.github.io/${name}/`;
}

function siteUrl(): string {
  return normalizeSiteUrl(process.env.SITE_URL || "") || defaultSiteUrl();
}

function repositoryUrl(): string {
  const repo = String(process.env.GITHUB_REPOSITORY || "").trim();
  return repo.includes("/") ? `https://github.com/${repo}` : LEGACY_REPOSITORY_URL;
}

module.exports = { siteUrl, repositoryUrl, LEGACY_SITE_URL, LEGACY_REPOSITORY_URL };