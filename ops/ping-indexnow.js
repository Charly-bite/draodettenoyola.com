#!/usr/bin/env node
/**
 * Automatic IndexNow ping for draodettenoyola.com
 * Zero external dependencies — uses Node built-in fs, path, and global fetch.
 * Reads all <loc> URLs from sitemap.xml plus any optional CLI URL args.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const HOST = 'draodettenoyola.com';
const INDEXNOW_KEY = '8f4b2e91c7d34a659e12b804f5a3c712';
const KEY_LOCATION = `https://${HOST}/${INDEXNOW_KEY}.txt`;
const ENDPOINT = 'https://api.indexnow.org/indexnow';
const ROOT_DIR = path.join(__dirname, '..');
const SITEMAP_PATH = path.join(ROOT_DIR, 'sitemap.xml');
const KEY_FILE_PATH = path.join(ROOT_DIR, `${INDEXNOW_KEY}.txt`);

function extractSitemapUrls(xml) {
  const urls = [];
  const locRe = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
  let match;
  while ((match = locRe.exec(xml)) !== null) {
    urls.push(match[1].trim());
  }
  return urls;
}

async function main() {
  if (!fs.existsSync(KEY_FILE_PATH)) {
    console.error(`ERROR: IndexNow key file missing: ${KEY_FILE_PATH}`);
    process.exit(1);
  }
  const keyBody = fs.readFileSync(KEY_FILE_PATH, 'utf8').trim();
  if (keyBody !== INDEXNOW_KEY) {
    console.error(`ERROR: Key file content mismatch in ${KEY_FILE_PATH}`);
    process.exit(1);
  }

  const urls = new Set();
  if (fs.existsSync(SITEMAP_PATH)) {
    const xml = fs.readFileSync(SITEMAP_PATH, 'utf8');
    for (const u of extractSitemapUrls(xml)) urls.add(u);
  }

  for (const arg of process.argv.slice(2)) {
    const trimmed = String(arg || '').trim();
    if (/^https?:\/\//i.test(trimmed)) urls.add(trimmed);
  }

  const urlList = Array.from(urls);
  if (urlList.length === 0) {
    console.error('ERROR: No URLs found in sitemap.xml or CLI args.');
    process.exit(1);
  }

  const payload = {
    host: HOST,
    key: INDEXNOW_KEY,
    keyLocation: KEY_LOCATION,
    urlList
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'User-Agent': 'DraOdette-IndexNow/1.0'
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    clearTimeout(timer);
    const bodyText = (await res.text().catch(() => '')).trim();
    const ok = res.status === 200 || res.status === 202;
    console.log(
      `IndexNow ping: HTTP ${res.status} (${ok ? 'OK' : 'FAIL'}) | urls=${urlList.length}${bodyText ? ` | body=${bodyText.slice(0, 200)}` : ''}`
    );
    process.exit(ok ? 0 : 1);
  } catch (err) {
    clearTimeout(timer);
    console.error(`IndexNow ping ERROR: ${err.message}`);
    process.exit(1);
  }
}

main();
