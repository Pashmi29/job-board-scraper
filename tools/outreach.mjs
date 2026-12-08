// Outreach tracker: who you applied to or wrote to, and when to follow up. Kept in outreach.json (gitignored).
// The board shows what is due today. Usage:
//   node tools/outreach.mjs list
//   node tools/outreach.mjs add "Company" "Role or reason" "channel: email/linkedin/form" ["person"] ["days until follow-up, default 7"]
//   node tools/outreach.mjs done <id> ["note"]        mark the follow-up as sent (sets the next one 7 days later)
//   node tools/outreach.mjs close <id> ["reason"]     stop following up (reply received, rejected, hired)
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const OUTREACH_FILE = join(ROOT, 'outreach.json');
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);

export function loadOutreach() {
  try { return JSON.parse(readFileSync(OUTREACH_FILE, 'utf8')); } catch { return []; }
}
const save = (rows) => writeFileSync(OUTREACH_FILE, JSON.stringify(rows, null, 1));

// Follow-ups due on or before today, oldest first.
export function dueToday(rows = loadOutreach()) {
  return rows.filter(r => r.status === 'open' && r.followUpOn && r.followUpOn <= today()).sort((a, b) => a.followUpOn.localeCompare(b.followUpOn));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [cmd, ...a] = process.argv.slice(2);
  const rows = loadOutreach();
  if (cmd === 'add') {
    const [company, role, channel, person = '', days = '7'] = a;
    if (!company) { console.error('add needs at least a company name'); process.exit(1); }
    const id = (rows.reduce((m, r) => Math.max(m, r.id), 0) || 0) + 1;
    rows.push({ id, company, role: role || '', channel: channel || '', person, sentOn: today(), followUpOn: addDays(today(), Number(days) || 7), followUps: 0, status: 'open', notes: '' });
    save(rows); console.log(`Added #${id} ${company}, follow up on ${addDays(today(), Number(days) || 7)}`);
  } else if (cmd === 'done' || cmd === 'close') {
    const r = rows.find(x => x.id === Number(a[0]));
    if (!r) { console.error('No entry with id', a[0]); process.exit(1); }
    if (cmd === 'done') { r.followUps++; r.followUpOn = r.followUps >= 2 ? null : addDays(today(), 7); if (r.followUps >= 2) r.status = 'waiting'; }
    else { r.status = 'closed'; r.followUpOn = null; }
    if (a[1]) r.notes = (r.notes ? r.notes + ' | ' : '') + today() + ': ' + a[1];
    save(rows); console.log(`#${r.id} ${r.company}: ${r.status}${r.followUpOn ? ', next follow-up ' + r.followUpOn : ''}`);
  } else {
    for (const r of rows) console.log(`#${r.id} ${r.company} | ${r.role} | ${r.channel} | sent ${r.sentOn} | ${r.status}${r.followUpOn ? ' | follow up ' + r.followUpOn : ''}`);
  }
}
