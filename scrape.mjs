// Daily job scrape: a filtered morning board of genuinely new, genuinely open roles.
// Runs real Chrome headlessly because HiringCafe blocks plain HTTP clients.
// Output: out/<date>.json  -> { date, scanned, candidates[], cut[] }
// The judgement (verify on the employer's own board, write the notes) happens after this.

import puppeteer from 'puppeteer-core';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'out');
const SEEN_FILE = join(OUT, 'seen.json');

// ---- Config -------------------------------------------------------------
// Everything personal lives in config.json, which is gitignored.
// Copy config.example.json to config.json and edit it. Nothing below needs changing.
function loadJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}
const CFG_FILE = join(HERE, 'config.json');
if (!existsSync(CFG_FILE)) {
  console.error('No config.json found. Copy config.example.json to config.json and edit it.');
  process.exit(1);
}
const cfg = loadJson(CFG_FILE, null);

const CHROME = cfg.chromePath;
const UA = cfg.userAgent;
const MAX_AGE_DAYS = cfg.maxAgeDays;
const PAY_FLOOR = cfg.payFloor;              // in the currency named by cfg.payCurrency
const PAY_CURRENCY = cfg.payCurrency;
const TITLE_BLOCK = cfg.titleBlock.map(s => new RegExp(s, 'i'));
const SECTOR_BLOCK = cfg.sectorBlock.map(s => new RegExp(s, 'i'));
const ROLE_MATCH = new RegExp(cfg.roleMatch, 'i');
const LOCATION_MATCH = new RegExp(cfg.locationMatch, 'i');
const COUNTRY_CODES = cfg.countryCodes.map(s => s.toUpperCase());
const COMPANY_BLOCK_FILE = join(HERE, 'blocklist.json');
const HC_LOCATION = cfg.hiringCafeLocation;
const YC_PAGES = cfg.ycPages;
const YC_ROLE_OK = new RegExp(cfg.roleMatch, 'i');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const today = () => new Date().toISOString().slice(0, 10);


async function scrapeHiringCafe(page) {
  await page.goto('https://hiringcafe.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(2500);
  const buildId = await page.evaluate(() => window.__NEXT_DATA__ && window.__NEXT_DATA__.buildId);
  if (!buildId) throw new Error('HiringCafe: no buildId, the page did not load as expected');

  const departments = ['Marketing', 'Creative and Art Services'];
  const all = [];
  for (const dept of departments) {
    const state = {
      searchQuery: '',
      departments: [dept],
      locations: [HC_LOCATION],
      dateFetchedPastNDays: MAX_AGE_DAYS,
    };
    const hits = await page.evaluate(async (buildId, state) => {
      const url = '/_next/data/' + buildId + '/index.json?searchState=' + encodeURIComponent(JSON.stringify(state));
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      if (!res.ok) return { error: res.status };
      const json = await res.json();
      return { hits: (json.pageProps && json.pageProps.ssrHits) || [], total: json.pageProps && json.pageProps.ssrTotalCount };
    }, buildId, state);
    if (hits.error) { console.error('HiringCafe query failed for', dept, hits.error); continue; }
    for (const h of hits.hits) {
      const v = h.v5_processed_job_data || {};
      all.push({
        id: h.id || h.objectID,
        source: 'HiringCafe',
        title: (h.job_information || {}).title || v.core_job_title,
        company: v.company_name,
        companySite: v.company_website,
        sector: v.company_sector_and_industry,
        link: h.apply_url,
        publishedMs: v.estimated_publish_date_millis,
        countries: v.workplace_countries || [],
        boundless: v.boundless_workplace_countries || [],
        worldwideOk: !!v.is_workplace_worldwide_ok,
        cities: v.workplace_cities || [],
        yoe: v.min_industry_and_role_yoe,
        seniority: v.seniority_level,
        roleType: v.role_type,
        commitment: v.commitment,
        currency: v.listed_compensation_currency,
        payMin: v.yearly_min_compensation,
        payMax: v.yearly_max_compensation,
      });
    }
    await sleep(800);
  }
  return all;
}

async function scrapeHimalayas() {
  // Open JSON API, no login and no bot wall. It ignores filter params, so filter here.
  try {
    const res = await fetch('https://himalayas.app/jobs/api?limit=100', { headers: { accept: 'application/json' } });
    if (!res.ok) return [];
    const json = await res.json();
    const rows = json.jobs || json.data || [];
    return rows.map(j => ({
      id: 'him-' + (j.guid || j.id || j.slug),
      source: 'Himalayas',
      title: j.title,
      company: j.companyName || j.company,
      companySite: j.companyWebsite,
      sector: (j.categories || []).join(', '),
      link: j.applicationLink || j.url,
      publishedMs: j.pubDate ? Date.parse(j.pubDate) : (j.publishedAt ? Date.parse(j.publishedAt) : null),
      countries: (j.locationRestrictions || []).map(String),
      boundless: [],
      worldwideOk: /worldwide|anywhere|global/i.test((j.locationRestrictions || []).join(' ')),
      cities: [],
      yoe: j.minYearsExperience ?? null,
      seniority: j.seniority ? String(j.seniority) : null,
      roleType: null,
      commitment: j.employmentType,
      currency: j.salaryCurrency,
      payMin: j.minSalary,
      payMax: j.maxSalary,
    })).filter(j => {
      if (!j.title || !j.link) return false;
      // The feed carries every role on the site, so keep only marketing shaped ones.
      if (!ROLE_MATCH.test(j.title)) return false;
      // An empty locationRestrictions on Himalayas means unstated, NOT worldwide.
      const restr = j.countries.join(' ').toLowerCase();
      if (!restr) return false;
      return LOCATION_MATCH.test(restr);
    });
  } catch (e) {
    console.error('Himalayas unreachable:', e.message);
    return [];
  }
}

// ---- Y Combinator -------------------------------------------------------
// Public, no login. Job data ships inside an Inertia `data-page` island.
// Applying needs a free workatastartup account, so flag that on the board.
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
  for (const url of YC_PAGES) {
    try {
      const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' } });
      if (!res.ok) { console.error('YC', url, res.status); continue; }
      const html = await res.text();
      const m = html.match(/data-page="(.*?)"\s*>/s);
      if (!m) { console.error('YC: no data island at', url); continue; }
      const decoded = m[1]
        .replace(/&quot;/g, '"').replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'");
      const postings = (JSON.parse(decoded).props || {}).jobPostings || [];
      for (const j of postings) {
        const loc = j.location || '';
        const role = (j.role || '') + ' ' + (j.prettyRole || '') + ' ' + (j.title || '');
        if (!YC_ROLE_OK.test(role)) continue;
        // Keep anything open to your region or genuinely location-free. Drop other regions' remote.
        const targetOk = LOCATION_MATCH.test(loc) || /remote$/i.test(loc.trim()) || loc.trim() === '';
        const remoteElsewhere = new RegExp('remote \\((?!' + cfg.locationMatch + ')[^)]*\\)', 'i').test(loc);
        if (!targetOk || remoteElsewhere) continue;
        const ageD = relativeAgeToDays(j.createdAt);
        out.push({
          id: 'yc-' + j.id,
          source: 'Y Combinator',
          title: j.title,
          company: j.companyName,
          companySite: j.companyUrl ? 'https://www.ycombinator.com' + j.companyUrl : null,
          sector: j.companyOneLiner,
          link: j.url ? 'https://www.ycombinator.com' + j.url : j.applyUrl,
          publishedMs: ageD === null ? null : Date.now() - ageD * 86400000,
          countries: LOCATION_MATCH.test(loc) ? COUNTRY_CODES.slice(0, 1) : [],
          boundless: [],
          worldwideOk: /remote$/i.test(loc.trim()) || loc.trim() === '',
          cities: [loc],
          yoe: j.minExperience ? parseFloat(String(j.minExperience).replace(/[^0-9.]/g, '')) || null : null,
          seniority: null,
          roleType: j.type,
          commitment: j.type,
          currency: null,
          payMin: null,
          payMax: null,
          ycBatch: j.companyBatchName,
          hiringManager: j.hiringManager || null,
          salaryText: j.salaryRange || null,
          needsAccount: 'Applying needs a free workatastartup.com account.',
        });
      }
    } catch (e) {
      console.error('YC unreachable:', e.message);
    }
  }
  return out;
}

function ageDays(ms) {
  if (!ms) return null;
  return Math.round((Date.now() - ms) / 86400000);
}

function targetLocationOpen(j) {
  if (j.worldwideOk) return true;
  const hay = [...j.countries, ...j.boundless].map(s => s.toUpperCase());
  if (COUNTRY_CODES.some(c => hay.includes(c))) return true;
  return LOCATION_MATCH.test(String(j.countries.join(' ')));
}

function judge(j, seen, companyBlock) {
  const age = ageDays(j.publishedMs);
  if (seen.has(j.id)) return { cut: 'Already on a previous board.' };
  if (age === null) return { cut: 'No publication date, so freshness cannot be trusted.' };
  if (age > MAX_AGE_DAYS) return { cut: `Posted ${age} days ago.` };
  if (!targetLocationOpen(j)) return { cut: `Location gate does not include your target region (${j.countries.join(', ') || 'unstated'}).` };
  const name = (j.company || '').toLowerCase();
  if (companyBlock.some(c => name.includes(c.toLowerCase()))) return { cut: 'On your blocklist: already applied or already ruled out.' };
  const t = j.title || '';
  const hitBlock = TITLE_BLOCK.find(re => re.test(t));
  if (hitBlock) return { cut: `Title is outside your targets (${hitBlock.source.replace(/\\b|\(|\)|\?|\:/g, '')}).` };
  if (j.sector && SECTOR_BLOCK.some(re => re.test(j.sector))) return { cut: `Sector reads consumer-facing (${j.sector}).` };
  if (typeof j.yoe === 'number' && j.yoe > 10) return { cut: `Asks for ${j.yoe} years.` };
  if (j.currency === PAY_CURRENCY && typeof j.payMax === 'number' && j.payMax > 0 && j.payMax < PAY_FLOOR) {
    return { cut: `Published band tops out at ${j.payMax} ${PAY_CURRENCY}, below your floor.` };
  }
  return { keep: true, age };
}

async function main() {
  if (!existsSync(OUT)) mkdirSync(OUT, { recursive: true });
  const seen = new Set(loadJson(SEEN_FILE, []));
  const companyBlock = loadJson(COMPANY_BLOCK_FILE, []);

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--disable-blink-features=AutomationControlled'],
  });
  let rows = [];
  try {
    const page = await browser.newPage();
    await page.setUserAgent(UA);
    rows = await scrapeHiringCafe(page);
  } finally {
    await browser.close();
  }
  const [him, yc] = await Promise.all([scrapeHimalayas(), scrapeYC()]);
  rows = rows.concat(him, yc);

  // Deduplicate by company plus title.
  const byKey = new Map();
  for (const r of rows) {
    const key = ((r.company || '') + '|' + (r.title || '')).toLowerCase();
    if (!byKey.has(key)) byKey.set(key, r);
  }
  const unique = [...byKey.values()];

  const candidates = [];
  const cut = [];
  for (const j of unique) {
    const verdict = judge(j, seen, companyBlock);
    if (verdict.keep) candidates.push({ ...j, ageDays: verdict.age });
    else cut.push({ company: j.company, title: j.title, why: verdict.cut });
  }
  candidates.sort((a, b) => a.ageDays - b.ageDays);

  const payload = {
    date: today(),
    scanned: unique.length,
    kept: candidates.length,
    cutCount: cut.length,
    candidates,
    cut,
    note: 'candidates still need verifying on the employer\'s own board before they reach the board.',
  };
  const file = join(OUT, today() + '.json');
  writeFileSync(file, JSON.stringify(payload, null, 2));
  writeFileSync(SEEN_FILE, JSON.stringify([...seen, ...unique.map(u => u.id)].slice(-4000), null, 2));
  console.log(`${payload.scanned} scanned, ${payload.kept} to verify, ${payload.cutCount} cut -> ${file}`);
}

main().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
