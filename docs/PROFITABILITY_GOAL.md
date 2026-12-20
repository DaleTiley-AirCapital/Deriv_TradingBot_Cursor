# Active goal | Demonstrate a repeatable net trading edge

Status **Open — research only**  
Baseline date 20 December 2026

Find at least one reproducible synthetic index strategy that earns positive average net profit per trade on untouched history and a fresh forward demo, within the risk limits below. A negative result is evidence to reject a strategy. No historical percentage, simulation result or demo approval authorises live trading.

## 1. Make the ledger reliable

**In progress · 20 December 2026.** The API and worker builds now require the [option accounting tests](../artifacts/api-server/test/optionAccounting.test.ts) and [PostgreSQL replay](../artifacts/api-server/test/ledgerReplay.test.ts). The replay uses simulated responses, one disposable database and a synthetic USD account. A $100 cost, $80 sale and $0.35 fee must reduce capital by exactly $20.35, even on duplicate delivery. It cannot establish a trading edge.

- [x] Record intent before sending a broker request. Require confirmed contract ownership and statement cash flows for settlement. Keep uncertain fills pending for manual review.
- [x] Keep real orders disabled and require an explicit independent opt-in for demo orders. A kill switch halts entries while reconciliation continues.
- [x] Verify the public catalogue, five-day expiry and quoted payouts. Restrict broker scans to the validated symbols, check both directions before evaluating demo signals, and refresh terms for the actual stake at entry.
- [x] Replay a refused sale, a lost response, a delayed statement, duplicate callbacks, concurrent fresh processes, an ambiguous purchase, fees, expiry and rollback. A purchase at 100 and sale at 80 produces −20 before fees.
- [x] Keep all services on private networking. Test the API access controls and entry stop. The Lab stays private.
- [ ] Verify account-specific product eligibility, actual entry and exit fields, early resale, fee timing and expiry on redacted demo evidence. Match every pending request to a broker transaction or document its rejection. Compare opening balance plus all cash movements with closing balance. Require zero unexplained positions or cash differences across a restart. A public quote alone cannot satisfy this requirement.

### Public catalogue check on 20 December 2026

The [read-only check](../artifacts/api-server/scripts/publicCatalogue.ts) uses the [Deriv public API](https://developers.deriv.com/docs/data/contracts-for/). Run `pnpm --filter @workspace/api-server exec tsx scripts/publicCatalogue.ts` on demand. Quotes below were observed at 10:49 UTC for a USD 3 stake expiring on 25 December 2026 at 23:59:59 UTC. They are gross quoted payouts at that instant. Nothing was purchased.

| Index | Exact public symbol | CALL | PUT | Decision |
| --- | --- | ---: | ---: | --- |
| Volatility 75 | R_75 | $5.98 | $5.58 | Eligible for further option testing |
| Volatility 100 | R_100 | $6.06 | $5.51 | Eligible for further option testing |
| Crash 300 | CRASH300N | Unavailable | Unavailable | Research only |
| Boom 300 | BOOM300N | Unavailable | Unavailable | Research only |

Crash 300 and Boom 300 returned only ACCU, MULTUP and MULTDOWN. Their execution requires separate product accounting. Do not use a different underlying or infer an executable return from spot price movements. The public endpoint and the authenticated legacy adapter use different request fields. Repeat the checks with account-specific evidence before enabling demo orders.

## 2. Build a test that can fail

- [ ] Start with CRASH300 and R_75 separately. Inventory continuous tick, proposal and execution history. Record gaps, timestamps, quotas and symbol changes. Separate market-direction research from contract returns when historical quotes are missing.
- [ ] Split time chronologically. Aim for 12–24 months where available. Reserve the final 20% untouched. On the earlier sample use rolling training and validation windows separated by the longest position duration. Refit only inside training windows. Freeze the strategy and its version before opening the final holdout.
- [ ] Generate entries from information available at decision time. Score every qualifying signal including false positives. Treat detected moves as labels only. Test that changing future prices cannot alter earlier decisions.
- [ ] Correct short-return denominators. Resolve ambiguous intrabar exits from ticks, otherwise count the adverse exit first. Apply realistic delays, fees, spread, rejections and trade limits. Stress costs and latency at twice the measured baseline.

## 3. Screen strategies fairly

- [ ] Compare one fixed swing strategy per index to random entries matched by direction, holding period and trading frequency. Test scalping separately only when tick execution costs can be measured. Record failed variants and multiple testing adjustments.
- [ ] Report net expectancy, profit factor, peak-to-trough equity drawdown, exposure, losing streaks, and results by month and symbol. Use time-block resampling for a 95% interval around mean net profit. Include the entire portfolio and open-position losses.
- [ ] Proposed research thresholds are positive lower confidence bound on net expectancy, net profit factor of at least 1.30, drawdown at most 10%, and positive stressed expectancy. Aim for at least 1,000 unseen scalps. For infrequent swing trades, require sufficient independent observations for the confidence test or mark the result inconclusive. Never increase frequency to meet a quota.

## 4. Forward validation and decision

- [ ] After a separate demo-only review, run frozen rules for at least 60–90 days and longer if needed. Record all fills and missed trades. Reconcile 100% of broker activity. Proposed limits are 0.5% maximum loss per trade and a 2% daily halt with a 10% total drawdown halt. Reject contracts whose worst-case loss exceeds the limit.
- [ ] Compare predicted and observed costs, timing, missed fills, expectancy and risk. Require the same profitability and drawdown thresholds on forward data. Any change to entry, sizing or exit logic starts a new validation period.
- [ ] Publish a pass, fail or inconclusive decision with data dates, code revision, parameter file, number of trials, independent trade count and net equity curve. A failed holdout becomes research data and must never serve as an untouched test again.

**Next milestone** — verify broker accounting against redacted demo statements and contract reports. No strategy has passed the goal yet.
