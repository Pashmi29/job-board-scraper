// Finds which public hiring system (ATS) a company uses, by trying its name as a token on each.
// Usage: node tools/probe-ats.mjs name1 name2 ...   -> prints JSON lines {company, ats, token, jobs}
const UA = { 'user-agent': 'Mozilla/5.0 job-board-probe' };
const t = (ms) => AbortSignal.timeout(ms);
async function tryJson(url, opts = {}) {
  try { const r = await fetch(url, { headers: UA, signal: t(15000), ...opts }); if (!r.ok) return null; return await r.json(); } catch { return null; }
}
const probes = {
  greenhouse: async s => { const j = await tryJson(`https://boards-api.greenhouse.io/v1/boards/${s}/jobs`); return j && Array.isArray(j.jobs) ? j.jobs.length : null; },
  lever: async s => { const j = await tryJson(`https://api.lever.co/v0/postings/${s}?mode=json`); return Array.isArray(j) && j.length ? j.length : null; },
  ashby: async s => { const j = await tryJson(`https://api.ashbyhq.com/posting-api/job-board/${s}`); return j && Array.isArray(j.jobs) ? j.jobs.length : null; },
  workable: async s => { const j = await tryJson(`https://apply.workable.com/api/v3/accounts/${s}/jobs`, { method: 'POST', headers: { ...UA, 'content-type': 'application/json' }, body: '{}' }); return j && Array.isArray(j.results) ? (j.total ?? j.results.length) : null; },
  smartrecruiters: async s => { const j = await tryJson(`https://api.smartrecruiters.com/v1/companies/${s}/postings?limit=1`); return j && j.totalFound > 0 ? j.totalFound : null; },
  // Keka and Zoho Recruit (added 29 Sep): common with Indian companies.
  keka: async s => {
    try {
      const r = await fetch(`https://${s}.keka.com/careers/`, { headers: UA, signal: t(15000), redirect: 'manual' });
      if (r.status !== 200) return null;
      const guid = ((await r.text()).match(/\/ats\/documents\/([0-9a-f-]{36})\/careerportal/) || [])[1];
      if (!guid) return null;
      const j = await tryJson(`https://${s}.keka.com/careers/api/embedjobs/default/active/${guid}`);
      return Array.isArray(j) ? Math.max(j.length, 1) : null;
    } catch { return null; }
  },
  zoho: async s => {
    for (const host of [`${s}.zohorecruit.in`, `${s}.zohorecruit.com`]) {
      try {
        const r = await fetch(`https://${host}/jobs/Careers`, { headers: UA, signal: t(15000) });
        const txt = await r.text();
        if (/Page does not exist/.test(txt) || !/id="jobs"/.test(txt)) continue;
        const raw = (txt.match(/value="([^"]*)" id="jobs"/) || [])[1] || '[]';
        const n = (raw.match(/Posting_Title/g) || []).length;
        return { host, n: Math.max(n, 1) };
      } catch {}
    }
    return null;
  },
  recruitee: async s => { const j = await tryJson(`https://${s}.recruitee.com/api/offers/`); return j && Array.isArray(j.offers) && j.offers.length ? j.offers.length : null; },
};
const names = process.argv.slice(2);
await Promise.all(names.map(async name => {
  const variants = [...new Set([name, name.toLowerCase(), name.toLowerCase().replace(/[^a-z0-9]/g, '')])];
  for (const [ats, fn] of Object.entries(probes)) {
    for (const v of variants) {
      const n = await fn(v);
      if (n && typeof n === 'object') { console.log(JSON.stringify({ company: name, ats, token: n.host, jobs: n.n })); return; }
      if (n) { console.log(JSON.stringify({ company: name, ats, token: v, jobs: n })); return; }
    }
  }
  console.log(JSON.stringify({ company: name, ats: null }));
}));
