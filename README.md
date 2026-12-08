# job-board-scraper

A daily scraper that builds a filtered board of genuinely new, genuinely open job postings.

Job boards are optimised for the employer, not the applicant. They surface roles that have been
open for months, re-list the same job across three sites, and quietly show you postings that are
closed to your country. This runs every morning and gives you only what is actually new and
actually open to you, plus a written reason for everything it threw away.

## What it does

**Reads seven job boards and eight kinds of company hiring system.** The boards are HiringCafe,
Himalayas, Jobicy, Remotive, Remote OK, We Work Remotely and Y Combinator. Any of them can be
switched off with `disabledSources`. The hiring systems are Greenhouse, Lever, Ashby, Workable,
SmartRecruiters, Recruitee, Keka and Zoho Recruit (the last two are common with Indian companies and
rarely reach the big job boards). Companies to watch go in `watchlist.json`, and
`node tools/probe-ats.mjs <name>` tells you which system a company uses.

**Reads every page, not just the first.** HiringCafe's department filter misses about half the
relevant roles, so it runs department and keyword searches and pages through all of them.
Himalayas' plain feed returns only the newest 100 of roughly 96,000 jobs, so it uses the search
API filtered to your country instead.

**Checks every job-board find against the employer's own page.** Aggregators re-date old postings
(a 64-day-old job shown as "1 day ago") and sometimes list the wrong countries. For every candidate
from a job board, the scraper finds the company's own hiring system, reads the real posting date
and location there, and cuts the job if either fails. Companies confirmed this way are added to
your watchlist, so the list grows by itself.

**Gets past the bot walls.** HiringCafe blocks plain HTTP clients, so the scraper drives a real
headless Chrome for that one and uses cheaper direct fetches everywhere else. Y Combinator ships
its job data inside an Inertia `data-page` island rather than an API, so that gets parsed out of
the HTML.

**Trusts the employer's date, not the board's.** Each system names its publication date
differently (Greenhouse `first_published`, Lever `createdAt` in epoch milliseconds, Ashby
`publishedAt`, Keka `publishedOn`, Zoho `Date_Opened`, Himalayas `pubDate` in Unix seconds). A
job-board posting with no trustworthy date is cut rather than guessed at, because posting age is
the single best predictor of whether anyone is still reading applications. A posting that is live
on the company's own site but undated is kept and flagged for a manual date check.

**Deduplicates twice.** Once within a run, by company plus title, because the same job appears on
several boards. Once across all runs, via `out/seen.json`, so anything that reaches your board is
new to you and you never re-read the same listing.

**Reads hiring posts, safely.** Many roles are only announced in a post. The scraper never logs in to
LinkedIn or reads it with your account (that breaks LinkedIn's User Agreement and gets accounts
restricted). Instead: paste posts you see into `posts-inbox.txt` (text and link, `---` between posts)
and they are scored like any other job; and, if you add a Brave Search API key (`braveApiKey`), it
searches the public web index for recent `linkedin.com/posts` hiring posts using `linkedinPostQueries`.

**Finds new companies every week.** `tools/discover.mjs` reads startup funding news (Google News search
feeds, Inc42, YourStory, Economic Times, TechCrunch, Crunchbase News), picks out companies that just raised
money in relevant fields, and adds the ones whose hiring system it can read to the watchlist. The board lists
the best fits to write to, since freshly funded companies hire within weeks, often before posting a job.

**Tracks outreach.** `tools/outreach.mjs` keeps who you applied to or wrote to and when to follow up
(`outreach.json`, gitignored); the board shows the follow-ups due today.

**Ranks what is left by fit.** Each kept role gets a fit score from weighted keywords you set
(`fitKeywords`), with title matches counting double and a bonus for employers you'd prefer
(`preferredCompanies`). The board is sorted best fit first and says which keywords matched.

**Checks pay in your currency.** Published bands are turned into a yearly figure (Himalayas and
Jobicy often publish monthly or hourly pay) and converted to your currency with that day's
exchange rate, then compared with your floor.

**Remote only, if you want.** With `remoteOnly` on, anything that says hybrid, on-site, or only
names a city is cut, with the reason.

**Says why it cut things.** Every rejected posting is recorded with a plain-English reason
("Posted 41 days ago", "Location gate does not include your target region"). If the board comes
back thin, you can see whether the market is quiet or your filters are too tight.

**Fails loudly, per source.** If one source is unreachable, it logs the failure and the other
sources still run. It never returns a partial board that looks like a complete one.

## Output

`out/<date>.csv` opens in Excel: fit score, company, title, age, location, pay, why it fits, and the link.

`out/<date>.json` has everything, including the cut list:

```json
{
  "date": "2026-09-25",
  "scanned": 412,
  "kept": 7,
  "cutCount": 405,
  "candidates": [ ... ],
  "cut": [ { "company": "...", "title": "...", "why": "Posted 41 days ago." } ]
}
```

Candidates still need verifying on the employer's own board before you act on them. A listing can
outlive the job.

## Setup

New laptop, or not technical? Follow [SETUP-NEW-LAPTOP.md](SETUP-NEW-LAPTOP.md) step by step.

Requires Node 18+ and a local Chrome.

```bash
npm install
cp config.example.json config.json
cp watchlist.example.json watchlist.json
```

On Windows (PowerShell), use `Copy-Item` instead of `cp`, and set `chromePath` to
`C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe`. Chrome is only needed for HiringCafe.

Then edit `config.json`. Nothing in `scrape.mjs` needs changing.

| Key | What it is |
|---|---|
| `disabledSources` | sources to skip: `hiringcafe`, `himalayas`, `jobicy`, `remotive`, `remoteok`, `wwr`, `yc`, `watchlist` |
| `maxAgeDays` | how old a posting can be before it is cut |
| `maxYearsAsked` | cut postings that ask for more years than this |
| `payFloor` / `payCurrency` | cut anything whose published band tops out below this (yearly, in `payCurrency`) |
| `fxAuto` / `fxToPayCurrency` | fetch today's exchange rates, with fallback rates if that fails |
| `remoteOnly` | cut anything that is not explicitly remote |
| `discoverEveryDays` / `discoverDays` / `fundingFeeds` / `discoverRelevant` / `discoverSkip` | the weekly new-company finder (`tools/discover.mjs`): how often it runs (default 7 days), how far back it reads funding news (default 10 days), which feeds, and which raises count. Readable companies join the watchlist; the board lists the best fits to write to |
| `linkedinDailyLinks` | saved LinkedIn post and job searches, shown on the board for you to open yourself (nothing reads LinkedIn automatically) |
| `workdaySearches` | keywords for companies on Workday (watchlist `ats: "workday"`, `token: "tenant\|wdN\|site"`). Experimental: Workday's public search is undocumented and often rate-limits |
| `commitmentBlock` | cut by employment type, e.g. `contract\|freelance\|part.?time` |
| `fitKeywords` / `preferredCompanies` / `preferredCompanyBonus` / `minFit` | how roles are scored and ranked, and the lowest score to keep |
| `remotiveCategories` / `remotiveSearches` / `remoteOkTags` / `wwrFeeds` | what to read on Remotive, Remote OK and We Work Remotely |
| `braveApiKey` / `linkedinPostQueries` / `linkedinPostFreshness` | optional: find public LinkedIn hiring posts through Brave Search (`pd` day, `pw` week, `pm` month). Or set the `BRAVE_API_KEY` environment variable |
| `roleMatch` / `roleBlock` | regexes for the titles you want, and for look-alikes you don't |
| `titleBlock` / `sectorBlock` | extra title and industry patterns to reject |
| `lanes` | optional labels for kinds of role (for example contract work) |
| `target` | your country code and name, how its places appear in location text, and the regions that are not open to you |
| `hiringCafeDepartments` / `hiringCafeQueries` / `hiringCafeLocation` | what to search on HiringCafe, and its location object for your region |
| `himalayasQueries` | keywords to search on Himalayas |
| `jobicyGeos` / `jobicyIndustry` / `jobicyGeoMatch` | Jobicy regions and industry to read, and which region labels count as open to you |
| `ycPages` | which Y Combinator job pages to read |

```bash
npm run daily
```

`config.json`, `watchlist.json`, `blocklist.json`, `rejected.json`, `ats-cache.json` and `out/` are
gitignored. Your criteria and your history stay on your machine.

## Running it on a schedule

It is a single Node script with no state beyond its own `out/` folder, so anything that can run a
command on a timer will do: cron, launchd, or a GitHub Actions workflow if you would rather it ran
without your laptop being open.

## Licence

MIT.
