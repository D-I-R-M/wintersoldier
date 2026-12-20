# Fog Mode

It is December, and North India's trains are running hours late. Tell Fog Mode your journey, and it tells you,
**before you leave home**, which connection you are about to miss and what to take instead.

**Live:** https://wintersoldier.amplify.app

The hard part is guessing *tomorrow's* delay from *today's* running status. Fog Mode does that with live data,
scores every guess against what actually happened, and refits itself every night.

## What you can do

* **Check a journey.** Enter two to four trains. Fog Mode works out the chance of missing each change, explains
  why (how late the train's latest run was, its recent history, its rake, the fog forecast), and suggests a later
  train or an earlier first train when that is clearly better.
* **Find trains by station.** Don't know the train number? Type the station names (suggestions as you type),
  see the direct trains for that day, and choose one. In the second train's search, trains that leave before
  the first one gets you there are greyed out.
* **Let it pick the change station.** When both trains are known, Fog Mode picks the station where the wait
  between them is shortest (but still at least your change time), and says it did.
* **See the journey at a glance.** Scheduled and expected times for every train, delay chips, a "running now"
  tag, and the miss chance at every change.
* **Get warned by e-mail.** Watch a journey and Fog Mode re-checks it every 30 minutes from three days before,
  then e-mails you the evening before, when the risk changes, and just before you leave home.
* **Share the forecast.** One tap sends a plain-text summary to WhatsApp or SMS (phones) or copies it (computers).

The page remembers your last journey in your browser, warns you when a train does not run on the date you
picked, works on phones, supports keyboards and screen readers, and follows your light or dark setting.

### A real example

A check made on 20 December 2026 with live data, for New Delhi to Itarsi with a change at Bhopal tomorrow:

```
12002 New Delhi - Rani Kamlapati Shatabdi Express: New Delhi Mon 21 Dec 06:00 → Bhopal Jn 14:12 (expected 14:29, 18 min late)
20104 Mumbai LTT SF Express: Bhopal Jn Mon 21 Dec 14:45 → Itarsi Jn 16:20 (expected 16:37, 17 min late)
Change at Bhopal Jn: 34% chance of missing it (At risk).
Why: Fog forecast (patchy, visibility ~2460 m near Chata) should add roughly 15 min compared with today.
```

Forecasts move with the data: run it again later and the numbers change.

## How the forecast works

For each train and station, Fog Mode combines four signals (details and maths in [docs/MODEL.md](docs/MODEL.md)):

| Signal | Why it predicts tomorrow |
|---|---|
| **The latest run's delay** at that station | Congestion, fog corridors and engineering blocks persist for days |
| **Delay history** recorded per train and station | Smooths out a one-off bad day |
| **The rake**: how late the train's return working is running | Most trains are formed from the rake of the opposite working, so a late rake means a late start |
| **Fog forecast** along the route, compared with today's | Tomorrow's delay is today's, adjusted for how much foggier or clearer it will be |

* A train that is **already running** is tracked live from its actual times. A train that has **not started
  yet** is forecast from its latest run that did run (the provider reports a not-started run as "0 min late",
  which says nothing). A **rescheduled** (late-start) run is taken at its word.
* Delays are modelled as a skewed distribution (trains lose hours but rarely gain much). The chance of missing a
  change comes from 4,000 simulated runs of both trains, with their delays correlated (same weather, same lines).
* Every forecast is stored. Two days later it is scored against reality, the model's coefficients are refit
  (online ridge regression) and its uncertainty recalibrated. Accuracy against the naive "tomorrow equals today"
  guess appears on the page and at `/api/health`. Until there is enough history, Fog Mode says **low
  confidence** instead of pretending.

## Real data only

Nothing is simulated at runtime. When data is missing, Fog Mode says so (or answers `503`); it never fills gaps
with made-up numbers.

| Data | Source |
|---|---|
| Live running status, timetables, trains between stations, the station list | [RailRadar](https://railradar.in/docs), a third-party Indian Railways data API (needs a key; there is no official public API) |
| Fog forecast: hourly visibility, humidity, dew point, temperature, wind | [Open-Meteo](https://open-meteo.com) (no key; free for non-commercial use) |

### Provider requests: what costs what

RailRadar's free plan allows **500 requests a month**; the Developer plan allows 30,000. Fog Mode spreads
whatever is left evenly over the days until renewal (the **budget governor**), keeps a share for people using
the page, and caches heavily:

| Action | Provider requests |
|---|---|
| Station list for name search | 1 a month (stored compressed, served from the cache) |
| A From/To/date train search | 1, then cached for 6 hours (shared with the alternatives search) |
| Looking up a train | 1, then cached for 14 days |
| Checking a two-train journey | about 6 the first time (live status, rakes, alternatives), then mostly cached |
| Watching a journey | about 45 a day at full cadence |

When the day's allowance is used up, the page keeps working from cached data and says plainly when something
needs a fresh request ("try again tomorrow, or enter the train number"). Size the watch limit to your plan with
the `MaxActiveJourneys` parameter (2 on the free plan; 15 to 20 on the Developer plan). See
[docs/DATA_SOURCES.md](docs/DATA_SOURCES.md) and [docs/OPERATIONS.md](docs/OPERATIONS.md#sizing-for-your-provider-plan).

## Architecture

```mermaid
flowchart LR
  USER((Rider)) --> AMP[Amplify Hosting<br/>static page]
  USER --> APIGW[API Gateway<br/>HTTP API]
  AMP -. calls .-> APIGW
  APIGW --> API[Lambda: api<br/>JSON API + same page]
  EB1[EventBridge<br/>every 15 min] --> ING[Lambda: ingest]
  EB2[EventBridge<br/>every 30 min] --> MON[Lambda: monitor]
  EB3[EventBridge<br/>02:00 IST] --> EVAL[Lambda: evaluate]
  RR[(RailRadar)] --> ING & API & MON
  OM[(Open-Meteo)] --> API & MON
  API <--> DDB[(DynamoDB<br/>runs, history, forecasts,<br/>calibration, journeys, caches)]
  ING <--> DDB
  MON <--> DDB
  EVAL <--> DDB
  MON --> SNS[SNS topic<br/>filter policy per journey] --> MAIL((E-mail))
  SSM[SSM Parameter Store<br/>provider key, SecureString] -.-> ING & MON & API
```

| Piece | Job |
|---|---|
| **EventBridge** | Three schedules: ingest every 15 minutes, monitor every 30 minutes, evaluation nightly at 02:00 IST |
| **Lambda `ingest`** | Polls live status for the trains of watched journeys (and their rakes) within the daily budget, stores runs and per-station delay history, back-fills a week of history for new trains |
| **Lambda `monitor`** | Re-assesses each watched journey and decides what to e-mail (see below) |
| **Lambda `evaluate`** | Scores forecasts against reality, refits the model, publishes accuracy |
| **Lambda `api`** | The JSON API, and the same web page for use without Amplify |
| **DynamoDB** | One on-demand table: TTL on everything transient, point-in-time recovery and deletion protection on |
| **SNS** | One topic; each rider's e-mail subscription has a `journeyId` filter policy, so an alert reaches only its owner. Riders confirm through AWS's e-mail first |
| **Amplify Hosting** | Serves the static page (optional; the API serves it too) |

### When it e-mails you

* **Evening before** (18:00 to 22:00 IST): a briefing for tomorrow's journey.
* **Risk alert**: when a connection's miss chance reaches 30%; again if the picture changes materially (after 3
  hours, or at once if it becomes "likely to miss").
* **All clear**: when an alerted connection drops below 15%.
* **Leave-home check**: 1.5 to 6 hours before the first train.

Never more than one e-mail per check: an alert that falls due during a briefing travels inside it.

### API

| Route | Purpose |
|---|---|
| `GET /api/health` | Feed age, provider quota, model accuracy, watched journeys |
| `GET /api/trains/{number}` | A train's halts (for the journey form) |
| `GET /api/stations` | Every active station as `[code, name]` pairs (gzip, cached for a day) |
| `GET /api/between/{from}/{to}/{date}` | Direct trains boarding at `from` on `date`, by departure |
| `POST /api/advice` | Forecast for a journey: risk per connection, reasons, alternatives |
| `POST /api/journeys` | Watch a journey (sends the AWS confirmation e-mail); returns a one-time access token |
| `GET /api/journeys/{id}` | Fresh forecast for a watched journey (`Authorization: Bearer <token>`) |
| `DELETE /api/journeys/{id}` | Stop watching (same token) |

## Security

* **No secrets in code, config or environment variables.** The provider key lives in SSM Parameter Store
  (SecureString), entered from a hidden prompt; deploys from GitHub use short-lived OIDC credentials. A secret
  scanner runs in CI and in a pre-commit hook.
* **Least privilege.** Each function has only the permissions it needs; the API can subscribe e-mail addresses
  only; the CI deploy role can touch only `fog-mode-*` resources and cannot read the key.
* **Browser protections.** A strict Content Security Policy (no inline code; the page connects only to its own
  API), a frame guard against clickjacking, and a cross-site guard so other websites cannot make their
  visitors' browsers spend your quota or create journeys.
* **Abuse limits.** Per-address rate limits (addresses are hashed before storage; IPv6 grouped by /64), per-e-mail
  limits, a cap on watched journeys, request size limits and API Gateway throttling.
* **Private by design.** Watched journeys are reached with a random 192-bit token whose hash alone is stored;
  e-mail addresses are only ever shown masked (`r***@example.com`).

Details: [docs/OPERATIONS.md, Security notes](docs/OPERATIONS.md#security-notes).

## Run it locally

Needs Node 20 or later and a RailRadar key. Nothing is deployed and nothing runs in AWS.

```powershell
npm install
copy .env.example .env.local     # put your RailRadar key in .env.local (git-ignored)
npm run dev                      # http://127.0.0.1:8787 (listens on this machine only)
```

`npm run smoke:weather` prints a live fog profile for the Delhi to Prayagraj corridor (no key needed).

## Deploy to AWS

Needs the AWS CLI v2, the AWS SAM CLI and Node 20 or later. The full runbook, with a check after every step, is
[docs/OPERATIONS.md](docs/OPERATIONS.md). In short:

1. `aws sts get-caller-identity`: confirm the account and region.
2. `.\scripts\deploy.ps1 -Region ap-south-1` builds, runs every test, and deploys with SAM (it stops if a test
   fails). Options: `-OpsEmail` for alarm e-mails, `-FrontendOrigin` for an Amplify site, `-MaxActiveJourneys`
   for your plan. Options you leave out keep the stack's current values. (`scripts/deploy.sh` does the same.)
3. `.\scripts\set-secret.ps1 -Region ap-south-1` stores the RailRadar key in SSM from a hidden prompt. It is read
   at run time and cached for 5 minutes, so you can rotate it without redeploying.
4. Open the `AppUrl` output: the status pill should show the live feed.

### The page on Amplify (optional)

Amplify serves the static page; the backend stays on Lambda. Connect this repository to an Amplify app with the
default settings (install `npm ci`, build `npm run build`, output directory `dist`), then:

1. Deploy the stack with `-FrontendOrigin https://<your-app>.amplify.app` (allows that origin to call the API).
2. Set the Amplify environment variable `API_BASE_URL` to the stack's `ApiBaseUrl` output (not a secret). Without
   it, the build falls back to the address in `deploy/api-base-url.txt`.

Newer Amplify apps ignore custom headers set in the console or in `customHttp.yml`, so the page carries its own
CSP and frame guard. No GitHub connection? `scripts/amplify-deploy.ps1` zip-deploys the same site to an Amplify
app in your AWS account (and applies `customHttp.yml`).

### Keyless CI/CD (optional)

Deploy `deploy/github-oidc.yaml` once, set the repository variables listed in
[.github/workflows/deploy.yml](.github/workflows/deploy.yml), and run the **Deploy** workflow. Its actions are
pinned to commit SHAs, and it runs in the `production` environment, where you can require a reviewer's approval.

## Built to keep running

* **Budget governor** spreads the provider quota over the month, keeps a reserve for page visitors, and polls
  trains more often as their departure approaches.
* **Graceful degradation**: if the provider is down, the quota is out or the weather service fails, Fog Mode uses
  cached data and says so.
* **Safe scheduled jobs**: DynamoDB leases prevent overlapping runs; e-mail state is saved after every send, so a
  failure never causes duplicates; a failed nightly scoring run can be retried.
* **Operations**: CloudWatch alarms (job errors, ingest stopped, provider key missing, quota low), structured JSON
  logs kept 30 days, and custom metrics (forecast error, coverage, quota remaining). Runbook:
  [docs/OPERATIONS.md](docs/OPERATIONS.md).

## Tests

```powershell
npm run validate    # typecheck + 132 tests + secret scan
npm run build       # Lambda bundles in build/lambda/<name>/, the website in dist/
```

The tests use a clearly labelled stand-in for the railway provider (`test/fixtures.ts`) so the logic can be
checked offline; production code contains no such data.

## Project layout

| Path | Contents |
|---|---|
| `src/model/` | The forecast: per-stop prediction, delay distribution, connection risk, fog, calibration |
| `src/services/` | Journey advice, signal loading, budget governor, ingest, monitor, evaluation, e-mails, station search |
| `src/providers/` | RailRadar and Open-Meteo clients |
| `src/store/` | DynamoDB access (with an in-memory version for tests and local runs) |
| `src/handlers/` | Lambda entry points |
| `src/web/` | The page: `index.html`, `app.js`, `app.css` |
| `src/api.ts` | HTTP routes, validation, rate limits, security headers |
| `template.yaml` | The AWS SAM stack |
| `scripts/` | Build, deploy, key storage, Amplify build and deploy, secret scanner |
| `docs/` | [Model](docs/MODEL.md), [data sources](docs/DATA_SOURCES.md), [operations](docs/OPERATIONS.md) |

## Limits you should know

* **Third-party data**: accuracy and uptime depend on RailRadar. Fog Mode is not affiliated with Indian
  Railways, CRIS or IRCTC. Always check official sources.
* **Small plans**: with 500 requests a month, only a couple of journeys can be watched, and heavy use of the
  page can use up a day's allowance.
* **Alternatives** come from the timetable and the same model. Seat availability and ticket rules are **not**
  checked.
* **E-mail only**: SMS in India needs DLT registration.
* **Open-Meteo** is free for non-commercial use only; commercial use needs their plan and key.

## License

Apache-2.0, see [LICENSE](LICENSE).
