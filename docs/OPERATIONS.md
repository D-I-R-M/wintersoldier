# Operations runbook

Do the steps in order. Each ends with a check; stop if the check fails.

## 0. Prerequisites

* An AWS account and credentials configured locally (`aws sts get-caller-identity` prints the right account).
* AWS SAM CLI, Node 20+ (22 recommended), PowerShell or bash.
* A RailRadar API key (Developer plan or higher for real use). **Never paste it into chat, code, issues or CI settings.**
* An e-mail address for operational alarms (optional but recommended).

## 1. Verify locally (no AWS spend)

```powershell
npm ci
npm run validate        # typecheck, tests, secret scan
npm run smoke:weather   # live Open-Meteo check; prints a fog profile
```

## 2. Deploy the stack (creates everything but holds no secret)

```powershell
.\scripts\deploy.ps1 -Region ap-south-1 -OpsEmail you@example.com
```

Check: the stack `fog-mode-prod` is `CREATE_COMPLETE`; confirm the SNS e-mail sent to `OpsEmail`;
the `AppUrl` output loads and the status pill says *data provider not configured* (expected until step 3).

## 3. Store the provider key

```powershell
.\scripts\set-secret.ps1 -Stage prod -Region ap-south-1
```

The prompt is hidden; the value goes to SSM as a `SecureString` through a temp file that is deleted at once.
Check: `aws ssm get-parameter --name /fogmode/prod/railradar-api-key --query Parameter.Type` prints `"SecureString"`
(do **not** add `--with-decryption`). Within 15 minutes the first ingest runs; the page's pill turns green.

## 4. Smoke test the live system

1. Open `AppUrl`, enter two real consecutive trains and a station, click **Check my connections**.
2. Watch the journey with your own e-mail; click the AWS confirmation link.
3. Within 30 minutes `monitor` assesses it; CloudWatch Logs for `MonitorFunction` shows `monitor done`.
4. After two full days, `GET /api/health` shows `model.evaluation` populated.

## 5. Keyless CI/CD (optional)

1. `aws cloudformation deploy --template-file deploy/github-oidc.yaml --stack-name fog-mode-github-oidc --capabilities CAPABILITY_NAMED_IAM`
   (add `--parameter-overrides CreateOidcProvider=false` if the account already has the GitHub provider).
2. In the GitHub repo, create environment `production` with required reviewers, and **variables** (not secrets)
   `AWS_DEPLOY_ROLE_ARN`, `AWS_REGION`, `FRONTEND_ORIGIN` (the Amplify origin(s); leaving it empty switches CORS
   off), and optionally `OPS_EMAIL`, `MAX_ACTIVE_JOURNEYS`, `PROVIDER_QUOTA_ALARM_THRESHOLD`.
3. Run the **Deploy** workflow. It uses 1-hour OIDC credentials limited to this repo's `production` environment,
   and the role can only manage resources named `fog-mode-*`.

## 6. Amplify front door (optional)

Amplify Hosting serves only the static page; the API stays on API Gateway.

1. Redeploy the stack with `FrontendOrigin=https://<app>.amplify.app` (e.g. `sam deploy ... --parameter-overrides FrontendOrigin=...`).
2. Amplify console, App settings, Environment variables: `API_BASE_URL` = the stack output `ApiBaseUrl`. Redeploy the app.
3. Security headers. Newer Amplify apps (Gen 3) ignore headers set in the console and in `customHttp.yml`; they
   apply only header rules defined by a framework, and this page uses none. The page therefore protects itself:
   its CSP is a `<meta>` tag with `connect-src` pinned to the API origin, `<meta name="referrer">` sets
   `no-referrer`, and a script guard refuses to run inside another site's frame. Amplify itself sends HSTS and
   `X-Content-Type-Options: nosniff`. Not available on such apps: `Cross-Origin-Opener-Policy` and
   `Permissions-Policy` (low impact here: the page opens no windows and uses no device features). Where every
   header matters, use the API's own URL (`AppUrl`, served by Lambda with the full set) or an Amplify app created
   by `scripts/amplify-deploy.ps1`, which applies `customHttp.yml` at creation. Keep `customHttp.yml` and
   `deploy/api-base-url.txt` in step if the API address changes (a test fails if they differ).
4. Check: the page's status pill shows the live feed age, and the browser console has no CORS or CSP errors.

## Sizing for your provider plan

Check the plan limit the provider reports: `GET /api/health` -> `quota.limitMonth`. The defaults assume a
30,000 request plan. A fresh two-train analysis costs about 6 requests (timetables, live status, return-working
status; cached afterwards), and a watched journey about 45 per day at full cadence. For small plans, deploy with
matching parameters, for example a 500 request plan:

```
--parameter-overrides Stage=prod MaxActiveJourneys=2 ProviderQuotaAlarmThreshold=100
```

The governor spends the remaining quota evenly over the days left and degrades to cached data (with a note on
the response) when the day's allowance is gone.

### Amplify troubleshooting: the site returns 404 "Not Found" after a successful build

A successful build with a 404 means Amplify published a folder that has no `index.html`. Check, in order:

1. App settings, **Build settings**: either this repo's `amplify.yml` (`node scripts/amplify-build.mjs`,
   `baseDirectory: dist`) or the console form with install `npm ci`, build `npm run build`, output directory
   `dist`; both publish the same four files. Settings saved in the console override `amplify.yml`, so an
   output directory other than `dist` (for example `build` or `.next`) is the usual cause of a 404.
2. The build log: the Build phase must print `site assembled in dist/`, and the Deploy phase must list
   `index.html`, `app.js`, `app.css`, `config.js`.
3. App settings, General: the platform must be a plain static **Web** app, not a server-rendered one.
4. Rewrites and redirects: remove any rule that rewrites every path.
5. Branch: the domain must belong to the branch that built (`main`).
6. API address: set the Amplify environment variable `API_BASE_URL` (upper case preferred; lower case is accepted). If the
   build gets no variable it falls back to `deploy/api-base-url.txt`, which holds the public API origin; update that
   file if you ever recreate the stack. Then Redeploy this version.

## Routine operations

| Task | How |
|---|---|
| Rotate the provider key | Run `set-secret` again. Lambdas pick it up within 5 minutes. Revoke the old key at the provider. |
| Raise or lower capacity | `sam deploy ... --parameter-overrides MaxActiveJourneys=N QuotaResetDay=D` |
| Keep the model learning with no users | Set the `WatchTrains` parameter to a few corridor trains (costs quota) |
| See model accuracy | `GET /api/health` -> `model.evaluation` (MAE vs the naive baseline, P80 coverage) |
| Read logs | CloudWatch Logs groups of the four functions; JSON lines, 30-day retention |
| Back up | DynamoDB point-in-time recovery is on (35 days). The table has deletion protection and `Retain` |
| Remove everything | Disable deletion protection on the table, delete the stack, delete the table and the SSM parameters |

## Alarms and what to do

| Alarm | Meaning | Action |
|---|---|---|
| `IngestErrors` | Ingest Lambda is failing | Check logs; usually provider outage (self-heals) or a bad key (rotate) |
| `IngestNotRunning` | Schedule stopped | Check EventBridge rule is enabled |
| `ProviderNotConfigured` | SSM key missing | Step 3 |
| `ProviderQuotaLow` | Fewer than threshold requests left | Upgrade the plan or lower `MaxActiveJourneys` |
| `MonitorErrors` | Alerts may not be sent | Check logs and SNS topic status |
| `ApiServerErrors` | 5xx from the API | Check logs |

## Failure behaviour

| Failure | Behaviour |
|---|---|
| Provider down or key invalid | Cached data used and labelled stale; no new journey assessments without data (503) |
| Provider quota exhausted | Ingest stops for the period; budget governor prevents hitting zero early; on-demand falls back to cache |
| Open-Meteo down | Fog feature omitted, confidence reduced, note shown |
| SNS publish fails | Monitor job error; retried at the next 30-minute run because alert state is saved only after a successful send |
| Duplicate job overlap | DynamoDB lease (`LOCK#ingest`, `LOCK#monitor`); no reserved concurrency is used, so new accounts with a 10-concurrency limit can deploy. Request a Lambda concurrency quota increase before real traffic |

## Security notes

* No secrets in the repo, template parameters, or Lambda environment variables; SSM SecureString only.
* IAM is per function: the API can subscribe (e-mail protocol only, enforced by an IAM condition) and
  unsubscribe but not publish; the monitor can publish but not subscribe. The GitHub deploy role is limited to
  resources named `fog-mode-*` and the SAM artifact bucket, and has no SSM access.
* The page has no inline script, style or handlers. It is served with a strict CSP header (API Lambda) and also
  carries the same CSP as a `<meta>` tag, with `connect-src` pinned to the exact API origin, so it stays protected
  on hosts that send no headers (Amplify Gen 3 applies neither console headers nor `customHttp.yml`). It refuses
  to run inside another site's frame (clickjacking), which replaces `frame-ancestors` where headers are missing.
* Cross-site guard: browser requests to `/api/*` are accepted only from the API's own page and the origins in
  `FrontendOrigin` (checked through `Origin` / `Sec-Fetch-Site`), and POST bodies must be `application/json`.
  Other websites therefore cannot make their visitors' browsers spend the provider quota or create journeys.
* Rate limits per caller (API Gateway `sourceIp`, hashed before storage, IPv6 grouped by /64): train lookups
  60/min, advice 30/min, health 60/min, journey reads/deletes 20/min, journey creation 5/hour, plus 3/day per
  e-mail address and API Gateway throttling (10 rps, burst 20).
* Journey access is by a 192-bit random bearer token (hash stored); lookup failures are indistinguishable from
  unknown ids.
* Creating a journey causes AWS to e-mail the address once (abuse-limited as above). With a small provider plan,
  `MaxActiveJourneys` is small, so a determined abuser can fill it with unconfirmed journeys; raise the plan before
  a public launch. HTTP APIs do not support AWS WAF; put CloudFront + WAF in front for internet scale.
* The local dev server listens on 127.0.0.1 only (set `HOST` to change that deliberately).
* CI: actions pinned to commit SHAs, no persisted GitHub token, `npm audit` gate on production dependencies,
  workflow inputs reach the shell only through validated environment variables.
