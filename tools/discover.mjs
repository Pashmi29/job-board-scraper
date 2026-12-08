// Weekly new-company finder. Reads startup funding news, pulls out companies that just raised money,
// checks whether their hiring system is one the scraper can read, adds those to watchlist.json, and writes
// out/discover-<date>.json for the board's "New companies" outreach list.
// Freshly funded companies tend to hire marketers within weeks, often before posting publicly.
// Run on its own:  node tools/discover.mjs      (scrape.mjs also runs it when the last one is 7+ days old)
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'out');
const loadJson = (p, f) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return f; } };
const cfg = loadJson(join(ROOT, 'config.json'), {});
const UA = { 'user-agent': 'Mozilla/5.0 job-board-scraper (personal job search; RSS reader)' };
const t = (ms) => AbortSignal.timeout(ms);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const today = () => new Date().toISOString().slice(0, 10);

// Google News search feeds: public RSS, read once a week, a handful of queries. "when:7d" = last 7 days.
const gnews = (q) => 'https://news.google.com/rss/search?q=' + encodeURIComponent(q) + '&hl=en-IN&gl=IN&ceid=IN:en';
const FEEDS = cfg.fundingFeeds || [
  gnews('B2B SaaS startup raises India when:7d'),
  gnews('AI startup raises funding India when:7d'),
  gnews('healthtech raises funding when:7d'),
  gnews('"AI agents" startup raises when:7d'),
  gnews('"voice AI" raises when:7d'),
  gnews('"answer engine" OR "AI search" OR GEO startup raises when:7d'),
  gnews('market research OR insights startup raises when:7d'),
  'https://inc42.com/feed/',
  'https://yourstory.com/feed',
  'https://economictimes.indiatimes.com/tech/funding/rssfeeds/78570540.cms',
  'https://techcrunch.com/category/venture/feed/',
  'https://news.crunchbase.com/feed/',
];
// Which raises matter: B2B software, AI, health tech, research and data. Consumer brands rarely hire your kind of marketer.
const RELEVANT = new RegExp(cfg.discoverRelevant || 'b2b|saas|enterprise|\\bai\\b|artificial intelligence|genai|agent|voice|health ?tech|healthcare|clinical|research|insights|analytics|data|developer|security|compliance|marketing tech|martech|software|platform|automation', 'i');
const SKIP = new RegExp(cfg.discoverSkip || 'd2c|food|restaurant|fashion|apparel|jewell|beverage|cosmetic|\\bipo\\b|fund (i|ii|iii|iv|v)\\b|closes .*fund|launches .*fund|for (late-stage|early-stage)? ?startups|new fund|venture fund|\\bbets\\b|to back startups|lab-grown|crypto|token|stablecoin', 'i');
const RAISE = /^(.*?)\s+(raises|bags|secures|lands|nets|picks up|gets|scores|snags|grabs|announces)\s+(.*?)(\$|₹|rs\.?|inr|usd|eur|mn\b|million|crore|cr\b|bn\b|billion|seed|series)/i;

const unescape = (s) => String(s || '').replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').replace(/&#8217;|&#039;|&#39;|&rsquo;/g, "'").replace(/&#8216;|&lsquo;/g, "'").replace(/&quot;|&#8220;|&#8221;/g, '"').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const tag = (item, name) => unescape((item.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`)) || [])[1]);

// "Exclusive: Brazil's Fly Media Raises $10M" -> "Fly Media"; "Bengaluru-based AI startup Foo raises" -> "Foo"
function companyFrom(title) {
  const m = title.match(RAISE);
  if (!m) return null;
  let s = m[1].replace(/^[^:]{0,25}:\s*/, '').trim();
  s = s.replace(/^.*['’]s\s+/, '');                               // drop "Sachin Bansal's", "Brazil's"
  s = s.replace(/^.*\b(startup|platform|company|firm|maker|provider|unicorn)\s+/i, ''); // drop descriptors
  s = s.replace(/^(\w+-based\s+)/i, '');
  s = s.replace(/^[\w-]+-backed\s+/i, '').replace(/\s+(reportedly|officially|now)$/i, '');
  const words = s.split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 4) return null;
  // A company name starts with a capital or a digit; "with Cincinnati ties" or "AI Startup" are not names.
  if (!/^[A-Z0-9]/.test(words[0]) || /^(ai startup|startup|a startup|the startup)$/i.test(s)) return null;
  // Names are capitalised word by word ("Channel Talk", "Agent.Shop"); "AI agent orchestration" is a phrase.
  if (words.some(w => /^[a-z]{4,}/.test(w))) return null;
  return words.join(' ');
}

// --- hiring-system probe (same systems the scraper reads) ---
async function j(url, opts = {}) { try { const r = await fetch(url, { headers: UA, signal: t(12000), ...opts }); return r.ok ? await r.json() : null; } catch { return null; } }
const probes = {
  greenhouse: async s => { const x = await j(`https://boards-api.greenhouse.io/v1/boards/${s}/jobs`); return x && Array.isArray(x.jobs) && x.jobs.length ? x.jobs.map(a => ({ title: a.title, loc: (a.location || {}).name || '' })) : null; },
  lever: async s => { const x = await j(`https://api.lever.co/v0/postings/${s}?mode=json`); return Array.isArray(x) && x.length ? x.map(a => ({ title: a.text, loc: [(a.categories || {}).location, a.workplaceType].filter(Boolean).join(', ') })) : null; },
  ashby: async s => { const x = await j(`https://api.ashbyhq.com/posting-api/job-board/${s}`); return x && Array.isArray(x.jobs) && x.jobs.length ? x.jobs.map(a => ({ title: a.title, loc: [a.location, a.isRemote ? 'Remote' : ''].filter(Boolean).join(', ') })) : null; },
  smartrecruiters: async s => { const x = await j(`https://api.smartrecruiters.com/v1/companies/${s}/postings?limit=100`); return x && x.totalFound > 0 ? x.content.map(a => ({ title: a.name, loc: [(a.location || {}).city, (a.location || {}).country, (a.location || {}).remote ? 'Remote' : ''].filter(Boolean).join(', ') })) : null; },
  recruitee: async s => { const x = await j(`https://${s}.recruitee.com/api/offers/`); return x && Array.isArray(x.offers) && x.offers.length ? x.offers.map(a => ({ title: a.title, loc: [a.location, a.remote ? 'Remote' : ''].filter(Boolean).join(', ') })) : null; },
};
async function probe(name) {
  const base = name.replace(/\b(inc|llc|ltd|labs|ai|technologies|technology|health|hq)\b\.?/gi, '').trim();
  const variants = [...new Set([name.replace(/[^A-Za-z0-9]/g, ''), name.toLowerCase().replace(/[^a-z0-9]/g, ''), name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), base.toLowerCase().replace(/[^a-z0-9]/g, ''), name.toLowerCase().replace(/[^a-z0-9]/g, '') + 'ai'])].filter(v => v.length > 2);
  // All systems and name variants at once, then the first hit in priority order.
  const tries = Object.keys(probes).flatMap(ats => variants.map(v => ({ ats, v })));
  const results = await Promise.all(tries.map(x => probes[x.ats](x.v)));
  const i = results.findIndex(Boolean);
  return i >= 0 ? { ats: tries[i].ats, token: tries[i].v, rows: results[i] } : null;
}

export async function discover({ log = console.log } = {}) {
  const seen = new Map();
  for (const feed of FEEDS) {
    let xml = '';
    try { xml = await (await fetch(feed, { headers: UA, signal: t(20000) })).text(); } catch { log('Funding feed unreachable:', feed); continue; }
    for (const item of xml.split('<item').slice(1)) {
      // Google News titles end in " - Publisher"; drop it.
      const title = tag(item, 'title').replace(/\s+-\s+[^-]{2,60}$/, '');
      const desc = tag(item, 'description').slice(0, 600);
      const link = tag(item, 'link') || (item.match(/<link[^>]*href="([^"]+)"/) || [])[1] || '';
      const date = Date.parse(tag(item, 'pubDate')) || null;
      if (date && Date.now() - date > (cfg.discoverDays || 10) * 864e5) continue;
      if (SKIP.test(title) || !RELEVANT.test(title + ' ' + desc)) continue;
      const company = companyFrom(title);
      if (!company || seen.has(company.toLowerCase())) continue;
      seen.set(company.toLowerCase(), { company, headline: title, link, date: date ? new Date(date).toISOString().slice(0, 10) : null, source: new URL(feed).hostname });
    }
  }
  const found = [...seen.values()];
  log(`New-company finder: ${found.length} relevant funding announcements in the last ${cfg.discoverDays || 10} days`);

  const watchFile = join(ROOT, 'watchlist.json');
  const watch = loadJson(watchFile, []);
  const keys = new Set(watch.map(w => w.ats + '|' + String(w.token).toLowerCase()));
  const names = new Set(watch.map(w => String(w.company).toLowerCase()));
  const MK = /\bmarketing\b|marketer|\bseo\b|\baeo\b|\bgeo\b|content|growth|brand|demand gen|communications/i;
  let added = 0;
  for (const c of found) {
    c.alreadyWatched = names.has(c.company.toLowerCase());
    const hit = c.alreadyWatched ? null : await probe(c.company);
    if (hit) {
      c.ats = hit.ats; c.token = hit.token;
      c.openRoles = hit.rows.length;
      c.marketingRoles = hit.rows.filter(r => MK.test(r.title)).slice(0, 5);
      if (!keys.has(hit.ats + '|' + hit.token.toLowerCase())) {
        watch.push({ company: c.company, ats: hit.ats, token: hit.token, region: '', segment: 'funding signal', addedOn: today() });
        keys.add(hit.ats + '|' + hit.token.toLowerCase()); added++;
      }
    }
    await sleep(200);
  }
  writeFileSync(watchFile, JSON.stringify(watch, null, 1));
  if (!existsSync(OUT)) mkdirSync(OUT, { recursive: true });
  const file = join(OUT, `discover-${today()}.json`);
  writeFileSync(file, JSON.stringify({ date: today(), companies: found }, null, 2));
  log(`New-company finder: ${found.filter(c => c.ats).length} have a readable hiring system, ${added} added to the watchlist -> ${file}`);
  return found;
}

export function lastDiscoverAgeDays() {
  if (!existsSync(OUT)) return Infinity;
  const last = readdirSync(OUT).filter(f => /^discover-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().pop();
  return last ? (Date.now() - Date.parse(last.slice(9, 19))) / 864e5 : Infinity;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const found = await discover();
  for (const c of found) console.log(`- ${c.company} | ${c.ats ? c.ats + ' (' + c.openRoles + ' open)' : 'hiring system not found'} | ${c.headline}`);
}
