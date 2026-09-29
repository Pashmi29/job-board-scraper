// Daily job scrape: a filtered morning board of genuinely new, genuinely open roles.
// Runs real Chrome headlessly because HiringCafe blocks plain HTTP clients.
// Output: out/<date>.json  -> { date, scanned, candidates[], cut[] }
// The final judgement (read the ad, decide, write to people) happens after this.

import puppeteer from 'puppeteer-core';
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

const WATCHLIST_FILE = join(HERE, 'watchlist.json');     // companies whose own hiring system you read
const COMPANY_BLOCK_FILE = join(HERE, 'blocklist.json'); // companies already applied to or ruled out
const REJECTED_FILE = join(HERE, 'rejected.json');       // "company|title" keys you checked by hand and cut
const ATS_CACHE_FILE = join(HERE, 'ats-cache.json');     // which hiring system each company uses

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const today = () => new Date().toISOString().slice(0, 10);
const stripHtml = (h) => String(h || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&amp;|&#39;|&quot;/g, ' ').replace(/\s+/g, ' ').trim();
const wanted = (title) => !!title && ROLE_MATCH.test(title) && !ROLE_BLOCK.test(title);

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
          currency: v.listed_compensation_currency, payMin: v.yearly_min_compensation, payMax: v.yearly_max_compensation,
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
      roleType: null, commitment: j.employmentType, currency: j.salaryCurrency, payMin: j.minSalary, payMax: j.maxSalary,
      snippet: String(j.excerpt || stripHtml(j.description)).slice(0, 900),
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
        currency: x.salaryCurrency || null, payMin: x.salaryMin || null, payMax: x.salaryMax || null,
        snippet: stripHtml(x.jobExcerpt || x.jobDescription).slice(0, 900),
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
        if (!ROLE_MATCH.test((j.role || '') + ' ' + (j.prettyRole || '') + ' ' + (j.title || ''))) continue;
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
          seniority: null, roleType: j.type, commitment: j.type, currency: null, payMin: null, payMax: null,
          needsAccount: 'Applying needs a free workatastartup.com account.',
        });
      }
    } catch (e) {
      console.error('YC unreachable:', e.message);
    }
  }
  return out;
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
      publishedMs: Date.parse(x.first_published || x.updated_at), snippet: stripHtml(x.content).slice(0, 900) });
  } else if (ats === 'lever') {
    const j = await getJson(`https://api.lever.co/v0/postings/${token}?mode=json`);
    for (const x of Array.isArray(j) ? j : []) push({ id: `lv-${token}-${x.id}`, title: x.text, link: x.hostedUrl,
      loc: [x.categories && x.categories.location, ...(((x.categories || {}).allLocations) || []), x.workplaceType].filter(Boolean).join(', '),
      publishedMs: x.createdAt, commitment: x.categories && x.categories.commitment, snippet: String(x.descriptionPlain || '').slice(0, 900) });
  } else if (ats === 'ashby') {
    const j = await getJson(`https://api.ashbyhq.com/posting-api/job-board/${token}`);
    for (const x of (j && j.jobs) || []) push({ id: `ab-${token}-${x.id}`, title: x.title, link: x.jobUrl,
      loc: [x.location, ...((x.secondaryLocations || []).map(a => a.location)), x.isRemote ? 'Remote' : '', x.workplaceType].filter(Boolean).join(', '),
      publishedMs: Date.parse(x.publishedAt), commitment: x.employmentType, snippet: String(x.descriptionPlain || stripHtml(x.descriptionHtml)).slice(0, 900) });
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
        commitment: String(x.jobType ?? ''), snippet: stripHtml(x.description).slice(0, 900) });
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
        publishedMs: Date.parse(x.Date_Opened), commitment: x.Job_Type, snippet: stripHtml(x.Job_Description).slice(0, 900) });
    }
  } else if (ats === 'recruitee') {
    const j = await getJson(`https://${token}.recruitee.com/api/offers/`);
    for (const x of (j && j.offers) || []) push({ id: `rc-${token}-${x.id}`, title: x.title, link: x.careers_url,
      loc: [x.location, x.country, x.remote ? 'Remote' : ''].filter(Boolean).join(', '),
      publishedMs: Date.parse(x.published_at), commitment: x.employment_type_code, snippet: stripHtml(x.description).slice(0, 900) });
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
      out.push({ ...r, countries: inTarget ? [T.countryCode] : [], boundless: [], worldwideOk: anywhere });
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
  const variants = [...new Set([base.replace(/[^a-z0-9]/g, ''), base.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''), key.replace(/[^a-z0-9]/g, '')])].filter(Boolean);
  let found = null;
  for (const ats of ['greenhouse', 'lever', 'ashby', 'recruitee', 'workable', 'smartrecruiters', 'keka', 'zoho']) {
    const tokens = ats === 'zoho' ? variants.flatMap(v => [`${v}.zohorecruit.in`, `${v}.zohorecruit.com`]) : variants;
    for (const token of tokens) {
      if ((await readBoard({ company, ats, token, region: 'auto' })).length) { found = { ats, token }; break; }
    }
    if (found) break;
  }
  cache[key] = found;
  return found;
}

async function verifyAtSource(candidates) {
  const cache = loadJson(ATS_CACHE_FILE, {});
  const watch = loadJson(WATCHLIST_FILE, []);
  const watchKeys = new Set(watch.map(w => w.ats + '|' + w.token));
  const kept = [], cut = [];
  let checked = 0, confirmed = 0, added = 0;
  for (const c of candidates) {
    if (!/HiringCafe|Himalayas|Jobicy/.test(c.source)) { kept.push(c); continue; }
    checked++;
    const ats = await findAts(c.company, cache);
    if (!ats) { kept.push({ ...c, sourceCheck: 'Employer board not found; date and location are the aggregator\'s, treat as unverified.' }); continue; }
    const rows = await readBoard({ company: c.company, ...ats, region: 'auto' });
    const t = normTitle(c.title);
    const match = rows.find(r => normTitle(r.title) === t) || rows.find(r => normTitle(r.title).includes(t) || t.includes(normTitle(r.title)));
    // A missing match may mean closed, or that the name led to a different company's board. Keep it, flagged.
    if (!match) { kept.push({ ...c, sourceCheck: `Not found on the ${ats.ats} board named "${ats.token}"; it may be closed, or that board may belong to a different company. Check by hand.` }); continue; }
    confirmed++;
    if (!watchKeys.has(ats.ats + '|' + ats.token)) { watch.push({ company: c.company, ats: ats.ats, token: ats.token, region: 'auto' }); watchKeys.add(ats.ats + '|' + ats.token); added++; }
    const realAge = ageDays(match.publishedMs);
    if (realAge !== null && realAge > MAX_AGE_DAYS) { cut.push({ company: c.company, title: c.title, why: `${c.source} showed it as new, but ${c.company}'s own board says posted ${realAge} days ago.` }); continue; }
    const loc = match.loc || '';
    // Only cut on an explicit gate like "Remote - US" or "Remote (EMEA)". Some systems put the
    // head-office country in the location even for roles open worldwide.
    const gated = (/remote\s*[-–(:]\s*(us|usa|united states|canada|emea|europe|uk|united kingdom|north america|namer|amer|americas|latam|india|apac)\b/i.test(loc) && !TARGET_TEXT.test(loc))
      || (!/remote/i.test(loc) && OTHER_REGION.test(loc) && !TARGET_TEXT.test(loc));
    if (loc && gated) { cut.push({ company: c.company, title: c.title, why: `${c.source} said open to you, but the employer's page says "${loc.slice(0, 80)}".` }); continue; }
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
  if (typeof j.yoe === 'number' && j.yoe > (cfg.maxYearsAsked ?? 10)) return { cut: `Asks for ${j.yoe} years.` };
  if (j.currency === PAY_CURRENCY && typeof j.payMax === 'number' && j.payMax > 0 && j.payMax < PAY_FLOOR) {
    return { cut: `Published band tops out at ${j.payMax} ${PAY_CURRENCY}, below your floor.` };
  }
  return { keep: true, age, dateUnknown: age === null, lane: laneOf(t, Array.isArray(j.commitment) ? j.commitment.join(' ') : j.commitment) };
}

async function main() {
  if (!existsSync(OUT)) mkdirSync(OUT, { recursive: true });
  const seen = new Set(loadJson(SEEN_FILE, []));
  const companyBlock = loadJson(COMPANY_BLOCK_FILE, []);
  const rejected = new Set(loadJson(REJECTED_FILE, []).map(k => k.toLowerCase().trim()));

  let rows = [];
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
  const [him, yc, boards, jcy] = await Promise.all([scrapeHimalayas(), scrapeYC(), scrapeWatchlist(), scrapeJobicy()]);
  rows = rows.concat(him, yc, boards, jcy);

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
    if (verdict.keep) passed.push({ ...j, ageDays: verdict.age, lane: verdict.lane,
      ...(verdict.dateUnknown ? { sourceCheck: 'Live on the company board but it shows no posting date. Check the date on the page before applying.' } : {}) });
    else cut.push({ company: j.company, title: j.title, why: verdict.cut });
  }
  const checkedAtSource = await verifyAtSource(passed);
  const candidates = checkedAtSource.kept;
  cut = cut.concat(checkedAtSource.cut);
  candidates.sort((a, b) => (a.ageDays ?? 99) - (b.ageDays ?? 99));

  const payload = {
    date: today(), scanned: unique.length, kept: candidates.length, cutCount: cut.length, candidates, cut,
    note: 'Candidates still need reading before you act on them. A listing can outlive the job.',
  };
  const file = join(OUT, today() + '.json');
  writeFileSync(file, JSON.stringify(payload, null, 2));
  // Only jobs actually handed to you count as seen. Cut jobs stay eligible, so a
  // filter change can bring them back.
  writeFileSync(SEEN_FILE, JSON.stringify([...seen, ...candidates.map(u => u.id)].slice(-4000), null, 2));
  console.log(`${payload.scanned} scanned, ${payload.kept} to verify, ${payload.cutCount} cut -> ${file}`);
}

main().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
