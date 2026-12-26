# Tier-1 Rule Test Matrix — Mamal-Trading

_As of: 2026-12-26, against **EA v0.94 / cockpit v0.98**. Tests 0–4 were written against EA v0.35 and are unchanged in substance — their input names were re-checked against v0.89 and still exist. **Test 5 was rewritten for v0.92:** the distance ladder it used to describe was removed, and the section now covers the order path as it actually is, plus the gaps that removal left behind — **5.10 was closed in v0.96** — and the row records that the gap as first written was partly wrong — **5.11 in v0.97**. (R22 „Nur Panel-Trades“ / panel trades only + persistent R7 grace + healing period.) Order = liability risk (axis 3), descending. Test on **demo** only. Check off: ☐ open · ✅ passed · ❌ bug._

> **Ground rule:** Every test is a promised feature. Anything marked ❌ here you may NOT promise in marketing until it is ✅.

**Configuration decision made:** PATH 1 — `WatchScope=TOOL_ONLY` stays. The tool monitors **panel trades only** (Magic 990201). Manual/mobile trades (Magic 0) are therefore outside **scope monitoring** (R7 SL check etc.) → customer's responsibility (see below). No FundedMode rebuild. **⚠ Since v0.35 this is only half the truth** — R22 closes Magic-0 trades anyway, see the addendum directly below.

**Addendum v0.35 (R22):** The scope stays `TOOL_ONLY`, but `InpCloseManualTrades=true` (default) closes manual trades (Magic 0) regardless — **account-wide across all symbols**, in FundedMode too. R22 is the only enforcement function that bypasses `InScope()` (magic comparison instead of scope check). The scope gap described below therefore only applies with `InpCloseManualTrades=false`.

---

## R7 behavior in v0.34 (your core feature)

- `InpRequireSL=true`, `InpRequireTP=true` → an in-scope trade is "naked" when **SL OR TP** is missing.
- **4 s grace from the moment of removal** (not from trade opening). The clock starts as soon as the tool sees the trade naked for the first time. Re-setting SL/TP within those 4 s → **no** close.
- **v0.34 — persistent clock + healing period:** the clock is stored per ticket in GlobalVariables (`RG_NK_<ticket>`) and survives **terminal restart, recompile, timeframe change and master handoff** (previously each of these cases granted a fresh grace period). It is only deleted once SL/TP have been set for **60 s in a row** (`RG_NKH_<ticket>`); if you go naked again before that, the healing period is forfeited and the **old** clock keeps running. So a brief SL toggle does not buy a new grace period.
- **v0.34 — tighten-only:** `InpRequireSL`/`InpRequireTP` can no longer be switched off intraday once active (`EffRequireSL()`/`EffRequireTP()`); loosening only takes effect at the day rollover.
- Applies **uniformly to panel trades as well** (no more instant close).
- After expiry **the trade is closed** — MT4 stays alive.
- News blackout: `InpSLTPGraceNews=0` → immediate close.
- Note: the modify-quiet window (2 s crash protection) pushes the clock start until after the last manual drag — in practice ~4 s _after you stop dragging_.

## How to run this (demo setup) — read before touching anything

**Which terminal.** The third MT4 installation — the one that carries the EA but has no live account attached. It already has the current build. **Never attach a demo account to a terminal that holds a challenge account**: the EA stores per-ticket state in GlobalVariables and the day base per account, and test settings deliberately set the loss limits low enough to trip within minutes.

**Which account.** Any demo will do; the broker’s own demo is closest to production, the generic MetaQuotes demo is free and instant. The rules under test are the EA’s logic, not the broker’s — the only rows that depend on the broker are the ones about `STOPLEVEL`, and those retired with the ladder.

**Settings for the test run** (everything else stays at its default; all of these are inputs on the chart, F7 is **not** needed to change them):

| Input | Test value | Why |
|---|---|---|
| `InpTestMode` | `true` | Adds six buttons to the panel — cooldown, daylock, maxlock, revenge, corrupt, reset. This is how Test 3 is reached without losing the money first. **Hard-gated: it is forced off in FundedMode**, so it cannot follow you to a funded account by accident. |
| `InpDailyLossPct` | `0.2` | Default 2.0 would take an afternoon to reach. |
| `InpMaxLossPct` | `0.3` | Same reason. Note `InpTightenOnly=true`: these may only be set **tighter** intraday — raising them again takes effect at the next day rollover. That is Test 3.4. |
| `InpCloseManualTrades` | `true` (default) | Needed for the whole of Test 1b. Test 1.5 and 1b.6 explicitly ask for `false` — switch it only for those two rows and back afterwards. |
| `InpCockpit` | `true` (default) | The cockpit then lists this account as a third one. **Check the account selector before every click** — the cockpit can reach all of them. |

**Order of work, and it is not negotiable:** Test 0 first. It is the crash regression, and the matrix says it plainly: without 0.x green everything below it is worthless, because a crash takes the watchdog with it. Then 1 → 1b → 2 → 3 → 4 → 5, which is descending liability risk.

**Where the evidence lives.** In that terminal’s own `MQL4/Files` folder: `mamal_cmdq.txt` (what was sent), `mamal_ack.csv` (the EA’s receipt with its reason), the journal CSV (`OPEN` / `BLOCKED` / `CLOSE` lines), plus the terminal’s trade list and its Experts log. **Read the file, not the screen** — both object lessons in [`STATUS.md`](STATUS.md) are about a display that was technically correct and practically misleading.

**What a ❌ is worth.** Every row here is a promised feature. A row that fails is not a note for later: until it is ✅ the feature may not be claimed, and R22 in particular closes positions the EA did not open — a false trigger there costs real money.

---


---

## Test 0 — CRASH REGRESSION (the blocker, v0.31 fix)

Without this ✅ everything else is worthless.

| # | Setup | Steps | Expected | Status |
|---|---|---|---|---|
| 0.1 | Panel trade open, SL removed (→ R7 wants to close) | During the 4 s grace period **keep dragging/modifying the SL/TP line** | **No MT4 crash.** Modify-quiet defers, then a clean close. | ☐ |
| 0.2 | Any trade | Move TP, release, immediately move again (several times, fast) | No crash; panel stays responsive. | ☐ |
| 0.3 | Close a trade manually while the tool cycle is running | Close the position in the terminal window | No crash (cause in v0.31: OrderClose inside user modify). | ☐ |

**If 0.x is ❌:** stop — back to reentrancy. No business step before that.

---

## Test 1 — R7 SL/TP requirement + 4 s grace (core promise)

| # | Setup | Steps | Expected | Status |
|---|---|---|---|---|
| 1.1 | Panel BUY with SL+TP | open normally | stays open | ☐ |
| 1.2 | Panel trade | remove SL, **do nothing** | close after ~4 s, journal "R7 SL/TP fehlt (Ns nach Entfernen, Grace 4s)" (R7 SL/TP missing, Ns after removal, grace 4s) | ☐ |
| 1.3 | Panel trade | remove SL, **re-set it within 4 s** and **leave it set** (> 60 s) | **no** close; after 60 s the clock is cleared (`RG_NK_`/`RG_NKH_` gone) | ☐ |
| 1.3b | Panel trade | remove SL, **briefly re-set it within 4 s and immediately remove it again** (toggle, clearly under 60 s) | **close happens** — the healing period is forfeited, the **old** clock kept running; no grace reset via toggle (v0.34) | ☐ |
| 1.3c | Panel trade **naked** (SL removed), grace period running | **restart the terminal** / recompile / change timeframe, then do nothing | grace period **continues instead of starting over** → close immediately after restart (the clock lives in `RG_NK_<ticket>`) | ☐ |
| 1.3d | Panel trade open with SL+TP | set `InpRequireSL=false` and re-initialize the EA (intraday) | SL requirement stays **active** (tighten-only); switching it off only takes effect after the day rollover | ☐ |
| 1.4 | Panel trade | remove **TP**, do nothing | close after ~4 s (RequireTP=true) | ☐ |
| 1.5 | Manual trade **without SL** (`TOOL_ONLY`, funded default), **`InpCloseManualTrades=false`** | open, wait | **is NOT closed** (R7 scope gap — customer's responsibility) | ☐ |
| 1.5b | same with the R22 default **`InpCloseManualTrades=true`** | open, wait | trade **is** closed — but because of **R22**, not because of R7 (R7 still does not check it) → see Test 1b | ☐ |
| 1.6 | Panel trade, news blackout active | remove SL | **immediate** close (grace 0 during news) | ☐ |

## Test 1b — R22 "Nur Panel-Trades" (panel trades only) (v0.35, new)

_Placed directly after R7: R22 is the only rule that closes positions the EA **did not open itself** — liability risk is correspondingly high (a false trigger costs real money)._

**Precondition for every test in this block (otherwise nothing happens):** AutoTrading on, EA is the **confirmed master instance** (at least 2 cycles in a row — R22 does not act on a passive secondary instance), `InpMagic=990201` (default), market open. Default `InpCloseManualTrades=true`.

| # | Setup | Steps | Expected | Status |
|---|---|---|---|---|
| 1b.1 | `InpCloseManualTrades=true` (default), no lock | Open a manual **market trade** via the MT4 order window (F9), do nothing else | Position is closed **within ~1 s** (timer 1 s + close throttle 300 ms). Journal line with reason **"R22 Manueller Trade — nur Panel-Trades erlaubt"** (R22 manual trade — only panel trades allowed), tag `Queue OK (Versuch 1): R22 …`. | ☐ |
| 1b.2 | **Active day lock** (R4 triggered, e.g. via Test 3.1), `WatchScope=TOOL_ONLY` | Open a manual market trade | Trade is **closed as well** — R22 runs in the enforcement block **before** the lock branch. (Up to v0.34 there was only a warning max. 1×/60 s here and the trade stayed open.) | ☐ |
| 1b.3 | `InpCloseManualTrades=true` | Place a manual **pending order** (buy limit/stop) at a clear distance from the market | Pending is **deleted via `OrderDelete()` before it can fill**. Reason "R22 Manuelle Pending-Order — nur Panel-Trades erlaubt" (R22 manual pending order — only panel trades allowed), tag `Queue DELETE ok: R22 …`. | ☐ |
| 1b.4 | Manual position open, **EA removed from the chart** | Drag the EA onto the chart again | Startup message (notify + journal event `INFO`) **states the count**: "R22 Start: N manuelle Order(s) vorgefunden -> werden geschlossen" (R22 start: found N manual order(s) -> will be closed) — **no grandfathering**. The close does **not** happen in `OnInit`, but only in the 2nd/3rd cycle (master streak ≥2), so typically 1–3 s later. | ☐ |
| 1b.5 | _(optional, only if a second EA is available)_ Foreign EA with **its own magic ≠ 0** on a second chart | Let the foreign EA open a trade | Trade stays **untouched** — R22 skips everything with `OrderMagicNumber() != 0`. | ☐ |
| 1b.5b | _(configuration trap, demo only)_ set `InpMagic=0` | Click panel BUY | The **EA's own panel trade** is cleared away by R22 (the distinction rests solely on `Magic != 0`, there is no code safeguard against this). Expectation = confirm this behavior, then reset `InpMagic`. | ☐ |
| 1b.6 | **`InpCloseManualTrades=false`** | Open a manual market trade; then load the cockpit dashboard | Trade **stays open**; the cockpit lists **R22 as disabled** ("— aus" / off chip from the `disabled` list). The R7 scope gap (Test 1.5) applies again. | ☐ |
| 1b.7 | Cockpit after exactly **one** manual trade from 1b.1 | Open "Deine Schwächen" (your weaknesses) | R22 shows up (mapping only via the cockpit fallback `ruleFromTag()`; the EA's RuleId column stays **empty** for R22). **Known limitation:** every retry, every FINAL-FAIL and every discard produces its own CLOSE line → the counter can count **one** manual trade several times. A number > 1 is **not** a bug here. | ☐ |

**Honest limits of R22 (these belong in onboarding, do not argue them away):**

- **Detect-and-revert, not prevention.** R22 does not stop the trade — it is opened and then closed again **at market price**. Spread and slippage (`InpSlippage`) are borne by the trader. The reason for the rule is the inverse argument: only the panel path (`DoEntry()`) passes the entry gates R4b, R13, R5, R16, R25, R14, R7, R15, R1, R2, R3, R12, R17 — a manual trade bypasses all of them.
- **Detection latency, no fixed number.** Cadence: timer 1 s or tick ≥500 ms, plus close throttle 300 ms, plus possibly up to 2 s of **modify-quiet** (whoever keeps dragging SL/TP delays R22 — hard-capped at a 10 s series), plus backoff on failed attempts. Realistically: **fractions of a second up to several seconds.** With the market closed (error 132) up to **15 min** per attempt.
- **A pending order placed right at the market can fill faster than R22 sees it.** Then 1b.3 does not apply, but 1b.1 does — the resulting position is closed.
- **No protection without a running EA.** EA not on the chart, AutoTrading off, passive instance or a failed `EventSetTimer` → R22 has no effect.
- **Failed attempts stay open.** After 5 attempts (`InpCloseRetries`) the ticket drops out of the queue with FINAL-FAIL and the order **stays open** — but it is queued again on the next pass.
- **Losses count asymmetrically.** A manual trade closed by R22 does **not** feed into R5 cooldown, R6 loss streak, R19 de-risk, R25 revenge, and consumes **no** R3 daily budget (both evaluations filter on in-scope or `InpMagic`). The realized loss does, however, very much hit the equity-based limits **R4, R4b and R18**.
- **R22 does not appear in the on-chart panel** — feedback comes only via notify, journal and cockpit.
- **Check compliance per firm.** The EA also closes positions it did not open itself in FundedMode. Whether the respective prop firm permits this must be clarified **before** live use; the existing warning about `ALL_POSITIONS` does not cover this case.

## Test 2 — R1 risk per trade

Close when risk(SL) > `InpRiskPerTradePct`×`InpRiskTolFactor` (0.25 %×1.10 = **0.275 %**). Only trades **with** an SL.

| # | Setup | Expected | Status |
|---|---|---|---|
| 2.1 | Trade with SL, risk ~0.2 % | stays | ☐ |
| 2.2 | Trade with SL, lot too large/SL too wide → risk ~0.5 % | close "R1 Risiko zu gross (…%)" (R1 risk too large) | ☐ |

## Test 3 — R4 day lock & R4b max loss

| # | Setup | Steps | Expected | Status |
|---|---|---|---|---|
| 3.1 | `InpDailyLossPct=0.2` (demo) | Lose down to −0.2 % of the daily base | **Day lock**: SafeCloseAll + NO new trades until midnight | ☐ |
| 3.2 | `InpMaxLossPct=0.3` (demo) | Lose down to −0.3 % overall | **Hard lock** + SafeCloseAll | ☐ |
| 3.3 | A manual (out-of-scope) trade open while locked, **`InpCloseManualTrades=false`** | — | Tool does NOT close it, but warns loudly (1×/min) — `SafeCloseAll()` skips out-of-scope orders | ☐ |
| 3.3b | same with the R22 default **`InpCloseManualTrades=true`** | — | Trade **is closed** (R22 runs before the lock branch) → Test 1b.2 | ☐ |
| 3.4 | Tighten-only: raise `InpDailyLossPct` intraday | — | does NOT take effect immediately (loosening only at the day rollover) | ☐ |

_(Alternatively the test triggers `daylock`/`maxlock` via `InpTestMode=true` — demo only.)_

## Test 4 — Panel BUY/SELL correctness

| # | Setup | Expected | Status |
|---|---|---|---|
| 4.1 | Panel BUY click | Order in the correct direction, SL+TP set, Magic 990201 | ☐ |
| 4.2 | Click on the SL line vs. the button | Button triggers a trade, clicking the SL line does NOT (bounds guard) | ☐ |

---

## Test 5 — THE BROWSER AS AN ORDER SOURCE (v0.92) — **rewritten; the distance ladder is gone**

> **The old Test 5 (5.1–5.40, v0.74) tested the hold-to-fire distance ladder. That ladder was removed in cockpit v0.92 at the user’s request.** Forty rows about a gesture that no longer exists would be forty hours spent proving nothing. What survived is listed here — and what was retired is named, so nobody goes looking for it:
>
> * **Retired with the ladder:** every row about holding, arming, the background-tab bolt, the 1800 ms bound, the rung floor and the `dist.*` locks. The gesture is gone; a tap on the chart writes a stop price into a field, and the order needs a `confirm()` dialog again, as it did up to v0.73.
> * **Still valid, moved here unchanged:** the server-side guards on `/cmd/send` (5.18–5.27 of the old numbering). That endpoint did **not** change. They now matter *more*, not less: the page no longer sends `armedms` or `key`, so the only thing exercising those guards is a second tab, another device, or `curl`.
> * **New, and the reason this section was rewritten rather than deleted:** removing the ladder removed the only path that *refused to fire*. The order card never had those locks. Two of the rows below are therefore marked **GAP** — they describe behaviour that is currently wrong, and the expected result is what it should be once fixed. Do not tick them green against today’s build.

> **Ground rule, unchanged and the whole reason this section exists: read the EFFECT, never the browser’s own display.** For every row the verdict comes from one of
> * `MQL4/Files/mamal_cmdq.txt` — is there a new line, and **how many**?
> * `MQL4/Files/mamal_ack.csv` — the receipt, with the EA’s own reason
> * the journal CSV — `OPEN` / `BLOCKED` lines
> * the terminal’s own trade list — does a position exist?
>
> “The page says nothing was sent” is not a pass. **“`mamal_cmdq.txt` has no new line” is.**

### 5a — The order path as it is now

The whole path: tap the chart → the price lands in the stop field → press Kaufen/Verkaufen → a dialog that names direction, symbol, stop and current price → send. One source for the number, one dialog, one send.

| # | Setup | Steps | Expected | Status |
|---|---|---|---|---|
| 5.1 | Order card open, no drawing tool armed | Tap once in the chart | The tapped price stands in the stop field. **No order**, no new line in `mamal_cmdq.txt` | ☐ |
| 5.2 | Stop field **empty** | Press Kaufen | Refused with „Bitte einen Stop-Preis eintragen.“, **no dialog at all**, no queue line | ☐ |
| 5.3 | Stop **on the wrong side** (for a buy: stop ≥ bid) | Press Kaufen | Refused, no dialog, no queue line. The warning line under the quote already said so | ☐ |
| 5.4 | Valid stop | Press Kaufen, then **Abbrechen** in the dialog | **Nothing.** No queue line — the dialog is the last exit and it has to hold | ☐ |
| 5.5 | Valid stop | Press Kaufen, confirm | **Exactly one** line in `mamal_cmdq.txt`, one `OPEN` in the journal, Magic **990201**, SL where the field said | ☐ |
| 5.6 | A command still in flight (`CMDBUSY`) | Press Kaufen again immediately | Buttons carry `disabled`; message `cmd.busy`; **still exactly one** queue line | ☐ |
| 5.7 | Symbol **without a quote** in the state | Open the card on that symbol | Both buttons `disabled`, the reason named under the quote — nothing operable that cannot work | ☐ |
| 5.8 | Relay copy (`MAMAL_FILES_ROOT`) | Open the page | Both buttons `disabled` (`ISRELAY`). `/cmd/send` would refuse anyway — this is the belt to that braces | ☐ |
| 5.9 | **Two tabs**, or phone + laptop, each confirms once | Fire both within 120 s | **Two orders, and that is correct** — two deliberate confirmations are two trades. `CMDBUSY` only guards inside one page; the page sends no `key`. Written down so nobody mistakes it for dedup | ☐ |

### 5b — stale data and the order buttons (5.10 closed in v0.96, 5.11 in v0.97)

**Correction to the record, because the gap as first written was partly wrong.** 5.10 claimed that with MT4 stopped „the command lands in the queue“. It does not: `/cmd/send` has refused **every** command for an account whose state is older than 20 s since well before v0.92. What was actually broken was two different things. **First, the browser lied** — the buttons stayed fully operable and you only learned otherwise after pressing. **Second, and this is the one that mattered:** `OPEN_MAX_ARM_MS` (15 s, the age of the PRICE an opening rests on) has existed in `/cmd/send` since v0.73, and the buy/sell path **never sent `armedms`** — the server does not check when the field is missing, so that rule had been inert for three releases. v0.96 sends it, and the server now also sends the limit back in `/state` so the browser locks on the same number it will be judged by.

| # | Setup | Steps | Expected | Status |
|---|---|---|---|---|
| 5.10 | **MT4 actually stopped** (close the terminal), state older than 15 s | Open the trade tab and look at Kaufen / Verkaufen | Both buttons **grey**, and a sentence names the cause: „MetaTrader meldet sich seit N s nicht. Der Kurs ist der zuletzt bekannte — Kaufen und Verkaufen sind gesperrt.“ | ☐ |
| 5.10a | Same, forcing it past the browser | `curl -X POST 'http://127.0.0.1:8730/cmd/send?acct=<KONTO>&cmd=buy&sym=XAUUSD&a1=4300&armedms=17000'` | Refused: „Dieses Niveau ist 17 s alt. Fuer eine Eroeffnung sind hoechstens 15 s zugelassen“ | ☐ |
| 5.10b | **MT4 alive**, state one second old, but an old price | same call with `armedms=16000` | Refused by the same rule. This is the point of the row: what decides is the age of the PRICE the decision rested on, not how fresh the server’s last look happens to be | ☐ |
| 5.10c | MT4 alive, normal case | same call with `armedms=3000` | Accepted — proves the guard is not simply blocking everything | ☐ |
| 5.10d | MT4 stopped | Press a **closing** command (Alles schliessen / Symbol schliessen) | Also refused, with „Konto … meldet sich gerade nicht“. Deliberate: a receipt would never arrive. Noted so nobody reads it as a bug | ☐ |
| 5.11 | Any lock active — easiest with `InpTestMode=true` and the panel buttons Cooldown / DayLock / MaxLock | Open the trade tab | Kaufen and Verkaufen **grey**, with the **same** reason the banner gives, prefixed „Kaufen und Verkaufen sind gesperrt: …“ | ☐ |
| 5.11a | Same | Look at the closing buttons (Alles schliessen, Symbol schliessen, Halbe, Stop auf Einstand) | **Still operable.** A lock stops new risk, it must never trap you in a position | ☐ |
| 5.11b | Same, forcing it past the browser | `curl -X POST '…/cmd/send?acct=<KONTO>&cmd=buy&sym=XAUUSD&a1=<STOP>&armedms=1000'` | **Accepted by the server, then refused by the EA**, with its reason in `mamal_ack.csv`. That is correct and is the point of the row: the EA stays the authority, the cockpit only stops offering what it knows will fail | ☐ |
| 5.11c | Release the lock (panel button Reset) | Watch the trade tab for ~5 s | Buttons operable again without a reload | ☐ |

**What is left after v0.96, and it cannot be closed from the cockpit:** a command accepted while the data was fresh still sits in `mamal_cmdq.txt` until the EA reads it, and `InpCmdMaxAgeSec` (default **120 s**) decides how long it stays valid. If MetaTrader freezes right after the order is accepted and returns within two minutes, it fires. **That window is an EA input on the chart** — lowering it to 20–30 s needs no recompile and no F7. Decide the number before the live phase.

**Why 5.11 is a UI fix and not a safety fix, written down so the next reader does not overrate it:** no money was ever at risk — the EA refused every one of these and said why. What was wrong is that the button looked ready. The cockpit now greys Kaufen/Verkaufen on `blockReason()`, which lists **exactly** the same ten cases as the EA’s own `noTrade` (`IsLocked() || disabled || cool || tgt || off || maxw || BaseWarn() || WeekRiskPending()`), so the page mirrors the EA’s own panel rather than interpreting the rules a second time. **No server-side copy was added on purpose:** a second authority that can drift from the EA would be worse than the honest refusal it replaces.

### 5c — Server-side guards (test with `curl`, not through the page)

Unchanged since v0.73 and verified by code, not by hand: `OPEN_MAX_ARM_MS = 15000` (strict `>`, **only** for buy/sell — `flat`, `closesym`, `be` keep 120 s because they close), `CMD_KEY_TTL_MS = 120000`.

| # | Setup | Steps | Expected | Status |
|---|---|---|---|---|
| 5.12 | Server running | `POST /cmd/send?cmd=buy&sym=EURUSD&a1=1.0800&armedms=20000` | **Rejected**, message names 20 s and the 15 s limit. No queue line | ☐ |
| 5.13 | Server running | Same with `armedms=15000` | **Accepted** — the comparison is strict `>`, exactly 15000 passes | ☐ |
| 5.14 | Server running | Same with `armedms` **omitted** | Accepted and not checked — **this is the normal case since v0.92**, because the page stopped sending it with the ladder. Documented limit | ☐ |
| 5.15 | Server running | Send the **same `key`** twice | **One** order; the second answer carries `deduped: true` with the same `id`; one line in `mamal_cmdq.txt` | ☐ |
| 5.16 | Server running | Same key **after 120 s** | A **new** id — two deliberate trades must stay two | ☐ |
| 5.17 | Server running | `a1=1,2345` (German comma) | **Accepted** as `1.2345` — a single comma is healed | ☐ |
| 5.18 | Server running | `a1=4.312,50` (thousands dot) | **Rejected** in plain text — two separators. The old code made `431250` of this | ☐ |
| 5.19 | Server running | `a1=1e5` | **Rejected**. The old code made `15` of this | ☐ |
| 5.20 | Server running | `cmd=flat&armedms=200000` | **Accepted** — closing may be old | ☐ |
| 5.21 | Two terminals, order to a symbol with **no EA instance** | Fire | Rejected, naming the symbols that do have one; nothing waits in the queue | ☐ |

### 5d — The banner that used to lie

| # | Setup | Steps | Expected | Status |
|---|---|---|---|---|
| 5.22 | **AutoTrading OFF** in the terminal | Read the banner | `banner.guardOff`, **red**: „der Schutz ist inaktiv. Neue Trades sind möglich, aber nichts prüft sie“. It must **not** say “no new trades” — that was backwards, and it reassured in the one moment it has to shout | ☐ |
| 5.23 | AutoTrading OFF | Compare with the EA panel | The panel still shows amber (changing it needs a recompile) — known divergence, **not** a test failure | ☐ |

### 5e — Language

| # | Setup | Steps | Expected | Status |
|---|---|---|---|---|
| 5.24 | `fa` + RTL | Walk the whole order path | Card, warnings, dialog and every message in Persian; **numbers, amounts and prices stay left-to-right** | ☐ |
| 5.25 | `en` | Same | No German literal anywhere in the path | ☐ |

### 5f — The market tab (v0.92) — it must stay read-only

The market tab is new and shows prices, swings and hints. It is the one part of the cockpit that must **never** reach the queue.

| # | Setup | Steps | Expected | Status |
|---|---|---|---|---|
| 5.26 | Market tab open | Tap every row, every bar, open and close the candle charts for several minutes | **Not one line** in `mamal_cmdq.txt`. The tab reads `/scan` and `/series` and nothing else | ☐ |
| 5.27 | Market tab open, big chart on another tab | Watch `mamal_chartreq.txt` | Only ever **one** wish at a time, and it belongs to the mini chart while this tab is open (`chLoad()` stops asking when the order card is hidden) — the two must not fight over the single slot | ☐ |
| 5.28 | A hint says it applies | Compare its zone against the EA panel / the chart by hand | The prices named match the swing the EA measured. **The price on the bar is derived** from swing and retracement, not the live quote — a few points of difference to the live price is correct, not a bug | ☐ |

**What this section cannot cover.** Everything after the queue file belongs to the EA and is tested in tests 1–4: whether `DoEntry` sizes the lot, whether R1/R3/R8 bite, whether the stop lands on the right side. The browser’s own promise is narrower and exactly this: **what you confirmed is what was sent, once, or nothing was sent at all.**
---

## Test 6 — R5b STREAK CAP (EA v0.93, new — found by the user, not by a test)

The user, 26.12.2026: „nach 2 losses, wieder auf ein chart wieder 2 Trades setzen kann und das kann man auf andere charts dann wieder machen". He was right, and the reason is worth stating exactly, because two thirds of what looked wrong was not.

* **The cooldown at 3 is a setting, not a bug.** `InpCooldownAfter = 3` (R5). At two losses, trading is open on purpose.
* **Other charts never gave a fresh allowance.** `GV_CONSEC` and the per-trade „already counted" markers are MT4 GlobalVariables, which are **terminal-wide**. All charts of one account share one counter and no closed trade is counted twice. The suspicion was reasonable and the measurement did not support it.
* **What was meant to bite after two losses was switched off in his own configuration** — `InpDeRiskAfter = 2` but `InpDeRiskFactor = 1.0`, and the branch requires `< 1.0`. The EA had been saying so all along: `"disabled"` in `mamal_cockpit.json` contains `R19`, and `R14` (`InpMinGapSec = 0`, no minimum pause) as well.
* **The real hole:** R5 counts only **closed** trades, and nothing limited the **number** of simultaneously open positions. Open three at two losses and the cooldown is only set when the third one closes — too late to prevent any of them. Only R12 (total open risk) capped it, at roughly eight positions with 0.25 % risk each.

**R5b** caps concurrent positions at what is left of the loss budget: `SlotsAllowed() = EffCooldownAfter() − consec`, floored at 1, counted account-wide across all charts with the same scope filter as `TotalOpenRiskPct`.

| streak | positions allowed at once |
|---|---|
| 0 | 3 |
| 1 | 2 | 
| 2 | **1** |
| 3 or more (after an expired cooldown) | 1 — never 0 |

| # | Setup | Steps | Expected | Status |
|---|---|---|---|---|
| 6.1 | Fresh day, no losses | Open three positions, try a fourth | Fourth refused: „Serien-Deckel – 3 offen, mehr als 3 gleichzeitig sind bei Verlustserie 0 nicht erlaubt" · journal line `BLOCKED … R5b Serien-Deckel` | ☐ |
| 6.2 | **The reported case.** Two consecutive losses, one position open | Try to open a second — on the **same** chart and then on **another** chart | Both refused, same message. This is the row that proves the complaint is fixed | ☐ |
| 6.3 | Two losses, nothing open | Open one | Allowed. The cap is 1, not 0 | ☐ |
| 6.4 | Streak 3, cooldown expired (wait it out or shorten `InpCooldownMin`) | Open one | **Allowed.** The floor of 1 exists so an expired cooldown cannot silently lock the account until midnight — `GV_CONSEC` is only cleared by a win or the day rollover | ☐ |
| 6.5 | Any state with `slotsFree = 0` | Look at the trade tab | Kaufen/Verkaufen grey with the streak-cap sentence; **the banner stays green** — this is „close one first", not an account lock; closing buttons operable | ☐ |
| 6.6 | Same | Close one position | Buttons operable again within ~2 s, no reload | ☐ |
| 6.7 | **New defaults in v0.94.** On the charts that already run the EA, set `InpDeRiskFactor = 0.5` and `InpMinGapSec = 30` by hand once — MT4 stores inputs per chart, so a changed source default does not reach them | Look at `"disabled"` after the EA reloads | `R19` and `R14` are gone from the list; from the 2nd consecutive loss the lot is halved, and a second entry within 30 s is refused with „R14 Mindestpause" | ☐ |
| 6.8 | A chart the EA has never been on | Attach the EA | `InpMinGapSec` shows **30** and `InpDeRiskFactor` **0.5** without touching anything — this is what the default change actually buys, and the only place it shows | ☐ |

**Why R5b is not in `blockReason()` and does not colour the banner:** it is a capacity limit, not a lock — the same shape as R12 heat, which is also not treated as one. Saying „ACCOUNT LOCKED" when the honest sentence is „close one first" would be the same kind of lie this matrix keeps removing.

## Scope gap = honest product limit (path 1)

**As of v0.35 this only applies with `InpCloseManualTrades=false`.** With the default `true`, R22 closes manual trades instead — so the gap is not closed by an SL check, but by the fact that such trades are not supposed to exist in the first place (detect-and-revert, the trader bears the slippage → Test 1b).

Under `TOOL_ONLY` the tool monitors panel trades only. **Manual/mobile trades are not checked for an SL.** This is the precondition the customer has to fulfill themselves:
1. Always set an SL yourself.
2. For every open trade, check yourself that an SL is attached.

→ This must be communicated **clearly** in the terms of service / onboarding / panel. The tool is a safety net for panel trades plus a discipline watchdog, not a replacement for your own SL on manual trades.
