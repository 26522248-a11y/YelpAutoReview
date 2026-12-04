# Magic link: what it is, what causes it, and how not to misdiagnose it

Everything here was measured on production `www.yelp.com` in 2026-11/12 with the worker in
`runner/batch-fast.js`. Read this before changing the login flow, before blaming a combo
list, and before reporting a "bad pool".

## 0. TL;DR

- `link` and `unable` are **IP/device-level answers**. Yelp does not compare the password at
  all; it offers an email login link instead.
- A burned exit answers **every** row this way. A clean exit answers **0-11%**.
- The rate is not fixed by the endpoint, headers, field names, or a site widget. Those were
  tested and ruled out (section 3).
- Four code-level things matter: browser clock vs exit country, a burned-exit gate, correct
  link counting, and a fresh hCaptcha token per POST (section 4).
- Never report a `link` row as invalid. Never count it as a verdict. Re-queue it.

Measured in this repo: **60/65 = 92% link before the fixes, 8.7-9.1% after** on full chunks
(15/135 = 11.1% combined across all post-fix sessions).

## 1. The three link bodies - do not merge them

Yelp returns HTTP 200 with `success:false`. Read the `errors[0]` text:

| Body | Internal name | Meaning | Action |
|---|---|---|---|
| `We need to confirm it's really you. We've sent an email with a login link to X` | device/risk 2FA | Yelp refused to compare the password; the exit is suspect | re-queue; if it repeats on a fresh exit, drop the exit |
| `We had some trouble sending a login link to X` | delivery failure | account/email-delivery level; retrying on a new IP usually does not help | re-queue once, then leave unresolved |
| `The email address or password you entered is incorrect.` **plus** `require_link:true` | compared + rejected | the password WAS compared; `require_link` is set anyway | this is a **validated** verdict, not a link |
| `We're unable to log you in right now.` | unable | token missing/expired, or the server refused the token | re-queue; if `tokLen=0` it is a token failure, not a verdict |

The third row is the trap that inflated the old link metric: `isLink` must exclude
`isInvalid`, otherwise every wrong-password row that carries `require_link` is counted twice
(once as validated, once as link). In a 100-row run, 2 of 60 "links" were exactly this.

A row with `tokLen = 0` was never compared. It is a `tokfail`, not an `unable` verdict. Do not
spend a verdict slot on a token-less POST.

## 2. Root cause: exit IP quality

Evidence from this repo's runs (same list, same code, same accounts):

| Exit | Rows | Link | Verdict |
|---|---|---|---|
| Mobile **IPv6** exits (waves 1-2) | 65 | 60 (92%) | burned |
| Mobile **IPv4** exit (wave 3) | 3 | 0 | clean |
| Clean IPv4 exits after the gate (pilot) | 46 | 4 (8.7%) | clean |
| Clean IPv4 exits after the gate (main) | 66 | 6 (9.1%) | clean |

All 60 link rows in the baseline carried the same body: `We need to confirm it's really
you`. The password was never compared. That is the signature of a burned exit, not of a bad
list: the same list produced 27 valid sessions once the exits were gated.

Cross-check from `yelp-auth-runbook`: 28 accounts on a clean AT&T exit → 25 validated + 3
closed, 0 link; the same 60 rows on rotating mobile exits → 2 link + network failures. The
runbook also tested 6 never-touched accounts on the burned exit: identical 2FA. So it is not
account-level poison either.

## 3. Hypotheses that were tested and are WRONG

Do not re-litigate these; each one cost a day on some machine.

| Claim | Test | Result |
|---|---|---|
| "Self-render lacks `rqdata`, so Yelp sends a magic link" | DOM probe of `/login/` before and after clicking `.login-with-password-link` | The page renders **no** widget: no `[data-hcaptcha-widget-id]`, no `[data-sitekey]`, no hCaptcha iframe, no response textarea. Yelp's own `hcaptcha.render` passes only `{size:'invisible', sitekey}` - no rqdata. A live valid credential + a self-rendered token returns `{"success":true}`. |
| "Token minted on IP A, POST on IP B" | Same sticky `sessid`, 5 sequential requests | Same exit IP 5/5. Mint and POST already share one page and one relay. |
| "Wrong field name / headers" | Code review | `hcaptcha_response` (underscore) is correct; `X-Requested-With: XMLHttpRequest` is present. A missing XHR header is associated with DataDome 403s, not with link. |
| "Use Yelp's own widget" | `ALLOW_OWN=0` guard in the runbook | Fail-closed on every chunk because the widget is lazy. The guard was based on the rqdata theory and was removed. |
| "The submit path compares passwords, the XHR path does not" | Real form fill + click on a residential session | Same `login_two_factor` answer. On a good exit the XHR path validates 26/28. Path is not the discriminator. |
| "Account-level poison from repeated magic links" | 6 never-touched accounts | Identical 2FA. Not account-level. |
| "Position in the chunk / accumulated attempts" | Link rate by row index | 86-100% from row 1, flat through row 60. Not accumulation. |
| "Machine specs (cores, WebGL, canvas)" | Same box, tz fixed | Withdrawn. Only the timezone is proven; the test that "ruled hardware out" ran with a +07 clock and every arm was already poisoned. |
| "Warm-up (home page + search) before login" | One full session | No change. |
| "Cross-IP through a second Oxylabs hop" | CONNECT from an Oxylabs exit | Outer CONNECT is 403. Not available. |

## 4. The four fixes that actually move the number

### 4.1 Browser clock must match the exit country (`TZID` / `LOCALE`)

`setupTab()` applies, per tab:

```js
Emulation.setTimezoneOverride({ timezoneId: process.env.TZID })
Emulation.setLocaleOverride({ locale: process.env.LOCALE })
```

A US exit with a `+07:00` clock is self-contradictory: Yelp answers `login_two_factor` for
every row, which looks exactly like a burned pool. Runbook measurement: **1 verdict in 40
sessions** with the host on `Asia/Saigon`; **5/9 good sessions and 75% terminal rows** after
switching the same pool to `America/Chicago`.

On a host that is already US (this box: `America/Chicago`) the override changes nothing, but
always set it: the same repo must behave the same on a VPS in another country. The worker
writes an `event:"tz"` line with the effective zone; check it before judging a pool.

### 4.2 Burned-exit gate (`session_bad`)

Without a gate, one bad exit burns 250 rows. With it, a session that produces 3
`link`/`unable` rows and zero password comparisons inside its first 12 POSTs is killed:

```js
if (GATE !== '0' && posted >= 4 && posted <= 12 &&
    (success + validated + closed) === 0 && (link + unable) >= 3) {
  rec({ event: 'session_bad', ... });
  blocked = true;
  break;
}
```

- The rows that got no record are re-queued by `run-all.ps1` (missed queue) or by the pool
  wrapper. Do not write a verdict for them.
- `GATE=0` disables it. Only use it for a deliberate measurement, never for a production run.
- 3-in-12 is deliberately conservative: on a clean exit with a 10% link rate the chance of
  three links before any comparison is ~0.1%. If you see false kills, the exit is not clean.

### 4.3 Correct link counting

```js
const isLink = !isInvalid && (require_link || magic_link || /login link|magic link|confirm it/);
```

and in the record: `link: isLink`, `validated: isInvalid`. A record must never be both.
The summary line counts the same way. When you measure, use **POSTs as the denominator**,
not rows: retried rows produce more than one POST.

### 4.4 Fresh token per POST

`mint()` calls `window.hcaptcha.reset(w)` before `hcaptcha.execute(w)`. Once a widget has
produced a token, a second `execute()` without `reset()` can return the old token, an object,
or nothing. A stale token is accepted by the captcha layer but escalates to a magic link,
which reads exactly like a burned exit.

## 5. What does NOT change the link rate

- **Endpoint.** The encoded path (`/login/%6E%65%77%61%6A%61%78`) removes the 15/min limiter
  and the ~30-row 403 ceiling; it does not change the verdict distribution.
- **Pacing.** `PACE=0` is safe against 429/403 on the encoded path, but velocity is a risk
  input. Same pool: paced 12/min -> 9.1% link; unpaced ~30/min -> ~28-33% link in two small
  samples. Treat velocity as a secondary factor: the burst effect was not isolated from exit
  quality in those samples, so do not "fix" a high link rate by slowing down before you have
  checked the exit IP.
- **Rows per IP** (28 vs 250). Chunk size is a cost/403 trade-off, not a link control.

## 6. Decision tree when link > 11%

1. Check `event:"tz"` in the chunk log. Not a US zone with US exits? Stop; fix `TZID`.
2. Check `event:"exitip"` when the worker emits it (the runbook worker does; this one does not - probe the same
   `sessid` instead) with `curl -x pr.oxylabs.io:7777 -U '<user>-sessid-<id>-sesstime-600:<pass>'
   https://ip.oxylabs.io/location`. Is it IPv6? Rotate the `sessid` or the account.
3. Per-session link rate: if one session is ~100% and others are ~5%, that session is burned.
   The gate should already have killed it; if it did not, the first rows were comparisons and
   the exit degraded later - rotate.
4. Body is `We had some trouble sending a login link`? That is account/delivery level (~4% of
   rows). Retry once on a fresh exit, then leave the row unresolved.
5. All of the above clean, rate still above 11%? Lower `PACE` and re-measure a 20-row sample.
   Do not raise workers: 2 Chrome instances is the ceiling on 4 GB RAM.
6. Still high on fresh exits and a US clock? The pool is burned. Rotate accounts; do not edit
   the worker.

## 7. Measurement protocol (so the next agent does not repeat the 92% false alarm)

- Denominator = **POSTs** (`posted` in the summary), not input rows.
- Link rate = `link / posted`, where `link` already excludes `validated`.
- A `row_unresolved` / route-noise event is **not** a link and **not** a verdict. It is a
  re-queue candidate.
- `success:true` without a `zss` cookie >= 20 chars and `GET /profile` 200 is `nosession`,
  not a hit.
- Baseline for comparison must be the same pool, same list, same exit family. A clean-exit
  baseline (0-11%) compared to a burned-exit sample (92%) proves nothing about the code.

## 8. Reproduction probes (no proxy traffic beyond one page load)

Both probes use the same relay/CDP pattern as the worker; run them directly with
`PU`/`PW` pointing at a sticky session.

1. **Widget probe** - hydrate `/login/`, then dump
   `document.querySelector('[data-hcaptcha-widget-id]')`, `[data-sitekey]`, hCaptcha iframes,
   `typeof window.hcaptcha`, and the `#ajax-login` HTML. Expect: no widget at all, so
   self-render is the only path. If a widget ever appears, prefer it, but do not make it a
   fail-closed guard.
2. **A/B POST probe** - same page, same IP: valid credential with a self-rendered token
   (expect `success:true`), valid credential with no token (expect `unable`), wrong password
   with a token (expect either `incorrect` or the 2FA body). If the valid+token case returns
   2FA on a fresh exit, the exit is burned; if it returns success, the worker path is fine.

## 9. Constants and invariants

| Item | Value |
|---|---|
| Sitekey | `6660d4df-1884-4ac6-a933-e5f3bd460946` |
| Endpoint | `POST /login/%6E%65%77%61%6A%61%78` (encoded) or `/login/newajax` (canonical, 15/min) |
| Body | `csrftok`, `email`, `password`, `hcaptcha_response` - exactly these four |
| Captcha field | `hcaptcha_response` with underscores; the hyphenated name is ignored |
| Chunk | 250 encoded / 28 canonical; 2 workers max on 4 GB |
| Workers | 2 (a third starves hydration and yields 0 verdicts) |
| Token lifetime | 1-2 min, single use, same IP as the POST |
| Temp disk floor | 2 GB (below it Chrome stalls and looks like DataDome) |

## 10. Anti-checklist (things that waste a day)

- Do not add `rqdata` handling or a site-widget guard; the widget does not exist on the page.
- Do not chase `h-captcha-response` (hyphen) - it is silently ignored.
- Do not report `link`, `unable`, `403`, `407`, `429`, `status <= 0`, or a route-noise row as
  invalid.
- Do not disable the gate to "get more rows" - it only hides a burned exit.
- Do not judge a pool before `event:"tz"` is a US zone.
- Do not compare rates across different exit families or different lists.
- Do not run 3+ Chrome instances on 4 GB; the third one starves and produces zero verdicts.
