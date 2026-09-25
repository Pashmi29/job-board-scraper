# job-board-scraper

A daily scraper that builds a filtered board of genuinely new, genuinely open job postings.

Job boards are optimised for the employer, not the applicant. They surface roles that have been
open for months, re-list the same job across three sites, and quietly show you postings that are
closed to your country. This runs every morning and gives you only what is actually new and
actually open to you, plus a written reason for everything it threw away.

## What it does

**Reads five kinds of source.** Three job boards (HiringCafe, Himalayas, Y Combinator) and, through
their public APIs, any employer's own board on Greenhouse, Lever or Ashby.

**Gets past the bot walls.** HiringCafe blocks plain HTTP clients, so the scraper drives a real
headless Chrome for that one and uses cheaper direct fetches everywhere else. Y Combinator ships
its job data inside an Inertia `data-page` island rather than an API, so that gets parsed out of
the HTML.

**Trusts the employer's date, not the board's.** Each ATS names its publication date differently:
Greenhouse `updated_at`, Lever `createdAt` in epoch milliseconds, Ashby `publishedAt`. Board
listings show relative ages like "about 2 months ago", which are parsed back into days. A posting
with no trustworthy date is cut rather than guessed at, because posting age is the single best
predictor of whether anyone is still reading applications.

**Deduplicates twice.** Once within a run, by company plus title, because the same job appears on
several boards. Once across all runs, via `out/seen.json`, so anything that reaches your board is
new to you and you never re-read the same listing.

**Says why it cut things.** Every rejected posting is recorded with a plain-English reason
("Posted 41 days ago", "Location gate does not include your target region"). If the board comes
back thin, you can see whether the market is quiet or your filters are too tight.

**Fails loudly, per source.** If one source is unreachable, it logs the failure and the other
sources still run. It never returns a partial board that looks like a complete one.

## Output

`out/<date>.json`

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

Requires Node 18+ and a local Chrome.

```bash
npm install
cp config.example.json config.json
```

Then edit `config.json`. Nothing in `scrape.mjs` needs changing.

| Key | What it is |
|---|---|
| `maxAgeDays` | how old a posting can be before it is cut |
| `payFloor` / `payCurrency` | cut anything whose published band tops out below this |
| `roleMatch` | a regex for the job titles you want |
| `locationMatch` / `countryCodes` | your region, and how location strings are matched |
| `titleBlock` | regexes for titles to reject even when everything else fits |
| `sectorBlock` | industries to skip |
| `hiringCafeLocation` | HiringCafe's location object for your region |
| `ycPages` | which Y Combinator job pages to read |

```bash
npm run daily
```

`config.json` is gitignored, along with `blocklist.json`, `outreach.json` and `out/`. Your
criteria and your history stay on your machine.

## Running it on a schedule

It is a single Node script with no state beyond its own `out/` folder, so anything that can run a
command on a timer will do: cron, launchd, or a GitHub Actions workflow if you would rather it ran
without your laptop being open.

## Licence

MIT.
