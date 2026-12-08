// Daily job scrape: a filtered morning board of genuinely new, genuinely open roles.
// Runs real Chrome headlessly because HiringCafe blocks plain HTTP clients.
// Output: out/<date>.json  -> { date, scanned, candidates[], cut[] }
// The final judgement (read the ad, decide, write to people) happens after this.

import puppeteer from 'puppeteer-core';
import { writeBoard } from './tools/board.mjs';
import { discover, lastDiscoverAgeDays } from './tools/discover.mjs';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'out');
const SEEN_FILE = join(OUT, 'seen.json');

// Everything personal lives in config.json (and watchlist.json, blocklist.json, rejected.json),
// all gitignored. Copy the *.example.json files and edit them. Nothing below needs changing.
function loadJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}
const CFG_FILE = join(HERE, 'config.json');
if (!existsSync(CFG_FILE)) {
  console.error('No config.json found. Copy config.example.json to config.json and edit it.');
  process.exit(1);
}
const cfg = loadJson(CFG_FILE, null);
const re = (s) => new RegExp(s, 'i');

const CHROME = cfg.chromePath;
const UA = cfg.userAgent;
const MAX_AGE_DAYS = cfg.maxAgeDays;
const PAY_FLOOR = cfg.payFloor;              // yearly, in the currency named by cfg.payCurrency
const PAY_CURRENCY = cfg.payCurrency;
const ROLE_MATCH = re(cfg.roleMatch);        // titles you want
const ROLE_BLOCK = re(cfg.roleBlock);        // titles that match roleMatch but are not your job
const TITLE_BLOCK = (cfg.titleBlock || []).map(re);
const SECTOR_BLOCK = (cfg.sectorBlock || []).map(re);
const LANES = (cfg.lanes || []).map(l => ({ name: l.name, match: re(l.match) }));
const T = cfg.target;                        // where you can work from
const TARGET_TEXT = re(T.locationText);      // your country and its cities, as written on job boards
const OTHER_REGION = re(T.otherRegionText);  // regions that are NOT open to you
const ANYWHERE_TEXT = /\bapac\b|asia|anywhere|worldwide|global|^\s*remote\s*$/i;
const OFFICE_ONLY = /on-?site|hybrid|in office/i;

// Remote-only mode: cut anything whose location says office, hybrid, or names a place with no remote wording.
const REMOTE_ONLY = cfg.remoteOnly === true;
// Fit scoring: weighted patterns from your resume and the kind of job you want. Title hits count double.
const FIT = (cfg.fitKeywords || []).map(k => ({ re: re(k.match), w: k.weight ?? 1, label: k.label || k.match }));
const PREFERRED = (cfg.preferredCompanies || []).map(s => new RegExp('\\b' + s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i'));
const PREFERRED_BONUS = cfg.preferredCompanyBonus ?? 5;
// Long enough to score against; trimmed again before it is written out.
const BODY_CHARS = 5000;
// Exchange rates into payCurrency: 1 unit of X = FX[X] units of payCurrency. Refreshed at run time if fxAuto is on.
const FX = { ...(cfg.fxToPayCurrency || {}) };
const SOURCES_OFF = new Set((cfg.disabledSources || []).map(s => s.toLowerCase()));
const sourceOn = (name) => !SOURCES_OFF.has(name.toLowerCase());

const WATCHLIST_FILE = join(HERE, 'watchlist.json');     // companies whose own hiring system you read
const COMPANY_BLOCK_FILE = join(HERE, 'blocklist.json'); // companies already applied to or ruled out
const REJECTED_FILE = join(HERE, 'rejected.json');       // "company|title" keys you checked by hand and cut
const ATS_CACHE_FILE = join(HERE, 'ats-cache.json');     // which hiring system each company uses

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const today = () => new Date().toISOString().slice(0, 10);
// Greenhouse sends its HTML escaped (&lt;p&gt;), so unescape the angle brackets before removing tags.
const stripHtml = (h) => String(h || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;|nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const wanted = (title) => !!title && ROLE_MATCH.test(title) && !ROLE_BLOCK.test(title);

// Where a remote board's region text leaves you: inside your country, open to anywhere, or gated elsewhere.
function regionFlags(text) {
  const s = String(text || '').trim();
  const inTarget = TARGET_TEXT.test(s);
  const anywhere = !inTarget && (!s || ANYWHERE_TEXT.test(s)) && !(OTHER_REGION.test(s) && !/apac|asia|anywhere|worldwide|global/i.test(s));
  return { countries: inTarget ? [T.countryCode] : [], boundless: [], worldwideOk: anywhere, ...(s ? {} : { regionNote: 'The board gives no region. Check it is open to you.' }) };
}

// true = says remote, false = says office/hybrid or only names a place, null = says nothing.
function remoteOf(loc) {
  const s = String(loc || '');
  if (/hybrid|on-?site|in[- ]office/i.test(s) && !/fully remote|100% remote/i.test(s)) return false;
  if (/remote|home.?based|work from home|\bwfh\b|anywhere|distributed|worldwide/i.test(s)) return true;
  return s.trim() && !/unstated/i.test(s) ? false : null;
}

// Salary to a yearly figure in payCurrency, or null when the period or currency can't be trusted.
function yearlyInPayCurrency(amount, currency, period) {
  if (typeof amount !== 'number' || !(amount > 0)) return null;
  const p = String(period || 'year').toLowerCase();
  const yearly = /hour/.test(p) ? amount * 2080 : /day/.test(p) ? amount * 260 : /week/.test(p) ? amount * 52 : /month/.test(p) ? amount * 12 : amount;
  const c = String(currency || '').toUpperCase().trim();
  if (!c) return null;
  if (c === String(PAY_CURRENCY).toUpperCase()) return yearly;
  return FX[c] ? yearly * FX[c] : null;
}

// Free-text salaries such as "$60k - $80k" or "USD 4,000/month".
function parseSalaryText(txt) {
  const s = String(txt || '');
  if (!/\d/.test(s)) return {};
  const currency = /₹|inr|lpa|lakh/i.test(s) ? 'INR' : /€|eur/i.test(s) ? 'EUR' : /£|gbp/i.test(s) ? 'GBP' : /\$|usd/i.test(s) ? 'USD' : null;
  const nums = [...s.matchAll(/(\d+(?:[.,]\d+)*)\s*(k|lpa|lakh)?/gi)].map(m => {
    let n = parseFloat(m[1].replace(/,/g, ''));
    if (/k/i.test(m[2] || '')) n *= 1000;
    if (/lpa|lakh/i.test(m[2] || '')) n *= 100000;
    return n;
  }).filter(n => n >= 10);
  if (!nums.length) return {};
  const period = /hour|\/hr|per hr/i.test(s) ? 'hour' : /month|\/mo\b/i.test(s) ? 'month' : 'year';
  return { currency, payMin: Math.min(...nums), payMax: Math.max(...nums), payPeriod: period };
}

async function refreshFx() {
  if (!cfg.fxAuto) return;
  const j = await getJson(`https://open.er-api.com/v6/latest/${encodeURIComponent(PAY_CURRENCY)}`);
  if (!j || !j.rates) { console.error('Exchange rates unreachable; using fxToPayCurrency from config.'); return; }
  for (const [c, r] of Object.entries(j.rates)) if (r > 0) FX[c] = 1 / r;
  console.log(`Exchange rates refreshed (1 USD = ${FX.USD ? FX.USD.toFixed(2) : '?'} ${PAY_CURRENCY}).`);
}

// How well a role fits you, from the weighted keywords in config. Returns points and what matched.
function fitOf(j) {
  const title = String(j.title || '');
  const body = [j.sector, j.snippet].filter(Boolean).join(' ');
  let points = 0;
  const hits = [];
  for (const k of FIT) {
    if (k.re.test(title)) { points += k.w * 2; hits.push(k.label); }
    else if (k.re.test(body)) { points += k.w; hits.push(k.label); }
  }
  const preferred = PREFERRED.some(r => r.test(String(j.company || '')));
  if (preferred) points += PREFERRED_BONUS;
  return { fit: points, fitWhy: hits, preferred };
}

async function getJson(url, opts = {}) {
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA, ...(opts.headers || {}) }, signal: AbortSignal.timeout(25000), ...opts });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

// ---- HiringCafe ------------------------------------------------------------
// The department filter alone misses about half the relevant roles, and results come
// 40 to a page, so run department AND keyword searches and read every page.
// The page number goes in the URL, not in searchState.
async function scrapeHiringCafe(page) {
  await page.goto('https://hiringcafe.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(2500);
  const buildId = await page.evaluate(() => window.__NEXT_DATA__ && window.__NEXT_DATA__.buildId);
  if (!buildId) throw new Error('HiringCafe: no buildId, the page did not load as expected');
  const searches = [
    ...(cfg.hiringCafeDepartments || []).map(d => ({ departments: [d] })),
    ...(cfg.hiringCafeQueries || []).map(q => ({ searchQuery: q })),
  ];
  const all = [];
  const seenIds = new Set();
  for (const s of searches) {
    for (let pg = 0; pg < 15; pg++) {
      const state = { searchQuery: '', ...s, locations: [cfg.hiringCafeLocation], dateFetchedPastNDays: MAX_AGE_DAYS };
      const hits = await page.evaluate(async (buildId, state, pg) => {
        const url = '/_next/data/' + buildId + '/index.json?page=' + pg + '&searchState=' + encodeURIComponent(JSON.stringify(state));
        const res = await fetch(url, { headers: { accept: 'application/json' } });
        if (!res.ok) return { error: res.status };
        const json = await res.json();
        return { hits: (json.pageProps && json.pageProps.ssrHits) || [] };
      }, buildId, state, pg);
      if (hits.error) { console.error('HiringCafe query failed for', JSON.stringify(s), hits.error); break; }
      if (!hits.hits.length) break;
      for (const h of hits.hits) {
        const id = h.id || h.objectID;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const v = h.v5_processed_job_data || {};
        all.push({
          id, source: 'HiringCafe',
          title: (h.job_information || {}).title || v.core_job_title,
          company: v.company_name, companySite: v.company_website, sector: v.company_sector_and_industry,
          link: h.apply_url, publishedMs: v.estimated_publish_date_millis,
          countries: v.workplace_countries || [], boundless: v.boundless_workplace_countries || [],
          worldwideOk: !!v.is_workplace_worldwide_ok, cities: v.workplace_cities || [],
          yoe: v.min_industry_and_role_yoe, seniority: v.seniority_level, roleType: v.role_type, commitment: v.commitment,
          currency: v.listed_compensation_currency, payMin: v.yearly_min_compensation, payMax: v.yearly_max_compensation, payPeriod: 'year',
          remote: /remote/i.test(String(v.workplace_type || '')) ? true : null,
        });
      }
      await sleep(800);
    }
  }
  // Keyword search matches anywhere in the ad, so keep only titles you want.
  const kept = all.filter(r => wanted(r.title));
  console.log(`HiringCafe: ${all.length} unique roles across ${searches.length} searches, ${kept.length} with wanted titles`);
  return kept;
}

// ---- Himalayas ---------------------------------------------------------------
// The plain /jobs/api feed returns only the newest 100 of roughly 96,000 jobs site-wide.
// The search API filters by country (which includes worldwide roles), 20 per page.
async function scrapeHimalayas() {
  const byGuid = new Map();
  try {
    for (const q of cfg.himalayasQueries || []) {
      for (let pg = 1; pg <= 50; pg++) {
        const res = await fetch(`https://himalayas.app/jobs/api/search?q=${encodeURIComponent(q)}&country=${encodeURIComponent(T.countryName)}&page=${pg}`,
          { headers: { accept: 'application/json', 'user-agent': UA }, signal: AbortSignal.timeout(25000) });
        if (!res.ok) break;
        const jobs = (await res.json()).jobs || [];
        if (!jobs.length) break;
        for (const j of jobs) byGuid.set(j.guid || j.id, j);
        await sleep(250);
      }
    }
    const rows = [...byGuid.values()];
    console.log(`Himalayas: ${rows.length} unique roles open to ${T.countryName}`);
    return rows.map(j => ({
      id: 'him-' + (j.guid || j.id || j.slug), source: 'Himalayas',
      title: j.title, company: j.companyName || j.company, companySite: j.companyWebsite,
      sector: (j.categories || []).join(', '), link: j.applicationLink || j.url,
      // pubDate is Unix seconds, not a date string.
      publishedMs: typeof j.pubDate === 'number' ? j.pubDate * 1000 : (j.pubDate ? Date.parse(j.pubDate) : null),
      countries: (j.locationRestrictions || []).map(String), boundless: [],
      // The search was already filtered to your country, so an empty restriction list means worldwide.
      worldwideOk: !(j.locationRestrictions || []).length || /worldwide|anywhere|global/i.test((j.locationRestrictions || []).join(' ')),
      cities: [], yoe: j.minYearsExperience ?? null, seniority: j.seniority ? String(j.seniority) : null,
      // The currency field is "currency" (not salaryCurrency), and salaries are often monthly, so read salaryPeriod.
      roleType: null, commitment: j.employmentType, currency: j.currency || j.salaryCurrency, payMin: j.minSalary, payMax: j.maxSalary,
      payPeriod: j.salaryPeriod || 'year', remote: true,
      // Full description, not the one-line excerpt, so the fit score has something to read.
      snippet: String(stripHtml(j.description) || j.excerpt || '').slice(0, BODY_CHARS),
    })).filter(j => j.link && wanted(j.title));
  } catch (e) {
    console.error('Himalayas unreachable:', e.message);
    return [];
  }
}

// ---- Jobicy --------------------------------------------------------------------
// Free remote-jobs feed, filtered by region.
async function scrapeJobicy() {
  const out = [];
  const geoOk = re(cfg.jobicyGeoMatch || 'anywhere|worldwide');
  for (const geo of cfg.jobicyGeos || []) {
    const j = await getJson(`https://jobicy.com/api/v2/remote-jobs?count=100&geo=${geo}&industry=${encodeURIComponent(cfg.jobicyIndustry || '')}`);
    for (const x of (j && j.jobs) || []) {
      const g = String(x.jobGeo || '');
      if (!geoOk.test(g)) continue;
      const inTarget = TARGET_TEXT.test(g);
      out.push({
        id: 'jcy-' + x.id, source: 'Jobicy', title: x.jobTitle, company: x.companyName, companySite: null,
        sector: Array.isArray(x.jobIndustry) ? x.jobIndustry.join(', ') : x.jobIndustry, link: x.url,
        publishedMs: Date.parse(x.pubDate), countries: inTarget ? [T.countryCode] : [], boundless: [], worldwideOk: !inTarget,
        cities: [g], yoe: null, seniority: x.jobLevel, roleType: null,
        commitment: Array.isArray(x.jobType) ? x.jobType.join(' ') : x.jobType,
        currency: x.salaryCurrency || null, payMin: x.salaryMin || null, payMax: x.salaryMax || null, payPeriod: x.salaryPeriod || 'year', remote: true,
        snippet: stripHtml(x.jobExcerpt || x.jobDescription).slice(0, BODY_CHARS),
      });
    }
  }
  const kept = out.filter(r => wanted(r.title));
  console.log(`Jobicy: ${out.length} roles in your regions, ${kept.length} with wanted titles`);
  return kept;
}

// ---- Y Combinator ----------------------------------------------------------------
// Public, no login. Job data ships inside an Inertia `data-page` island.
function relativeAgeToDays(txt) {
  if (!txt) return null;
  const s = String(txt).toLowerCase();
  const n = parseFloat(s.replace(/[^0-9.]/g, '')) || (/^(a|an|about a)\b/.test(s) ? 1 : 0);
  if (/hour|minute|just now|today/.test(s)) return 0;
  if (/yesterday/.test(s)) return 1;
  if (/day/.test(s)) return Math.round(n);
  if (/week/.test(s)) return Math.round(n * 7);
  if (/month/.test(s)) return Math.round(n * 30);
  if (/year/.test(s)) return Math.round(n * 365);
  return null;
}

async function scrapeYC() {
  const out = [];
  for (const url of cfg.ycPages || []) {
    try {
      const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' } });
      if (!res.ok) { console.error('YC', url, res.status); continue; }
      const m = (await res.text()).match(/data-page="(.*?)"\s*>/s);
      if (!m) { console.error('YC: no data island at', url); continue; }
      const decoded = m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'");
      for (const j of (JSON.parse(decoded).props || {}).jobPostings || []) {
        const loc = j.location || '';
        // roleBlock applies here too (it used to be skipped for YC).
        if (!ROLE_MATCH.test((j.role || '') + ' ' + (j.prettyRole || '') + ' ' + (j.title || '')) || ROLE_BLOCK.test(j.title || '')) continue;
        // Keep anything in your target country or genuinely location-free; drop "Remote (US)" and the like.
        const inTarget = TARGET_TEXT.test(loc);
        const free = /remote$/i.test(loc.trim()) || loc.trim() === '';
        if (!inTarget && !free) continue;
        if (!inTarget && /remote \([^)]*\)/i.test(loc)) continue;
        const ageD = relativeAgeToDays(j.createdAt);
        out.push({
          id: 'yc-' + j.id, source: 'Y Combinator', title: j.title, company: j.companyName,
          companySite: j.companyUrl ? 'https://www.ycombinator.com' + j.companyUrl : null, sector: j.companyOneLiner,
          link: j.url ? 'https://www.ycombinator.com' + j.url : j.applyUrl,
          publishedMs: ageD === null ? null : Date.now() - ageD * 86400000,
          countries: inTarget ? [T.countryCode] : [], boundless: [], worldwideOk: free, cities: [loc],
          yoe: j.minExperience ? parseFloat(String(j.minExperience).replace(/[^0-9.]/g, '')) || null : null,
          seniority: null, roleType: j.type, commitment: j.type, currency: null, payMin: null, payMax: null, remote: free ? true : remoteOf(loc),
          needsAccount: 'Applying needs a free workatastartup.com account.',
        });
      }
    } catch (e) {
      console.error('YC unreachable:', e.message);
    }
  }
  return out;
}

// ---- Remotive -----------------------------------------------------------------------
// Public API, remote jobs only. Their terms ask for a few calls a day at most, which one daily run is.
async function scrapeRemotive() {
  const byId = new Map();
  const calls = [
    ...(cfg.remotiveCategories || []).map(c => `category=${encodeURIComponent(c)}`),
    ...(cfg.remotiveSearches || []).map(q => `search=${encodeURIComponent(q)}`),
  ];
  for (const qs of calls) {
    const j = await getJson(`https://remotive.com/api/remote-jobs?${qs}`);
    for (const x of (j && j.jobs) || []) byId.set(x.id, x);
  }
  const rows = [...byId.values()].map(x => ({
    id: 'rmt-' + x.id, source: 'Remotive', title: x.title, company: x.company_name, companySite: null,
    sector: x.category, link: x.url, publishedMs: Date.parse(x.publication_date),
    ...regionFlags(x.candidate_required_location), cities: [x.candidate_required_location || ''],
    yoe: null, seniority: null, roleType: null, commitment: x.job_type,
    ...parseSalaryText(x.salary), remote: true,
    snippet: stripHtml(x.description).slice(0, BODY_CHARS),
  })).filter(r => wanted(r.title));
  console.log(`Remotive: ${byId.size} roles, ${rows.length} with wanted titles`);
  return rows;
}

// ---- Remote OK ----------------------------------------------------------------------
// Public JSON feed. The first element is a legal notice, not a job. Salaries are yearly USD.
async function scrapeRemoteOK() {
  const byId = new Map();
  for (const tag of cfg.remoteOkTags || []) {
    const j = await getJson(`https://remoteok.com/api?tag=${encodeURIComponent(tag)}`);
    for (const x of Array.isArray(j) ? j : []) if (x && x.id && x.position) byId.set(x.id, x);
    await sleep(1500);
  }
  const rows = [...byId.values()].map(x => ({
    id: 'rok-' + x.id, source: 'Remote OK', title: x.position, company: x.company, companySite: null,
    sector: (x.tags || []).join(', '), link: x.url || x.apply_url,
    publishedMs: x.epoch ? x.epoch * 1000 : Date.parse(x.date),
    ...regionFlags(x.location), cities: [x.location || ''],
    yoe: null, seniority: null, roleType: null, commitment: null,
    currency: x.salary_min || x.salary_max ? 'USD' : null, payMin: x.salary_min || null, payMax: x.salary_max || null, payPeriod: 'year',
    remote: true, snippet: stripHtml(x.description).slice(0, BODY_CHARS),
  })).filter(r => wanted(r.title));
  console.log(`Remote OK: ${byId.size} roles, ${rows.length} with wanted titles`);
  return rows;
}

// ---- We Work Remotely -----------------------------------------------------------------
// RSS feeds per category. The item title is "Company: Job title"; <region> says who can apply.
async function scrapeWWR() {
  const rows = [];
  for (const feed of cfg.wwrFeeds || []) {
    let xml = '';
    try { xml = await (await fetch(feed, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(25000) })).text(); } catch { console.error('We Work Remotely unreachable:', feed); continue; }
    const unescape = (s) => s.replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"');
    const tag = (item, name) => { const m = item.match(new RegExp(`<${name}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${name}>`)); return m ? unescape(m[1].trim()) : ''; };
    for (const item of xml.split('<item>').slice(1)) {
      const full = tag(item, 'title');
      const cut = full.indexOf(':');
      const company = cut > 0 ? full.slice(0, cut).trim() : '';
      const title = cut > 0 ? full.slice(cut + 1).trim() : full;
      const region = tag(item, 'region');
      const link = tag(item, 'link') || tag(item, 'guid');
      rows.push({
        id: 'wwr-' + link.replace(/^.*\/remote-jobs\//, ''), source: 'We Work Remotely', title, company, companySite: null,
        sector: tag(item, 'category'), link, publishedMs: Date.parse(tag(item, 'pubDate')),
        ...regionFlags(/anywhere in the world/i.test(region) ? 'Anywhere' : region), cities: [region],
        yoe: null, seniority: null, roleType: null, commitment: tag(item, 'type') || null,
        currency: null, payMin: null, payMax: null, remote: true,
        snippet: stripHtml(tag(item, 'description').replace(/&lt;/g, '<').replace(/&gt;/g, '>')).slice(0, BODY_CHARS),
      });
    }
  }
  const kept = rows.filter(r => wanted(r.title));
  console.log(`We Work Remotely: ${rows.length} roles, ${kept.length} with wanted titles`);
  return kept;
}

// ---- Hiring posts (LinkedIn and elsewhere) ---------------------------------------------
// Nothing here logs in to LinkedIn or reads it with your account: automated reading of LinkedIn breaks its
// User Agreement (section 8.2) and gets accounts restricted. Two safe routes instead:
//  1. posts-inbox.txt: paste posts you saw (text plus link), separated by a line with just ---.
//     Optional first line "date: 2026-12-01" if the post is older than today.
//  2. A search engine's index of public LinkedIn posts, through the Brave Search API (your own key in
//     config "braveApiKey" or the BRAVE_API_KEY environment variable). This only reads search results.
const POSTS_INBOX_FILE = join(HERE, 'posts-inbox.txt');
const shortHash = (s) => { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) | 0; return (h >>> 0).toString(36); };

function postRow({ text, link, source, publishedMs, company }) {
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  // Use the line that names the role as the title; posts rarely have a clean one.
  const sentences = lines.flatMap(l => l.split(/(?<=[.!?|•])\s+/)).map(s => s.trim()).filter(Boolean);
  const titleLine = sentences.find(s => ROLE_MATCH.test(s) && s.length < 160) || sentences[0] || 'Hiring post';
  const all = lines.join(' ');
  const mentionsRemote = /remote|work from home|\bwfh\b|anywhere/i.test(all);
  const officeOnly = /hybrid|on-?site|work from office|\bwfo\b/i.test(all) && !mentionsRemote;
  const companyGuess = company || (all.match(/\b(?:at|@|join)\s+([A-Z][\w&.\- ]{1,40}?)(?=[\s,.!:]|$)/) || [])[1] || 'Hiring post';
  const yrs = all.match(/(\d{1,2})\s*\+?\s*(?:-|to)?\s*\d{0,2}\s*(?:years|yrs)/i);
  return {
    id: 'post-' + shortHash(link || all.slice(0, 300)), source, title: titleLine.slice(0, 150), company: companyGuess.trim(),
    companySite: null, sector: null, link: link || '', publishedMs,
    ...regionFlags(TARGET_TEXT.test(all) ? T.countryName : (OTHER_REGION.test(all) && !mentionsRemote ? all.slice(0, 200) : '')),
    cities: [], yoe: yrs ? Number(yrs[1]) : null,
    seniority: null, roleType: null, commitment: null, ...parseSalaryText((all.match(/[^.]{0,40}(?:₹|inr|lpa|lakh|ctc|\$|usd)[^.]{0,40}/i) || [''])[0]),
    remote: officeOnly ? false : mentionsRemote ? true : null, snippet: all.slice(0, BODY_CHARS),
    postNote: 'From a post, not a job board: check the role is still open and how to apply.',
  };
}

async function scrapePostsInbox() {
  if (!existsSync(POSTS_INBOX_FILE)) return [];
  const raw = readFileSync(POSTS_INBOX_FILE, 'utf8');
  const rows = [];
  for (const block of raw.split(/^\s*---\s*$/m)) {
    const text = block.trim();
    if (!text || /^#/.test(text)) continue;
    const dateLine = text.match(/^date:\s*(\d{4}-\d{2}-\d{2})/im);
    const link = (text.match(/https?:\/\/\S+/) || [])[0] || '';
    const body = text.replace(/^date:.*$/im, '').replace(/https?:\/\/\S+/g, ' ');
    // Undated posts count as today's, since you pasted them while they were in front of you.
    rows.push(postRow({ text: body, link, source: 'Posts inbox', publishedMs: dateLine ? Date.parse(dateLine[1]) : Date.now() }));
  }
  console.log(`Posts inbox: ${rows.length} posts read`);
  return rows;
}

async function scrapeLinkedInPostsViaSearch() {
  const key = process.env.BRAVE_API_KEY || cfg.braveApiKey;
  const queries = cfg.linkedinPostQueries || [];
  if (!queries.length) return [];
  if (!key) { console.log('LinkedIn posts via search: skipped (no braveApiKey set).'); return []; }
  const byUrl = new Map();
  for (const q of queries) {
    const j = await getJson(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&freshness=${cfg.linkedinPostFreshness || 'pw'}&count=20`,
      { headers: { accept: 'application/json', 'x-subscription-token': key } });
    for (const r of (j && j.web && j.web.results) || []) if (/linkedin\.com\/(posts|feed)/.test(r.url)) byUrl.set(r.url, r);
    await sleep(1100);
  }
  const rows = [...byUrl.values()].map(r => postRow({
    text: stripHtml(`${r.title}\n${r.description || ''}\n${(r.extra_snippets || []).join('\n')}`), link: r.url,
    source: 'LinkedIn post (via search)', publishedMs: r.page_age ? Date.parse(r.page_age) : Date.now(),
  })).filter(r => ROLE_MATCH.test(r.snippet) && !ROLE_BLOCK.test(r.title));
  console.log(`LinkedIn posts via search: ${byUrl.size} posts found, ${rows.length} about roles you want`);
  return rows;
}

// ---- Company hiring systems, read directly ---------------------------------------
// watchlist.json lists companies and the public hiring system (ATS) each one uses.
// These jobs often never reach LinkedIn or the aggregators, and their dates are real.
// Supported: Greenhouse, Lever, Ashby, Workable, SmartRecruiters, Recruitee, Keka, Zoho Recruit.
async function readBoard({ company, ats, token, region }) {
  const rows = [];
  const push = (o) => rows.push({ source: `Company board (${ats})`, company, region, ...o });
  if (ats === 'greenhouse') {
    const j = await getJson(`https://boards-api.greenhouse.io/v1/boards/${token}/jobs?content=true`);
    for (const x of (j && j.jobs) || []) push({ id: `gh-${token}-${x.id}`, title: x.title, link: x.absolute_url, loc: (x.location || {}).name || '',
      publishedMs: Date.parse(x.first_published || x.updated_at), snippet: stripHtml(x.content).slice(0, BODY_CHARS) });
  } else if (ats === 'lever') {
    const j = await getJson(`https://api.lever.co/v0/postings/${token}?mode=json`);
    for (const x of Array.isArray(j) ? j : []) push({ id: `lv-${token}-${x.id}`, title: x.text, link: x.hostedUrl,
      loc: [x.categories && x.categories.location, ...(((x.categories || {}).allLocations) || []), x.workplaceType].filter(Boolean).join(', '),
      publishedMs: x.createdAt, commitment: x.categories && x.categories.commitment, snippet: String(x.descriptionPlain || '').slice(0, BODY_CHARS) });
  } else if (ats === 'ashby') {
    const j = await getJson(`https://api.ashbyhq.com/posting-api/job-board/${token}`);
    for (const x of (j && j.jobs) || []) push({ id: `ab-${token}-${x.id}`, title: x.title, link: x.jobUrl,
      loc: [x.location, ...((x.secondaryLocations || []).map(a => a.location)), x.isRemote ? 'Remote' : '', x.workplaceType].filter(Boolean).join(', '),
      publishedMs: Date.parse(x.publishedAt), commitment: x.employmentType, snippet: String(x.descriptionPlain || stripHtml(x.descriptionHtml)).slice(0, BODY_CHARS) });
  } else if (ats === 'workable') {
    const j = await getJson(`https://apply.workable.com/api/v3/accounts/${token}/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    for (const x of (j && j.results) || []) push({ id: `wk-${token}-${x.shortcode}`, title: x.title, link: `https://apply.workable.com/${token}/j/${x.shortcode}/`,
      loc: [x.location && x.location.city, x.location && x.location.country, x.remote ? 'Remote' : '', x.workplace].filter(Boolean).join(', '),
      publishedMs: Date.parse(x.published), commitment: x.type, snippet: '' });
  } else if (ats === 'smartrecruiters') {
    const j = await getJson(`https://api.smartrecruiters.com/v1/companies/${token}/postings?limit=100`);
    for (const x of (j && j.content) || []) push({ id: `sr-${token}-${x.id}`, title: x.name, link: `https://jobs.smartrecruiters.com/${token}/${x.id}`,
      loc: [x.location && x.location.city, x.location && x.location.country, x.location && x.location.remote ? 'Remote' : ''].filter(Boolean).join(', '),
      publishedMs: Date.parse(x.releasedDate), commitment: x.typeOfEmployment && x.typeOfEmployment.label, snippet: '' });
  } else if (ats === 'keka') {
    // Keka: the careers page names the org's GUID in an /ats/documents/<guid>/careerportal
    // path, and the jobs API is keyed on it.
    let page = '';
    try { page = await (await fetch(`https://${token}.keka.com/careers/`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(20000) })).text(); } catch {}
    const guid = (page.match(/\/ats\/documents\/([0-9a-f-]{36})\/careerportal/) || [])[1];
    const j = guid ? await getJson(`https://${token}.keka.com/careers/api/embedjobs/default/active/${guid}`) : null;
    for (const x of Array.isArray(j) ? j : []) {
      const locs = (x.jobLocations || []).map(l => [l.city, l.countryName].filter(Boolean).join(', '));
      push({ id: `kk-${token}-${x.id}`, title: x.title, link: `https://${token}.keka.com/careers/jobdetails/${x.id}`,
        // Keka often leaves location empty; flag it rather than guess.
        loc: locs.join('; ') || 'location unstated', publishedMs: Date.parse(x.publishedOn),
        commitment: String(x.jobType ?? ''), snippet: stripHtml(x.description).slice(0, BODY_CHARS) });
    }
  } else if (ats === 'zoho') {
    // Zoho Recruit: token is the full host, e.g. acme.zohorecruit.in.
    // The jobs sit HTML-escaped in a hidden <input id="jobs"> on the careers page.
    let page = '';
    try { page = await (await fetch(`https://${token}/jobs/Careers`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(20000) })).text(); } catch {}
    const raw = (page.match(/value="([^"]*)" id="jobs"/) || [])[1];
    let list = [];
    try { list = raw ? JSON.parse(raw.replace(/&#34;/g, '"').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')) : []; } catch {}
    for (const x of list) {
      const title = x.Posting_Title || x.Job_Opening_Name;
      push({ id: `zr-${token}-${x.id}`, title, link: `https://${token}/jobs/Careers/${x.id}/${String(title || '').replace(/[^A-Za-z0-9]+/g, '-')}`,
        loc: [x.City, x.State, x.Country, x.Remote_Job ? 'Remote' : ''].filter(Boolean).join(', '),
        publishedMs: Date.parse(x.Date_Opened), commitment: x.Job_Type, snippet: stripHtml(x.Job_Description).slice(0, BODY_CHARS) });
    }
  } else if (ats === 'workday') {
    // Workday: token is "tenant|wdN|site", from a careers URL like https://kantar.wd3.myworkdayjobs.com/KANTAR.
    // Its public job search is a POST to /wday/cxs/<tenant>/<site>/jobs. Undocumented, so it may change.
    // It only returns a relative date ("Posted 3 Days Ago"; "30+ Days" means at least 30).
    const [tenant, wd, site] = String(token).split('|');
    const host = `https://${tenant}.${wd}.myworkdayjobs.com`;
    for (const q of cfg.workdaySearches || ['marketing', 'content', 'SEO']) {
      const j = await getJson(`${host}/wday/cxs/${tenant}/${site}/jobs`, { method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ appliedFacets: {}, limit: 20, offset: 0, searchText: q }) });
      for (const x of (j && j.jobPostings) || []) {
        if (rows.some(r => r.link === host + '/' + site + x.externalPath)) continue;
        const d = relativeAgeToDays(x.postedOn);
        push({ id: `wd-${tenant}-${x.bulletFields?.[0] || x.externalPath}`, title: x.title, link: `${host}/${site}${x.externalPath}`,
          loc: x.locationsText || '', publishedMs: d === null ? null : Date.now() - d * 86400000, snippet: '' });
      }
    }
  } else if (ats === 'recruitee') {
    const j = await getJson(`https://${token}.recruitee.com/api/offers/`);
    for (const x of (j && j.offers) || []) push({ id: `rc-${token}-${x.id}`, title: x.title, link: x.careers_url,
      loc: [x.location, x.country, x.remote ? 'Remote' : ''].filter(Boolean).join(', '),
      publishedMs: Date.parse(x.published_at), commitment: x.employment_type_code, snippet: stripHtml(x.description).slice(0, BODY_CHARS) });
  }
  return rows;
}

async function scrapeWatchlist() {
  const list = loadJson(WATCHLIST_FILE, []);
  const out = [];
  const failed = [];
  // A few at a time, so no single company's board is hammered.
  for (let i = 0; i < list.length; i += 8) {
    const batch = await Promise.all(list.slice(i, i + 8).map(async w => {
      const rows = await readBoard(w);
      if (!rows.length) failed.push(w.company);
      return rows;
    }));
    for (const rows of batch) for (const r of rows) {
      if (!wanted(r.title)) continue;
      if (OFFICE_ONLY.test(r.loc) && !/remote/i.test(r.loc)) continue;
      const inTarget = TARGET_TEXT.test(r.loc);
      const anywhere = !inTarget && ANYWHERE_TEXT.test(r.loc) && !(OTHER_REGION.test(r.loc) && !/apac|asia|anywhere|worldwide|global/i.test(r.loc));
      out.push({ ...r, countries: inTarget ? [T.countryCode] : [], boundless: [], worldwideOk: anywhere, remote: remoteOf(r.loc) });
    }
  }
  console.log(`Company boards: ${list.length} checked, ${out.length} wanted roles, no answer from: ${failed.join(', ') || 'none'}`);
  return out;
}

// ---- Check aggregator finds on the employer's own board ----------------------------
// Aggregators re-date old jobs (a 64-day-old posting shown as 1 day old) and their country
// lists can be wrong. So for every aggregator candidate, find the company's own hiring
// system and read the real date and location there. A company found this way joins
// watchlist.json, but only after one of its jobs is matched, which proves the board is theirs.
const normTitle = (s) => String(s || '').toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

async function findAts(company, cache) {
  const key = (company || '').toLowerCase().trim();
  if (!key) return null;
  if (key in cache) return cache[key];
  const base = key.replace(/\b(inc|llc|ltd|gmbh|limited|corporation|corp|technologies|technology|labs|pvt|private)\b\.?/g, '').trim();
  // Lever and Greenhouse names can be case-sensitive (Sprinto's board is "Sprinto", not "sprinto"), so try the
  // company's own capitalisation too.
  const asWritten = String(company).replace(/\b(Inc|LLC|Ltd|GmbH|Limited|Corporation|Corp|Pvt|Private)\b\.?/g, '').replace(/[^A-Za-z0-9]/g, '');
  const variants = [...new Set([base.replace(/[^a-z0-9]/g, ''), base.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''), key.replace(/[^a-z0-9]/g, ''), asWritten])].filter(Boolean);
  // Try every system and name variant at once (it used to try them one by one, which took minutes per company),
  // then take the first hit in the same priority order as before.
  const tries = [];
  for (const ats of ['greenhouse', 'lever', 'ashby', 'recruitee', 'workable', 'smartrecruiters', 'keka', 'zoho']) {
    const tokens = ats === 'zoho' ? variants.flatMap(v => [`${v}.zohorecruit.in`, `${v}.zohorecruit.com`]) : variants;
    for (const token of tokens) tries.push({ ats, token });
  }
  const hits = await Promise.all(tries.map(async t => (await readBoard({ company, ats: t.ats, token: t.token, region: 'auto' })).length > 0));
  const i = hits.indexOf(true);
  const found = i >= 0 ? tries[i] : null;
  cache[key] = found;
  return found;
}

async function verifyAtSource(candidates) {
  const cache = loadJson(ATS_CACHE_FILE, {});
  const watch = loadJson(WATCHLIST_FILE, []);
  const watchKeys = new Set(watch.map(w => w.ats + '|' + w.token));
  const kept = [], cut = [];
  let checked = 0, confirmed = 0, added = 0;
  // Several companies at a time; the same company is looked up once even if it has several jobs.
  const lookups = new Map();
  const lookup = (company) => { const k = (company || '').toLowerCase().trim(); if (!lookups.has(k)) lookups.set(k, findAts(company, cache)); return lookups.get(k); };
  const BATCH = 4;
  for (let b = 0; b < candidates.length; b += BATCH) await Promise.all(candidates.slice(b, b + BATCH).map(c => checkOne(c)));
  async function checkOne(c) {
    if (!/HiringCafe|Himalayas|Jobicy|Remotive|Remote OK|We Work Remotely/.test(c.source)) { kept.push(c); return; }
    checked++;
    const ats = await lookup(c.company);
    if (!ats) { kept.push({ ...c, sourceCheck: 'Employer board not found; date and location are the aggregator\'s, treat as unverified.' }); return; }
    const rows = await readBoard({ company: c.company, ...ats, region: 'auto' });
    const t = normTitle(c.title);
    const match = rows.find(r => normTitle(r.title) === t) || rows.find(r => normTitle(r.title).includes(t) || t.includes(normTitle(r.title)));
    // A missing match may mean closed, or that the name led to a different company's board. Keep it, flagged.
    if (!match) { kept.push({ ...c, sourceCheck: `Not found on the ${ats.ats} board named "${ats.token}"; it may be closed, or that board may belong to a different company. Check by hand.` }); return; }
    confirmed++;
    if (!watchKeys.has(ats.ats + '|' + ats.token)) { watch.push({ company: c.company, ats: ats.ats, token: ats.token, region: 'auto' }); watchKeys.add(ats.ats + '|' + ats.token); added++; }
    const realAge = ageDays(match.publishedMs);
    if (realAge !== null && realAge > MAX_AGE_DAYS) { cut.push({ company: c.company, title: c.title, why: `${c.source} showed it as new, but ${c.company}'s own board says posted ${realAge} days ago.` }); return; }
    const loc = match.loc || '';
    // Only cut on an explicit gate like "Remote - US" or "Remote (EMEA)". Some systems put the
    // head-office country in the location even for roles open worldwide.
    // Gated = names a region that isn't yours and nothing open. This now also catches "United States - Remote" and
    // "US - Remote" (the old pattern only caught "Remote - US"), and no longer treats APAC as a gate.
    const gated = OTHER_REGION.test(loc) && !TARGET_TEXT.test(loc) && !/apac|asia|anywhere|worldwide|global/i.test(loc);
    if (loc && gated) { cut.push({ company: c.company, title: c.title, why: `${c.source} said open to you, but the employer's page says "${loc.slice(0, 80)}".` }); return; }
    // Remote boards sometimes list hybrid jobs. Trust the employer's page, but only an explicit office word, since
    // many employers put a city on roles that are fully remote.
    if (REMOTE_ONLY && /hybrid|on-?site|in[- ]office/i.test(loc) && !/remote/i.test(loc)) { cut.push({ company: c.company, title: c.title, why: `${c.source} listed it as remote, but the employer's page says "${loc.slice(0, 80)}".` }); return; }
    kept.push({ ...c, link: match.link || c.link, ageDays: realAge ?? c.ageDays, loc, snippet: match.snippet || c.snippet, sourceCheck: `Confirmed on ${c.company}'s own ${ats.ats} board.` });
  }
  writeFileSync(ATS_CACHE_FILE, JSON.stringify(cache, null, 1));
  writeFileSync(WATCHLIST_FILE, JSON.stringify(watch, null, 1));
  console.log(`Source check: ${checked} aggregator roles, ${confirmed} confirmed on the employer's board, ${cut.length} cut, ${added} companies added to the watchlist`);
  return { kept, cut };
}

// ---- Judging -----------------------------------------------------------------------
function ageDays(ms) {
  if (!ms) return null;
  return Math.round((Date.now() - ms) / 86400000);
}

function targetOpen(j) {
  if (j.worldwideOk) return true;
  const hay = [...j.countries, ...j.boundless].map(s => String(s).toUpperCase());
  if (hay.includes(T.countryCode.toUpperCase()) || hay.includes(T.countryName.toUpperCase())) return true;
  return TARGET_TEXT.test(String(j.countries.join(' ')));
}

function laneOf(title, commitment) {
  const t = (title || '') + ' ' + (commitment || '');
  const hit = LANES.find(l => l.match.test(t));
  return hit ? hit.name : 'main';
}

function judge(j, seen, companyBlock, rejected) {
  const age = ageDays(j.publishedMs);
  if (seen.has(j.id)) return { cut: 'Already on a previous board.' };
  if (rejected.has(((j.company || '') + '|' + (j.title || '')).toLowerCase().trim())) return { cut: 'Already checked by hand and cut on an earlier day.' };
  // Aggregators re-date jobs, so an undated aggregator row is cut. A company's own board with
  // no date (some Zoho Recruit postings) is kept and flagged, since the job is live on their site.
  if (age === null && !/^Company board/.test(j.source || '')) return { cut: 'No publication date, so freshness cannot be trusted.' };
  if (age > MAX_AGE_DAYS) return { cut: `Posted ${age} days ago.` };
  if (!targetOpen(j)) return { cut: `Location gate does not include ${T.countryName} (${j.countries.join(', ') || 'unstated'}).` };
  const name = (j.company || '').toLowerCase();
  if (companyBlock.some(c => name.includes(c.toLowerCase()))) return { cut: 'On your blocklist: already applied or already ruled out.' };
  const t = j.title || '';
  const hitBlock = TITLE_BLOCK.find(r => r.test(t));
  if (hitBlock) return { cut: `Title is outside your targets (${hitBlock.source.replace(/\\b|\(|\)|\?|\:/g, '')}).` };
  if (j.sector && SECTOR_BLOCK.some(r => r.test(j.sector))) return { cut: `Sector is one you ruled out (${j.sector}).` };
  const commitment = Array.isArray(j.commitment) ? j.commitment.join(' ') : String(j.commitment || '');
  if (cfg.commitmentBlock && commitment && re(cfg.commitmentBlock).test(commitment)) return { cut: `Employment type is one you ruled out (${commitment}).` };
  if (REMOTE_ONLY && j.remote === false) return { cut: `Not remote (location says "${String(j.loc || j.cities?.join(', ') || '').slice(0, 60)}").` };
  if (typeof j.yoe === 'number' && j.yoe > (cfg.maxYearsAsked ?? 10)) return { cut: `Asks for ${j.yoe} years.` };
  // Pay floor works across currencies and periods now (it used to compare only same-currency yearly figures,
  // so a monthly USD band or an EUR band was never checked).
  const top = yearlyInPayCurrency(j.payMax || j.payMin, j.currency, j.payPeriod);
  if (PAY_FLOOR > 0 && top !== null && top < PAY_FLOOR) {
    return { cut: `Published pay tops out at about ${Math.round(top).toLocaleString('en-IN')} ${PAY_CURRENCY} a year, below your floor.` };
  }
  return { keep: true, age, dateUnknown: age === null, payYearly: top, lane: laneOf(t, Array.isArray(j.commitment) ? j.commitment.join(' ') : j.commitment) };
}

async function main() {
  if (!existsSync(OUT)) mkdirSync(OUT, { recursive: true });
  const seen = new Set(loadJson(SEEN_FILE, []));
  const companyBlock = loadJson(COMPANY_BLOCK_FILE, []);
  const rejected = new Set(loadJson(REJECTED_FILE, []).map(k => k.toLowerCase().trim()));

  await refreshFx();
  // Weekly: find companies that just raised money and add the readable ones to the watchlist before it is read.
  if (sourceOn('discover') && lastDiscoverAgeDays() >= (cfg.discoverEveryDays ?? 7)) {
    try { await discover(); } catch (e) { console.error('New-company finder failed:', e.message); }
  }
  let rows = [];
  // HiringCafe needs a headless Chrome. Leave it out with "disabledSources": ["hiringcafe"].
  if (sourceOn('hiringcafe') && ((cfg.hiringCafeDepartments || []).length || (cfg.hiringCafeQueries || []).length)) {
    let browser;
    try {
      browser = await puppeteer.launch({ executablePath: CHROME, headless: true, protocolTimeout: 120000,
        args: ['--no-sandbox', '--disable-blink-features=AutomationControlled'] });
      const page = await browser.newPage();
      await page.setUserAgent(UA);
      rows = await scrapeHiringCafe(page);
    } catch (e) {
      console.error('HiringCafe skipped:', e.message);
    } finally {
      if (browser) await browser.close().catch(() => {});
    }
  }
  const run = (name, fn) => sourceOn(name) ? fn().catch(e => { console.error(`${name} failed:`, e.message); return []; }) : Promise.resolve([]);
  const fetched = await Promise.all([
    run('himalayas', scrapeHimalayas), run('yc', scrapeYC), run('watchlist', scrapeWatchlist), run('jobicy', scrapeJobicy),
    run('remotive', scrapeRemotive), run('remoteok', scrapeRemoteOK), run('wwr', scrapeWWR),
    run('postsinbox', scrapePostsInbox), run('linkedinsearch', scrapeLinkedInPostsViaSearch),
  ]);
  rows = rows.concat(...fetched);

  // Deduplicate by company plus title: the same job appears on several boards.
  const byKey = new Map();
  for (const r of rows) {
    const key = ((r.company || '') + '|' + (r.title || '')).toLowerCase();
    if (!byKey.has(key)) byKey.set(key, r);
  }
  const unique = [...byKey.values()];

  const passed = [];
  let cut = [];
  for (const j of unique) {
    const verdict = judge(j, seen, companyBlock, rejected);
    if (verdict.keep) passed.push({ ...j, ageDays: verdict.age, lane: verdict.lane, payYearly: verdict.payYearly,
      ...(verdict.dateUnknown ? { sourceCheck: 'Live on the company board but it shows no posting date. Check the date on the page before applying.' } : {}) });
    else cut.push({ company: j.company, title: j.title, why: verdict.cut });
  }
  const checkedAtSource = await verifyAtSource(passed);
  let candidates = checkedAtSource.kept.map(c => ({ ...c, ...fitOf(c) }));
  cut = cut.concat(checkedAtSource.cut);
  // An optional minimum fit, so weak matches go to the cut list (with a reason) instead of the board.
  const minFit = cfg.minFit ?? 0;
  // Posts you pasted yourself always stay on the board, whatever their score.
  const keepAnyway = (c) => c.source === 'Posts inbox';
  for (const c of candidates.filter(c => c.fit < minFit && !keepAnyway(c))) cut.push({ company: c.company, title: c.title, why: `Fit score ${c.fit} is below your minimum of ${minFit}.` });
  candidates = candidates.filter(c => c.fit >= minFit || keepAnyway(c));
  // Best fit first; newest first among equals. Contract and other lanes after the main lane.
  candidates.sort((a, b) => (a.lane === 'main' ? 0 : 1) - (b.lane === 'main' ? 0 : 1) || b.fit - a.fit || (a.ageDays ?? 99) - (b.ageDays ?? 99));
  // The long text was only for scoring; keep the written file readable.
  candidates = candidates.map(c => ({ ...c, snippet: c.snippet ? String(c.snippet).slice(0, 600) : c.snippet }));

  const payload = {
    date: today(), scanned: unique.length, kept: candidates.length, cutCount: cut.length, candidates, cut,
    note: 'Candidates still need reading before you act on them. A listing can outlive the job.',
  };
  const file = join(OUT, today() + '.json');
  writeFileSync(file, JSON.stringify(payload, null, 2));
  // The same board as a spreadsheet you can open in Excel (UTF-8 with BOM so ₹ and accents survive).
  const csvCell = (v) => { const s = Array.isArray(v) ? v.join('; ') : v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const lakh = (n) => typeof n === 'number' ? (n / 100000).toFixed(1) : '';
  const header = ['Fit', 'Preferred employer', 'Company', 'Title', 'Lane', 'Days old', 'Where', `Top of pay band (${PAY_CURRENCY === 'INR' ? 'lakh INR/yr' : PAY_CURRENCY + '/yr'})`, 'Why it fits', 'Source', 'Check', 'Link'];
  const lines = candidates.map(c => [c.fit, c.preferred ? 'yes' : '', c.company, c.title, c.lane, c.ageDays ?? '', c.loc || (c.cities || []).join(', ') || (c.worldwideOk ? 'Anywhere' : c.countries.join(', ')),
    PAY_CURRENCY === 'INR' ? lakh(c.payYearly) : (c.payYearly ? Math.round(c.payYearly) : ''), c.fitWhy, c.source, [c.sourceCheck, c.regionNote, c.needsAccount, c.postNote].filter(Boolean).join(' '), c.link].map(csvCell).join(','));
  const csvFile = join(OUT, today() + '.csv');
  writeFileSync(csvFile, '﻿' + [header.join(','), ...lines].join('\r\n'));
  console.log(`Spreadsheet: ${csvFile}`);
  // The readable page with clickable links, your hand checks (reviewed.json) first.
  console.log(`Board (open this): ${writeBoard(today())}`);
  // Only jobs actually handed to you count as seen. Cut jobs stay eligible, so a
  // filter change can bring them back.
  writeFileSync(SEEN_FILE, JSON.stringify([...seen, ...candidates.map(u => u.id)].slice(-4000), null, 2));
  console.log(`${payload.scanned} scanned, ${payload.kept} to verify, ${payload.cutCount} cut -> ${file}`);
}

main().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
