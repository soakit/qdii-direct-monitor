"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

test("siteUrl prefers SITE_URL and keeps a trailing slash", () => {
  const previous = process.env.SITE_URL;
  process.env.SITE_URL = "https://example.test/app";
  try {
    delete require.cache[require.resolve("../src/site-url")];
    const { siteUrl } = require("../src/site-url");
    assert.equal(siteUrl(), "https://example.test/app/");
  } finally {
    if (previous === undefined) delete process.env.SITE_URL;
    else process.env.SITE_URL = previous;
    delete require.cache[require.resolve("../src/site-url")];
  }
});

test("siteUrl falls back to GITHUB_REPOSITORY github.io", () => {
  const previousSite = process.env.SITE_URL;
  const previousRepo = process.env.GITHUB_REPOSITORY;
  delete process.env.SITE_URL;
  process.env.GITHUB_REPOSITORY = "Soakit/qdii-direct-monitor";
  try {
    delete require.cache[require.resolve("../src/site-url")];
    const { siteUrl, repositoryUrl } = require("../src/site-url");
    assert.equal(siteUrl(), "https://soakit.github.io/qdii-direct-monitor/");
    assert.equal(repositoryUrl(), "https://github.com/Soakit/qdii-direct-monitor");
  } finally {
    if (previousSite === undefined) delete process.env.SITE_URL;
    else process.env.SITE_URL = previousSite;
    if (previousRepo === undefined) delete process.env.GITHUB_REPOSITORY;
    else process.env.GITHUB_REPOSITORY = previousRepo;
    delete require.cache[require.resolve("../src/site-url")];
  }
});