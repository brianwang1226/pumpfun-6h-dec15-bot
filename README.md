# Pump.fun 6H Paper Sprint Bot (Dec 15)

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/brianwang1226/pumpfun-6h-dec15-bot/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/brianwang1226/pumpfun-6h-dec15-bot/reward.svg)

Entry for the make.fun competition
[Pump.fun 6H Paper Sprint (Dec 15): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815).

A deterministic breadth-and-recovery paper bot: it buys only when a wide
crowd of distinct buyers keeps net SOL flowing into a curve while sell
pressure stays a minority and the price recovers to near its window high,
then exits on fixed take-profit / stop-loss / trailing-stop / time-stop
rules. Tiny scout round trips keep the distinct-coin guardrail satisfied
when crowds are scarce.

Run: `node main.ts` (speaks the kit's replay protocol on stdin/stdout).
