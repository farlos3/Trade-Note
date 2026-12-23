# ARCHITECTURE — codebase map

Reference map so an LLM can jump straight to the right file instead of scanning
the whole tree. TradeNote is a self-hosted trading journal (fork of
github.com/Eleven-Trading/TradeNote). Keep this file updated when structure
changes.

## Stack

- **Frontend** — Vue 3 (`<script setup>`), Vue Router, Pinia (light use), ECharts,
  dayjs (utc/timezone/isoWeek), Quill editor. Built with Vite. SPA under `src/`.
- **Backend** — single file `index.mjs`: an Express + Parse Server instance. Serves
  the built SPA, the Parse API, plus custom REST endpoints (R2 uploads, account,
  AI analysis). No separate backend folder.
- **Database** — MongoDB (local container `tradenote_mongo`, or Atlas). Parse stores
  documents; trades are stored as **per-day documents** (one doc per calendar day).
- **Object storage** — Cloudflare R2 (S3 API): trade screenshots, day-summary files,
  playbooks, and DB backups (parquet).
- **MT5 sync** — `mt5-sync/mt5_sync.py`, Windows **and** macOS, pulls deals from MetaTrader 5
  and pushes them into TradeNote every minute (Windows Scheduled Task).
- **MCP server** — `mcp-server/`, exposes trade stats / behavior patterns to Claude
  (Desktop / Code) over MCP.

## Runtime (dev)

- `docker-compose-dev.yml` — dev stack. `tradenote_app` (Vite hot-reload, `node index.mjs`,
  port 8080) + `tradenote_mongo` (port 27017). Source bind-mounted; **backend edits
  to `index.mjs` need `docker compose -f docker-compose-dev.yml restart tradenote`**,
  frontend hot-reloads.
- `docker-compose.yml` / `docker-compose-local.yml` — prod / local-image variants.
- `tradenote.sh` — **the only entry script** (replaced `start.sh` + `stop.sh`):
  - `start` — restore DB from R2 (+ safety mongodump), bring the stack up, sync MT5,
    start the live feed. Flags: `--hot`, `--mode`, `--skip-{docker,sync,restore,backup}`.
  - `stop` — back up to R2, then stop the containers. Cross-machine moves (back up on
    machine A, restore on machine B). Optional once `autosave` is installed.
  - `save` — one guarded R2 backup now (`scripts/r2-backup.sh`).
  - `status` — containers, live feed pid, scheduler state, last successful backup.
  - `autosave install [minutes] | status | logs | uninstall` — registers the periodic
    backup + MT5 sync jobs (Windows: `scripts/install-agents.ps1`; macOS:
    `scripts/install-backup-agent.sh`), so no shutdown command is needed to save.

## Two MT5 accounts

One terminal, switched between logins. `config.ini` leaves `login`/`server` blank, so
each sync run follows whatever account is open, and `state.json` holds a separate
watermark per login. In the app an account is a `<login>@<server>` label: the account
filter scopes the journal and the money (see `src/utils/mt5Accounts.js`), and a newly
synced account is auto-ticked once (`knownAccounts` in localStorage distinguishes
"new" from "deliberately unticked"). Simultaneous accounts would need a second
terminal, a config and an agent per account — not set up.

## Timezone gotcha (important)

- Trades bucket by **trade timezone** (`timeZoneTrade`, e.g. Asia/Bangkok UTC+7), not
  UTC. Broker time is UTC+3; host UTC+7.
- A trade day-doc's `dateUnix` = **start-of-day in the trade tz**, stored as unix
  seconds. Formatting it with `toISOString()` (UTC) shifts the label back one day —
  always format with the trade tz. See `computeDailyBreakdown` / `dayInTz` in
  `mcp-server/analysis.mjs`.
- Order day is derived from **open time** (positions held past midnight stay on their
  open day).

---

## Root / config

| File | Purpose |
|------|---------|
| `index.mjs` | **Backend.** Express + Parse Server. Custom endpoints: R2 upload/delete, `POST /api/account` (MT5 balance + dated `cashFlows`), `GET /api/analysis/behavior` (rule-based stats + daily P&L breakdown + notes), `GET /api/analysis/fingerprint`, `POST /api/analysis/ai-summary` (LLM via `AI_PROVIDER`: anthropic, gemini, groq or claude-cli bridge; off with no key), `GET/POST /api/daychat` (History day journal chat, `dayChats` class; a vision model whatever `AI_PROVIDER` is: Gemini first, Groq fallback, per the keys set (`DAYCHAT_MODELS` overrides); prompt in `mcp-server/skills/day-coach.mjs`), `POST /api/sheets-webhook` (one manual trade per Google Sheet row — see `mt5-sync/google-apps-script/`). |
| `index.html` | SPA entry HTML (Vite). |
| `package.json` / `package-lock.json` | Frontend + backend deps and scripts. |
| `vite.config.js` | Vite build/dev config. `optimizeDeps.include` + `server.warmup` to cut first-visit lazy-compile lag. |
| `requiredClasses.json` | Parse schema — the classes/columns TradeNote provisions on boot. |
| `render.yaml`, `captain-definition`, `docs/DEPLOY.md` | Hosting/deploy configs (Render, CapRover). |
| `.github/workflows/deploy.yml` | CI/CD: every push/PR runs `src/utils/*.test.mjs`, `mt5-sync/test_sync_guards.py` and `vite build`; on `main` it then deploys that commit with the Render CLI (`render deploys create --commit --wait`, secrets `RENDER_API_KEY`, `RENDER_SERVICE_ID`) and smoke-tests the URL. Render auto-deploy is off (`autoDeployTrigger` in render.yaml). |
| `docs/DEPLOY-RENDER.md` | Render deploy checklist for this fork (Atlas, MT5 pushing from the PC, two R2 buckets, verify/rollback/troubleshooting). |
| `.env.example` | Env template (Mongo, Parse app id/master key, R2, MT5 login, `ANTHROPIC_API_KEY`, `ANALYSIS_MODEL`, `OVERTRADE_LOT_CAP`). Real `.env` is gitignored. |
| `.mcp.json` | Claude Code MCP registration for the local `mcp-server`. |
| `scripts/backup-mongodb.sh` | Ad-hoc mongodump helper. |

## `src/` — Vue app

### Entry / shell
| File | Purpose |
|------|---------|
| `src/main.js` | App bootstrap: Vue, router, Pinia, global styles, Parse init. |
| `src/App.vue` | Root component / router outlet. |
| `src/router/index.js` | Routes (lazy `() => import()`). `/daily` titled **History**. |
| `src/layouts/Dashboard.vue` | Authenticated app shell (nav + side menu + content). |
| `src/layouts/LoginRegister.vue` | Unauthenticated shell. |

### Views (pages — one per route)
| File | Purpose |
|------|---------|
| `src/views/Dashboard.vue` | Home dashboard: stat tiles (2-tier: Total Trades / Profit / Win Rate hero), Equity chart (withdrawal-aware), Cumulated P&L, per-side stats. |
| `src/views/Daily.vue` | **History** page. Per-day cards; Daily/Weekly/Monthly filter with group subtotals. Each card has an **AI Trade Talk** pill (right of Add day summary, with the day's message count) linking to `/journal-chat?day=`. |
| `src/views/Calendar.vue` | Monthly P&L calendar grid. |
| `src/views/PlanVsActual.vue` | **Daily Results → Growth Forecast** (with optional Plan benchmark). Uses actual daily trading results (empirical win-day rate, mean/median/recent daily % & $/day pace, real trading-day cadence) to project future equity growth and bootstrap P10–P90 outcome bands from today's live balance (`useScopedMt5Balance`), plus fixed-cost drag, goal ETA/odds, net-contribution breakeven, projected lot scaling, and collapsible Plan Benchmark & Fixed Costs settings. |
| `src/views/Stats.vue` | Win-rate / net P&L by **Technique tag** — reads trades + tag assignments directly rather than Dashboard's selection-filtered `groups.tags`, so it shows every technique, not just the ones ticked in the tag filter. |
| `src/views/Plan.vue` | Create/edit growth plans (start balance, % or $ per day, deposits, withdrawals). **Lot sizing** block: day-1 target ÷ (pips × $/pip/lot) → lot, floored to 0.01 (`lotForDollars`/`floorLot` in planMath.js); with no pip distance it lists options (`suggestedPipDistances`). Needs no horizon. Goal seek also answers without a horizon: `timeToGoal` runs the projection at the plan's own target and reports the first trading day it closes at/above the goal. Plan field **Min SL pips** (optional): lot = risk ÷ (min SL × $/pip) floored to 0.01, then the SL widens so that lot loses exactly the risk; TP = SL × RR (`lotForSl` in planMath.js; `shortSl` when even 0.01 lot cannot afford the minimum). Used by the trade table and Live → Place Order. Plan field **RR (1:x)** (blank = 1:1): SL pips = TP pips ÷ RR and Risk = target profit ÷ RR in the trade table and Live → Place Order. Tabs: Per-Trade Plan, Monte Carlo Simulation (`MonteCarloSim.vue`) and Risk & Lot Size (`RiskLotCalculator.vue`). |
| `src/views/Trade.vue` | **Trade** page (mobile-first): orders to the logged-in MT5 account via the live agent: market / limit / stop entries (setup + reason ≥10 chars + SL required before Review → confirm), plus SL/TP edits of open positions and edit/cancel of pending orders. All go to `POST /api/orders` (`action` open/modify/cancel); polls `GET /api/orders/:id` until done. |
| `src/views/Analysis.vue` | AI Analysis. Server feeds the model trade stats, behaviour flags, notes, weekly reviews, diary entries and entry reviews. Rule-based behavior summary (English) + fingerprint cache; "Analyze behavior" button calls LLM; export prompt+data JSON for Claude. **EN / ไทย** toggle (`aiAnalysisLang`) picks the language the AI writes in; each language is cached separately (English keeps the original cache key). The server returns the section headings to style, so the page keeps no copy of them. |
| `src/views/AddTrades.vue` / `Imports.vue` | Import trades (broker CSV / manual). |
| `src/views/AddDiary.vue` / `Diary.vue` | Diary entries (rich text + day files preview). Three tabs: Day / Week / Entry reviews. "Open a day" adds a card for any date (incl. non-trading days) so files can be attached there; day cards carry the upload control. Weekly plans live on WeeklyPlan.vue, not here. |
| `src/views/Mindset.vue` | **Mindset** page (Journal section). Principles the trader writes for themselves, pinned-first then newest, filterable by theme. Own `mindsets` class — not date-anchored like `notes`. CRUD in `src/utils/mindset.js`. |
| `src/views/WeeklyPlan.vue` | **Weekly Plan** page (Journal section). Next week + this week pinned as the two actionable cards, older weeks as history; Monday/Friday reminder banner. Same `notes` week records as the gate popup and Diary's Plan tab. |
| `src/views/AddScreenshot.vue` / `Screenshots.vue` | Trade screenshots (stored in R2). |
| `src/views/Setups.vue` | **Setup** page (Journal section, `/setups`). The trader's collection of trade setups, one card each: numbered rules (with lettered sub-points) left, pattern diagram right. Inline add/edit/delete; an empty page offers **load your 7 starter setups** (`utils/starterSetups.js`). Data in the `setups` class (`utils/setups.js`). |
| `src/views/AddPlaybook.vue` / `Playbook.vue` | Trading playbooks (dated long-form entries, `playbooks` class). Hidden from the menu on request; `/playbook` still works if opened directly. Not the Setup page. |
| `src/views/AddExcursions.vue` | MAE/MFE excursion entry. |
| `src/views/Settings.vue` | User settings (timezone, currency, broker, API keys, etc.) and **MT5 accounts allowed to sync** (`_User.allowedSyncAccounts`, the list the server enforces on every MT5 push). **Place Order** switch: `_User.orderRequireSetupReason` (unset = on) -- whether Live → Place Order needs a setup + reason + SL (off: ticket starts at 0.01 lot, no SL/TP, warnings only); enforced in `POST /api/orders`. |
| `src/views/Login.vue` / `Register.vue` | Auth pages. |
| `src/views/Checkout.vue` / `CheckoutSuccess.vue` | Upstream billing pages (unused in self-host). |

### Components
| File | Purpose |
|------|---------|
| `src/components/Nav.vue` | Top nav bar. Version check is non-blocking (cached in sessionStorage). |
| `src/components/SideMenu.vue` | Left menu (Daily labeled History). |
| `src/components/Filters.vue` | Date-range / account filter bar shared across pages. |
| `src/components/Calendar.vue` | Calendar grid cell renderer. |
| `src/components/AddOrderModal.vue` | Manual order entry modal. |
| `src/components/Screenshot.vue` | Single screenshot card. |
| `src/components/PlanSelector.vue` | Active-plan dropdown. |
| `src/components/PlanDepositsEditor.vue` / `PlanWithdrawalsEditor.vue` | Edit a plan's deposits / withdrawals. |
| `src/components/PlanLotSizing.vue` | Lot for one day's target $ over the plan's `targetPips` (or an options table when blank), floored to 0.01. Shared by Trading Plan (starting balance) and Plan vs Actual (real balance). |
| `src/views/JournalChat.vue` | **AI Trade Talk** page (`/journal-chat`, Journal menu; formerly called Journal chat): full-height chat like an AI chat app. Left: chat history, one conversation per trading day (`GET /api/daychat/list`), plus a date picker (new chat for any day) and today, each chat deletable (`DELETE /api/daychat`, also per message with `?at=`, charts removed from R2); right: the selected day's `DayChat`. `?day=<dateUnix>` opens a day (History cards link here). |
| `src/components/DayChat.vue` | One day's journal chat, filling its parent's height: post chart screenshots (attach, paste or drop; shrunk to 1600px JPEG, max 4 per message) and reasoning; a coach (Groq/Gemini vision model) replies grounded in that day's trades and asks one question back; **Summarize day** appends an end-of-day summary. Lazy-loads on open. Backend `/api/daychat`; images in R2 under `daychat/`. Footer toggle **Read my plan + Monte Carlo** (localStorage `tradenote_daychat_plan`) sends `buildPlanContext` (`src/utils/planContext.js`: plan targets, risk = target ÷ RR, tracker progress, a 300-path Monte Carlo from the plan's saved simulator profile) as `plan` to `POST /api/daychat`; the coach prompt then checks the day against it (summary adds "Against the plan"). |
| `src/components/MonteCarloSim.vue` | **Monte Carlo Simulation**, its own tab on Trading Plan: start balance (Plan = the plan's starting balance; Current = active MT5 account balance, else the plan's; or Custom), risk %/trade, win rate, RR, trades/day, daily loss limit %, goal (plan goal, else 2× start). Fetches its own defaults from `/api/analysis/behavior` over the last 90 days on the active account (win rate, avgWin/avgLoss, trades ÷ traded days); risk %, limit and start choice persisted in localStorage (`tradenote_risk_sim_v1`). First visit (nothing saved) takes the plan's RR and risk = plan target % ÷ RR. Shows expectancy (R and % of balance), break-even win rate, Kelly / half-Kelly risk with a warning when a +EV edge is over-risked into shrinking, losses/day that fit under the limit, compounded growth/trade, trades to goal, a losses-in-a-row table (`LossStreakTable.vue`, also on the Per-Trade Plan tab sharing the same risk %), an RR 1:1/1.5/2/yours table, and a 1,000-path Monte Carlo (60 trading days, every path drawn, best/median/worst highlighted; hover a path for its return, drawdown, W/L and limit days, click to pin; the trader's actual end-of-day balance since the plan started (`actual` prop, white line, when Start = Plan)) via `utils/riskSim.js`. **Closest to actual** (plan start only): `closestPath` in riskSim.js picks the path with the least squared log-gap to the real daily balance, drawn orange, plus how many paths the real balance is ahead of. |
| `src/components/LoginRegister.vue` | Shared auth form. |
| `src/components/FpDate.vue` | Flatpickr date field wrapper. |
| `src/components/NoData.vue`, `SpinnerLoadingPage.vue`, `ReturnToTopButton.vue` | UI primitives. |
| `src/components/icons/*.vue` | Static SVG icons (upstream boilerplate). |

### Stores / utils
| File | Purpose |
|------|---------|
| `src/stores/globals.js` | Global reactive refs (currentUser, filters, selected ranges, mt5Accounts, etc.). Central shared state. |
| `src/stores/counter.js` | Upstream Pinia example (largely unused). |
| `src/utils/utils.js` | Core helpers: tab init, Parse init, current-user check, misc. |
| `src/utils/trades.js` | Fetch/filter trades (`useGetFilteredTrades`, `useGetTrades`, per-day filtering). The range query is built once in `tradesRangeQuery()` and read through `useCachedFind`; `useWarmTradesCache()` pre-fills that cache at idle (called from Nav). |
| `src/utils/queryCache.js` | IndexedDB cache for the trades day-doc query every tab shares, so a full-reload navigation skips the big fetch. Validity = fingerprint of the class (count + newest `updatedAt`, two tiny queries), so any writer invalidates it with no hand-placed invalidation. Best-effort: any failure falls back to the plain query. |
| `src/utils/marketHours.js` | `openSeconds(entry, exit)`: holding time minus scheduled market closures (daily break, weekend, New York clock) -- the Dashboard's Avg. Trade Length. |
| `src/utils/addTrades.js` | Build/insert trades from imports; dedupe against existing. `useSaveSheetTrade`/`useEnsureAccountRegistered` are the server-side (ParseNode+masterKey) path the Sheets webhook uses — same `useBuildManualTrades` pipeline `addOrder.js` uses client-side, merge-not-replace into the day doc, de-duplicated by `sheetRowId` so re-editing a Sheet row updates in place. |
| `src/utils/addOrder.js` | Forex pip/contract-size/PnL math for manual orders. |
| `src/utils/brokers.js` | Per-broker CSV parsers (TradeZero, MetaTrader5, Td Ameritrade, …). |
| `src/utils/calendar.js` | Build calendar P&L data. |
| `src/utils/charts.js` | ECharts helpers (line/double-line/pie renderers). |
| `src/utils/daily.js` | Daily satisfaction + daily-page data helpers. `useEnsureTechniqueTag`/`useAssignTag` are the server-side (ParseNode+masterKey) tag writers the Sheets webhook uses, independent of the client-reactive `useUpdateAvailableTags`/`useUpdateTags`. |
| `src/utils/entryChecklist.js` | `loadEntryChecklists()` — reads saved post-entry reviews back for Diary's Entry reviews tab and History's day cards. The popup that used to collect them (queue, watcher, modal) was removed on request; nothing writes this class any more, the existing rows stay. |
| `src/utils/weeklyGates.js` | Weekly discipline gates (Friday plan / Monday review / missing reflection) + the shared read-write helpers for week plan records. `loadWeekNotes()` is the unfiltered loader; `daily.js`'s `useGetWeekNotes()` drops weeks with no summary and no plan text. |
| `src/utils/dayFiles.js` | Upload/list/delete day-summary files (R2). Supports multiple files per day. |
| `src/utils/diary.js` | Diary CRUD (upload is fire-and-forget; errors only logged). |
| `src/utils/screenshots.js` | Screenshot fetch/paginate/scroll. |
| `src/utils/playbooks.js` | Playbook CRUD. |
| `src/utils/setups.js` | Setup CRUD on the `setups` class (`name`, `side`, structured `rules` `[{text, sub[]}]`, diagram `imageUrl`/`imageKey` in R2, `order`). `rulesToText`/`textToRules` convert to the editor's one-rule-per-line form (indent or `- ` = sub-point). **Name clash:** upstream TradeNote also had a legacy `setups` class (pattern/mistake pointers, migrated to tags once by `copySetups` in `LoginRegister.vue`); those one-off migrations (`copySetups` / `copyNotes` in `LoginRegister.vue`) are legacy-flag-gated and only read `pattern`/`mistake`/`note`, which these rows don't have, so they write nothing from them. |
| `src/utils/starterSetups.js` | The seven setups transcribed from the trader's slides (Trump Trump ×3, Follow Trend, MSS + LQ Buy/Sell, MSS + PD-Array Buy) + their cropped diagrams in `src/assets/setups/`. Saved through `useSaveSetup` on demand from the empty Setup page, never on boot. |
| `src/utils/filters.js` | Filter state helpers. |
| `src/utils/planMath.js` | Plan projection math: `numOrNull`, `buildProjection`, compounding, `fmt`, `pnlClass`. |
| `src/utils/orderRules.js` | Server-side order validation. `orderError` (new entry: allowed account, symbol, side, type, lot cap `OVERTRADE_LOT_CAP`, pending price side, SL required, SL/TP side, setup exists, reason -- both optional when `requireSetupReason` is false, but a given setup must still exist) and `changeError` (modify/cancel of a ticket in the live snapshot; SL stays required). Test: `node src/utils/orderRules.test.mjs`. |
| `src/utils/riskLock.js` | Drawdown lock: equity 30% under its peak blocks new entries for 1 h (one lock per drawdown; re-arms once back under 30%). Pure; test `node src/utils/riskLock.test.mjs`. Server side: `trackRisk` in index.mjs (state in `riskLocks` class; deposits/withdrawals from `/api/account` shift the peak so only trading P&L counts; enforced in `POST /api/orders` `open`, shown on the Trade page). |
| `src/utils/growthForecast.js` | Pure zero-dep daily-results analysis & forward growth forecast engine: `reconstructActualSeries`, `analyzeDailyResults`, `buildGrowthForecast` (forecast line = P50 of the simulation, never outside its own band; fixed-$ balance floored at 0; test `node src/utils/growthForecast.test.mjs`; seeded 1,000-path Stationary Block Bootstrap P10/P50/P90 bands, exponential time-weighting in `recent` mode, pathwise P50/P90 max drawdown, cadence-aware). Tested via `scripts/growth-forecast.test.mjs`. |
| `src/utils/riskSim.js` | Pure zero-dep per-trade compounding math: `expectancyR`, `breakEvenWinRate`, `kellyPct`, `growthPerTrade`, `tradesToGoal`, `lossStreakDD`, `lossesBeforeLimit`, `monteCarlo` (end-of-day balances; skips a trade whose loss would take the day past the daily limit; stops at the goal). Test: `node src/utils/riskSim.test.mjs`. |
| `src/utils/planStore.js` | Plan persistence + `activePlan` / `plans` reactive store. Saved on `_User.tradingPlans` (record wins on login, so plans follow the user to any browser; nothing written back until it has been read); localStorage is the first paint / offline copy, and the previous local copy is kept as `tradenote_plans_v1_before_db`. |
| `src/utils/mt5Accounts.js` | Which MT5 accounts a page's money is about. Joins `currentUser.mt5Accounts` (balance/cashFlows, keyed by login) to the trade-filter labels (`<login>@<server>`) and scopes balance + cash flows to `selectedAccounts`. `useActiveMt5Account()` is the single account for things that cannot be a sum (the risk calculator). |
| `src/utils/r2.js` | Client helpers hitting backend R2 upload/delete; remote-image detection. |

### Assets
| File | Purpose |
|------|---------|
| `src/assets/base.css`, `main.css`, `style-dark.css` | Global + dark-theme styles. |

## `mcp-server/` — MCP + analysis engine

| File | Purpose |
|------|---------|
| `mcp-server/server.mjs` | MCP server entry. Tools: `get_trade_stats`, `find_behavior_patterns`, `list_trades`, `get_journal_notes`. |
| `mcp-server/analysis.mjs` | Pure analysis functions (shared with `index.mjs`): `flattenTrades`, `computeStats`, `findBehaviorPatterns` (revenge trading, overtrading by count/lots/oversized), `computeDailyBreakdown`, tz helpers (`localParts`, `dayInTz`). |
| `mcp-server/db.mjs` | Mongo connection for host-side tools. `resolveMongoUri()` (container vs host), `getDb()` (reconnect-safe), `fetchDayDocs`, `fetchTradesFingerprint`. |
| `mcp-server/inspect-schema.mjs` | One-off: dump collection shapes. |
| `scripts/claude-bridge.mjs` (+ `.test.mjs`) | Host-side HTTP bridge (127.0.0.1:8788) that lets the Dockerised backend use the user's Claude **subscription**: it spawns the official `claude -p` with no tools/MCP/skills/session/user settings and an explicit model (default `sonnet`). Shared-secret auth, one call at a time, bounded queue. Used when `AI_PROVIDER=claude-cli`; started/stopped by `tradenote.sh`; reached from the container via `host.docker.internal` (`extra_hosts: host-gateway` in the dev compose). |
| `mcp-server/skills/behavior-coach.mjs` | The AI-summary "skill": `buildSystemPrompt({lang})` (the analysis instructions, `en`/`th`), `headingsFor`, `normalizeLang`, and `deriveMetrics` (break-even win rate, payoff ratio, edge margin, net without flagged days, thin sample buckets) which `index.mjs` adds to the payload as `derived`. Pure functions, no I/O. |
| `mcp-server/test.mjs` | Unit checks for analysis functions. |
| `mcp-server/.env.example`, `package.json`, `README.md` | MCP config/deps/docs. |

## `mt5-sync/` — MetaTrader 5 sync

| File | Purpose |
|------|---------|
| `mt5-sync/mt5_sync.py` | Reads MT5 deals, maps to trades, buckets by trade tz, computes account financials (deposits/withdrawals as dated `cashFlows`), pushes to `POST /api/account` + trade import. Email notify is commented out. Two interchangeable backends (`pick_backend`), see below. **`state.json` is keyed per login** (`accounts.<login>.last_deal_unix` / `last_account_sig`) so one terminal switched between accounts does not hide the other's trades behind a shared watermark. |
| `mt5-sync/mt5_live.py` | Live agent: POSTs `/api/live` every second; the response carries queued orders, which it runs via `execute_order` (in mt5_sync.py: DEAL / PENDING / SLTP / MODIFY / REMOVE) and reports to `POST /api/orders/:id/result`. `--dry-run-orders` = `order_check` only. |
| `mt5-sync/mql5/TradeNoteExport.mq5` | Read-only Expert Advisor. Runs inside the terminal and writes deals + account + open positions + balance ops to `<data folder>/MQL5/Files/tradenote_deals.json` every 15s and on each `OnTrade`. Temp-file-then-rename, so a reader never sees a partial write. |
| `mt5-sync/reconcile.py` | **Read-only sync check**: rebuilds every closed position from MT5's own deals and compares it with TradeNote's stored trades -- missing, duplicated, time-shifted, wrong/stuck-open P&L -- plus realised P&L on both sides. Exit 1 when out of sync. `python3 mt5-sync/reconcile.py [--days 7]`. |
| `mt5-sync/mt5-agent.sh` | The part that must run on the MT5 machine when the app is hosted elsewhere: `start` (checks target + api key + that the logged-in account is allowed, syncs once, starts the live feed), `stop`, `status`, `check`. |
| `mt5-sync/rebucket_days.py` | One-off re-filing of stored MT5 trades under their **trade-timezone day**. `--source mt5` re-imports the terminal's current account from MT5 (needs EA LookbackDays back to the first stored trade) and turns on `MT5_DAY_BUCKETS=trade-tz` in the same step; `--source executions` rebuilds from stored executions and refuses when they do not reproduce the stored trades. Dry run by default; `--apply` backs up the `trades` collection, verifies per position, and restores on failure. |
| `mt5-sync/test_sync_guards.py` | Regression tests (fake bridge file) for the broker-offset guard (`trusted_offset`, last trusted value per server in the gitignored `mt5-sync/.broker-offset.json`) and for completing positions the sliding window cuts in half. |
| `mt5-sync/mql5/TradeNoteBreakEven.mq5` | Read-only **indicator**. Draws the price at which every open position on the chart's symbol nets to 0.00 — swap and entry commission included, longs closed at bid and shorts at ask. Closed form (the basket's P&L is linear in price), so no iteration; a perfectly hedged basket has no such price and says so. Nothing to do with the sync — it never writes a file. Also draws the account's **dead point** (the price where the broker's stop-out fires: equity is a straight line in price whose slope is the net lots) with margin level and the room left. Margin is held at today's value and other symbols at their current prices. **What-if**: `PlanSide`/`PlanLots` add a recovery order you are only considering (nothing is sent) and draw the break-even and dead point it would give, priced at the ask/bid it would really get and with the terminal's own `OrderCalcMargin`. Also **today's stats** (Trades / Profit / Lot, day in the trade tz), one panel. Installed + compiled automatically by `mt5_live.py` (`NativeBackend.install_ea`). |
| `mt5-sync/mql5/TradeNoteSetBreakEven.mq5` | **Script** (optional; runs beside a trading EA such as ZoneLock, hotkey-able): reads the indicator's `TN_BE_line` price, asks, then sets each position's TP or SL on the chart's symbol so the basket closes there (longs on the line, shorts at line + spread). Needs Algo Trading. Installed by `install_ea` into `MQL5/Scripts/TradeNote`. |
| `mt5-sync/mql5/check_dead_point.py` | Independent check of the indicator's two closed-form prices (break-even, dead point): simulates the account (longs close at bid, shorts at ask, swap) and finds each price by bisection. MQL5 cannot be compiled from here, so this verifies the maths only; it mirrors the formulas by hand. |
| `mt5-sync/google-apps-script/sheets-webhook.gs` | Pasted into a Google Sheet (Extensions → Apps Script), not run by this repo. An installed `onEdit`-style trigger that POSTs one edited journal row to `POST /api/sheets-webhook` using the same TradeNote API key MT5 sync already uses. Sheet → TradeNote only; no Google credential exists on the TradeNote side. Skips a row until its result $ is filled in (v1 does not sync open/still-planned rows). |
| `mt5-sync/install-ea.sh` | Copies the EA into `MQL5/Experts` and the indicator into `MQL5/Indicators`, in every MT5 data folder found — normal, portable, and macOS Wine-bottle layouts. Compiling (F7) stays manual: MetaEditor's headless `/compile` does not work under MT5-for-Mac's Wine build. |
| `mt5-sync/config.example.ini` | Template (backend, login, server, TradeNote URL). Real `config.ini` + `state.json` gitignored. |
| `mt5-sync/templates/` | Chart templates (`.tpl`) exported from MT5, so the same chart setup restores on any machine. |

**Backends.** `NativeBackend` uses the `MetaTrader5` package — a Windows-only
wheel bound to `terminal64.dll`, so it cannot exist on macOS. `BridgeBackend`
reads the EA's JSON instead and works everywhere; it is what makes the sync run
on the Mac. Both expose the same methods (`account_info`, `history_deals_get`,
`positions_get`, …), so everything downstream is backend-agnostic. `import
MetaTrader5` is optional and the `DEAL_TYPE_*` enum values are defined locally,
otherwise importing the module would fail outright off Windows. The bridge treats
a file older than `BRIDGE_STALE_SECONDS` (90s) as "terminal not running", so a
closed terminal is never pushed as a zero-balance account.

## `backup/` + `scripts/`

| File | Purpose |
|------|---------|
| `backup/backup_to_r2.py` | Dump Mongo → parquet → R2 (connects `localhost:27017`). |
| `backup/restore_from_r2.py` | Pull latest parquet from R2 → restore into Mongo. |
| `scripts/r2-backup.sh` | Wrapper invoked by scheduled task / `tradenote.sh stop`. |
| `scripts/seed-mock-data.mjs`, `clear-mock-data.mjs`, `check-data.mjs` | Dev data seed / wipe / inspect. |
| `scripts/migrate-screenshots-to-r2.mjs` | One-off: move legacy screenshots into R2. |
| `scripts/run-backup.sh`, `mt5-sync/run-sync.sh` | Wrappers the schedulers call: resolve PATH + a Python that has the deps, cap the log, skip quietly when Docker/MT5 is down. |
| `scripts/install-backup-agent.sh`, `mt5-sync/install-sync-agent.sh` | **macOS** schedulers (launchd LaunchAgents). |
| `scripts/install-agents.ps1` | **Windows** scheduler (Task Scheduler) for both jobs — runs the same two wrappers through Git Bash. `-Status` / `-Logs` / `-Uninstall`. |
| `scripts/install-mcp.sh` | Install/register the MCP server. |
| `scripts/update-atlas-ip.{sh,ps1}` | Whitelist current IP in MongoDB Atlas. |

## `brokers/`

CSV import templates + conversion notes for supported brokers.

## `codemirror-graphql/`

Vendored third-party GraphQL editor addon. **Not application code — ignore.**
