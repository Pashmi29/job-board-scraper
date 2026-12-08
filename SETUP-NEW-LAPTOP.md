# Setting this up on a new laptop (Windows, no coding needed)

About 20 minutes. Do the steps in order. Wherever it says "type", type it exactly and press Enter.

## 1. Install two free programs

1. **Node.js** (runs the scraper): go to https://nodejs.org, click the big **LTS** download button, open
   the file, and click **Next** until it says Finished. Keep all the default ticks.
2. **Git** (copies the code from GitHub): go to https://git-scm.com/download/win, download the
   **64-bit Git for Windows Setup**, open it, and click **Next** until Finished. Keep the defaults.

Restart the laptop once both are installed.

## 2. Get the code, then put your personal files back

**a. The code (from GitHub).** Open **PowerShell** (Start menu, type PowerShell), then type:

```
cd $HOME\Documents
git clone https://github.com/Pashmi29/job-board-scraper.git "Job search\job-board-scraper"
```

You now have `Documents\Job search\job-board-scraper`.

**b. Your personal files (from your email).** Settings, watchlist, tracker, answers and audits are
**not** on GitHub, on purpose. They are in the zip you emailed yourself (subject "Job search handover").

1. Download the zip from that email.
2. Right-click it and choose **Extract All**.
3. Open the extracted folder, open the **Job search** folder inside it, select everything
   (Ctrl + A), copy it (Ctrl + C), go to `Documents\Job search` and paste (Ctrl + V).
   If Windows asks, choose **Replace the files in the destination**.

No backup? In `job-board-scraper`, copy `config.example.json` to `config.json` and
`watchlist.example.json` to `watchlist.json`, and ask Claude to fill them in for you.

## 3. Install the scraper's parts (once)

Open **PowerShell** and type:

```
cd "$HOME\Documents\Job search\job-board-scraper"
npm install
```

## 4. Run it

Every morning, in PowerShell:

```
cd "$HOME\Documents\Job search\job-board-scraper"
npm run daily
```

It takes about 5 minutes. When it finishes it prints **Board (open this):** followed by a file path.
Open that file (double-click it in File Explorer: `job-board-scraper\out\<today's date>.html`).

## 5. Optional: LinkedIn hiring posts via Brave Search

1. Sign up at https://api-dashboard.search.brave.com/register and choose the **Search** plan
   (it includes monthly free credit; it asks for a card).
2. **API Keys → Add API Key**, copy it.
3. Open `config.json` in Notepad, find `"braveApiKey": ""`, paste the key between the quotes, save.

## 6. Pushing updates to GitHub (only if Claude changed the code)

The first push opens a GitHub sign-in window: choose **Sign in with your browser** and approve.
After that, Claude can push for you.

## 7. Starting Claude on the new laptop

Open Claude Code (desktop app), choose the folder `Documents\Job search`, and say:
**"Read START-HERE-for-Claude.md and continue my job search."** That file (in your backup, not on
GitHub) tells Claude your criteria, your rules and where everything is.
