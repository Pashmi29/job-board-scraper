// Turns a day's results (out/<date>.json) and your hand checks (reviewed.json) into a readable page,
// out/<date>.html, with clickable apply links. scrape.mjs calls this at the end of every run.
// Run on its own to rebuild the page for the latest run:  node tools/board.mjs
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const keyOf = (company, title) => `${company || ''}|${title || ''}`.toLowerCase().trim();

// What to prioritise among freshly funded companies: closest to her experience first.
const FIT_SIGNALS = [
  [/\baeo\b|\bgeo\b|ai search|ai answers|visibility in ai|answer engine|\bseo\b/i, 5, 'AEO / search'],
  [/research|insight|survey|interview|customer feedback/i, 4, 'research tech'],
  [/voice|call center|call centre|agent/i, 3, 'AI agents / voice'],
  [/health|clinical|patient|medical/i, 3, 'health tech'],
  [/india|bengaluru|bangalore|mumbai|delhi|gurugram|noida|pune|hyderabad|chennai/i, 2, 'India'],
  [/b2b|saas|enterprise|compliance|security/i, 1, 'B2B software'],
];

export function buildBoard(payload, reviewed = {}, dailyLinks = [], outreach = { due: [], newCompanies: [] }) {
  const byKey = new Map(payload.candidates.map(c => [keyOf(c.company, c.title), c]));
  const checked = Object.entries(reviewed).filter(([k, r]) => !k.startsWith('_') && r && r.verdict);
  const verdictOf = new Map(checked.map(([k, r]) => [k, r.verdict]));
  const label = { apply: 'Apply', maybe: 'Maybe', hold: 'Hold: check first', skip: 'Skip' };

  const checkedCard = ([k, r]) => {
    const c = byKey.get(k) || {};
    const [company, title] = [c.company || k.split('|')[0], c.title || k.split('|').slice(1).join('|')];
    const url = r.applyUrl || c.link;
    return `<article class="card ${esc(r.verdict)}">
  <div class="top"><span class="pill ${esc(r.verdict)}">${esc(label[r.verdict] || r.verdict)}</span>${c.fit != null ? `<span class="meta">Fit ${esc(c.fit)}</span>` : ''}</div>
  <h3>${esc(title)}</h3><p class="co">${esc(company)}</p>
  <p>${esc(r.why)}</p>
  ${r.form ? `<details><summary>What the form asks</summary><p>${esc(r.form)}</p></details>` : ''}
  ${url ? `<a class="btn" href="${esc(url)}" target="_blank" rel="noopener">Open application</a>` : ''}
</article>`;
  };

  const section = (v, heading) => {
    const items = checked.filter(([, r]) => r.verdict === v);
    return items.length ? `<h2>${heading} <span class="count">${items.length}</span></h2><div class="grid">${items.map(checkedCard).join('\n')}</div>` : '';
  };

  const unchecked = payload.candidates.filter(c => !verdictOf.has(keyOf(c.company, c.title))).slice(0, 25);
  const row = (c) => `<li><a href="${esc(c.link)}" target="_blank" rel="noopener">${esc(c.title)}</a>
  <span class="co">${esc(c.company)}</span>
  <span class="meta">Fit ${esc(c.fit)} · ${c.ageDays ?? '?'} days old · ${esc(c.source)}</span>
  ${(c.fitWhy || []).length ? `<span class="tags">${c.fitWhy.map(t => `<span>${esc(t)}</span>`).join('')}</span>` : ''}</li>`;
  const skipped = checked.filter(([, r]) => r.verdict === 'skip');

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Job board ${esc(payload.date)}</title>
<style>
:root{--bg:#f7f7f5;--card:#fff;--ink:#1d1d1b;--muted:#6b6b66;--line:#e4e4df;--apply:#1f7a4d;--maybe:#a8650b;--hold:#5f6470;--skip:#9a3b3b;--btn:#1d1d1b;--btnInk:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--card:#20201e;--ink:#ecebe6;--muted:#a3a29b;--line:#34342f;--apply:#4fbf86;--maybe:#e0a24a;--hold:#9aa0ab;--skip:#d98080;--btn:#ecebe6;--btnInk:#161615}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1000px;margin:0 auto;padding:24px 16px 64px}h1{font-size:26px;margin:0 0 4px}.sub{color:var(--muted);margin:0 0 24px}
h2{font-size:19px;margin:32px 0 12px}.count{color:var(--muted);font-weight:400}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:14px}
.card{background:var(--card);border:1px solid var(--line);border-left:4px solid var(--hold);border-radius:10px;padding:16px;display:flex;flex-direction:column;gap:6px}
.card.apply{border-left-color:var(--apply)}.card.maybe{border-left-color:var(--maybe)}
.card h3{margin:4px 0 0;font-size:17px}.card p{margin:0}.co{color:var(--muted)}
.top{display:flex;justify-content:space-between;align-items:center}.meta{color:var(--muted);font-size:14px}
.pill{font-size:13px;font-weight:600;padding:2px 10px;border-radius:99px;color:#fff;background:var(--hold)}.pill.apply{background:var(--apply)}.pill.maybe{background:var(--maybe)}
details{font-size:14px;color:var(--muted)}summary{cursor:pointer;color:var(--ink)}
.btn{margin-top:auto;align-self:flex-start;background:var(--btn);color:var(--btnInk);text-decoration:none;padding:8px 14px;border-radius:8px;font-weight:600;font-size:14px}
ul.list{list-style:none;padding:0;margin:0;background:var(--card);border:1px solid var(--line);border-radius:10px}
ul.list li{padding:12px 16px;border-top:1px solid var(--line);display:flex;flex-wrap:wrap;gap:4px 12px;align-items:baseline}ul.list li:first-child{border-top:0}
ul.list a{color:var(--ink);font-weight:600}.tags{display:flex;flex-wrap:wrap;gap:4px;width:100%}.tags span{font-size:12px;border:1px solid var(--line);border-radius:99px;padding:0 8px;color:var(--muted)}
.skip li{color:var(--muted)}
</style></head><body><main>
<h1>Your job board</h1>
<p class="sub">Run of ${esc(payload.date)}: ${esc(payload.scanned)} jobs scanned, ${esc(payload.kept)} passed your filters. Checked jobs come first, then the rest, best fit first.</p>
${outreach.due.length ? `<h2>Follow-ups due today <span class="count">${outreach.due.length}</span></h2>
<p class="sub">Send each yourself, with the company's audit attached where you have one. Then mark it sent: <code>node tools/outreach.mjs done &lt;id&gt;</code>.</p>
<ul class="list">${outreach.due.map(r => `<li><span><b>#${esc(r.id)} ${esc(r.company)}</b> · ${esc(r.role)}</span><span class="meta">${esc(r.channel)}${r.person ? ' · ' + esc(r.person) : ''} · sent ${esc(r.sentOn)}${r.notes ? ' · ' + esc(r.notes) : ''}</span></li>`).join('\n')}</ul>` : ''}
${outreach.newCompanies.length ? `<h2>Just raised money: write to them <span class="count">${outreach.newCompanies.length} from this week's funding news</span></h2>
<p class="sub">Freshly funded companies hire marketers within weeks, often before posting a job. Find the marketing head or founder on LinkedIn and send a two-line note with one relevant proof point.</p>
<ul class="list">${outreach.newCompanies.map(c => `<li><a href="${esc(c.link)}" target="_blank" rel="noopener">${esc(c.company)}</a><span class="meta">${esc(c.headline)}</span>${c.why.length ? `<span class="tags">${c.why.map(w => `<span>${esc(w)}</span>`).join('')}</span>` : ''}${c.ats ? `<span class="meta">Hiring system found (${esc(c.ats)}, ${esc(c.openRoles)} open roles), now on your watchlist. Name match not verified: check it is the same company.</span>` : ''}</li>`).join('\n')}</ul>` : ''}
${dailyLinks.length ? `<h2>Daily LinkedIn checks <span class="count">open, read, done in 10 minutes</span></h2>
<p class="sub">Saved searches you open yourself. Nothing here logs in to LinkedIn or reads it automatically. Paste any good post into posts-inbox.txt and the next run scores it.</p>
<ul class="list">${dailyLinks.map(l => `<li><a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>${l.why ? `<span class="meta">${esc(l.why)}</span>` : ''}</li>`).join('\n')}</ul>` : ''}
${section('apply', 'Apply')}
${section('maybe', 'Maybe')}
${section('hold', 'Hold: check before applying')}
<h2>Not checked yet <span class="count">top ${unchecked.length} by fit</span></h2>
<ul class="list">${unchecked.map(row).join('\n')}</ul>
${skipped.length ? `<h2>Skipped after checking <span class="count">${skipped.length}</span></h2><ul class="list skip">${skipped.map(([k, r]) => `<li><span>${esc(k.replace('|', ': '))}</span><span class="meta">${esc(r.why)}</span></li>`).join('')}</ul>` : ''}
</main></body></html>`;
}

export function writeBoard(date) {
  const payload = JSON.parse(readFileSync(join(ROOT, 'out', `${date}.json`), 'utf8'));
  const reviewedFile = join(ROOT, 'reviewed.json');
  const reviewed = existsSync(reviewedFile) ? JSON.parse(readFileSync(reviewedFile, 'utf8')) : {};
  const cfgFile = join(ROOT, 'config.json');
  const dailyLinks = existsSync(cfgFile) ? (JSON.parse(readFileSync(cfgFile, 'utf8')).linkedinDailyLinks || []) : [];
  // Follow-ups due (outreach.json) and the latest funding-news finds (out/discover-*.json), ranked by fit.
  const todayStr = new Date().toISOString().slice(0, 10);
  let due = [];
  try { due = JSON.parse(readFileSync(join(ROOT, 'outreach.json'), 'utf8')).filter(r => r.status === 'open' && r.followUpOn && r.followUpOn <= todayStr); } catch {}
  let newCompanies = [];
  const lastDiscover = readdirSync(join(ROOT, 'out')).filter(f => /^discover-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().pop();
  if (lastDiscover) {
    const d = JSON.parse(readFileSync(join(ROOT, 'out', lastDiscover), 'utf8'));
    newCompanies = d.companies.map(c => {
      const text = c.company + ' ' + c.headline;
      const hits = FIT_SIGNALS.filter(([re]) => re.test(text));
      return { ...c, score: hits.reduce((s, [, w]) => s + w, 0), why: hits.map(([, , l]) => l) };
    }).filter(c => c.score >= 3).sort((a, b) => b.score - a.score).slice(0, 15);
  }
  const file = join(ROOT, 'out', `${date}.html`);
  writeFileSync(file, buildBoard(payload, reviewed, dailyLinks, { due, newCompanies }));
  return file;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const latest = readdirSync(join(ROOT, 'out')).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().pop();
  if (!latest) { console.error('No results in out/ yet. Run npm run daily first.'); process.exit(1); }
  console.log('Board:', writeBoard(latest.replace('.json', '')));
}
