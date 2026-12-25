"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { LEGACY_REPOSITORY_URL, LEGACY_SITE_URL } = require("../src/site-url");

function reloadSiteUrl() {
  delete require.cache[require.resolve("../src/site-url")];
  return require("../src/site-url");
}

function withEnv(overrides, fn) {
  const previous = {};
  for (const key of Object.keys(overrides)) {
    previous[key] = process.env[key];
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }
  try {
    fn(reloadSiteUrl());
  } finally {
    for (const key of Object.keys(overrides)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    reloadSiteUrl();
  }
}

test("siteUrl prefers SITE_URL and keeps a trailing slash", () => {
  withEnv({ SITE_URL: "https://example.test/app", GITHUB_REPOSITORY: "Soakit/qdii-direct-monitor" }, ({ siteUrl }) => {
    assert.equal(siteUrl(), "https://example.test/app/");
  });
});

test("without SITE_URL the public site keeps the legacy default even in Actions", () => {
  withEnv({ SITE_URL: undefined, GITHUB_REPOSITORY: "Soakit/qdii-direct-monitor" }, ({ siteUrl, repositoryUrl }) => {
    assert.equal(siteUrl(), LEGACY_SITE_URL);
    assert.equal(repositoryUrl(), LEGACY_REPOSITORY_URL);
  });
});

test("repositoryUrl follows the deploying repo when SITE_URL is set", () => {
  withEnv({
    SITE_URL: "https://soakit.github.io/qdii-direct-monitor/",
    GITHUB_REPOSITORY: "Soakit/qdii-direct-monitor"
  }, ({ repositoryUrl }) => {
    assert.equal(repositoryUrl(), "https://github.com/Soakit/qdii-direct-monitor");
  });
});