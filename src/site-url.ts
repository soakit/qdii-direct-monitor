"use strict";

const LEGACY_SITE_URL = "https://tanghuaizhe.github.io/qdii-direct-monitor/";
const LEGACY_REPOSITORY_URL = "https://github.com/TangHuaiZhe/qdii-direct-monitor";

function normalizeSiteUrl(value: string): string {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";
  return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
}

function siteUrl(): string {
  return normalizeSiteUrl(process.env.SITE_URL || "") || LEGACY_SITE_URL;
}

function repositoryUrl(): string {
  const repo = String(process.env.GITHUB_REPOSITORY || "").trim();
  if (normalizeSiteUrl(process.env.SITE_URL || "") && repo.includes("/")) {
    return `https://github.com/${repo}`;
  }
  return LEGACY_REPOSITORY_URL;
}

module.exports = { siteUrl, repositoryUrl, LEGACY_SITE_URL, LEGACY_REPOSITORY_URL };