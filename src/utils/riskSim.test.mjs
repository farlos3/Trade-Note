// Run: node src/utils/riskSim.test.mjs
import { growthPerTrade, tradesToGoal, lossStreakDD, lossesBeforeLimit, monteCarlo } from './riskSim.js'

let failures = 0
const check = (name, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`); if (!cond) failures++ }
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps

// 15% risk: 2 losses = 27.75%, 3 = 38.59% -> 2 losses fit under a 30% limit.
check('2 losses at 15% = 27.75% DD', near(lossStreakDD(15, 2), 27.75))
check('15% risk, 30% limit -> 2 losses', lossesBeforeLimit(15, 30) === 2)
check('40% risk, 30% limit -> 0 losses', lossesBeforeLimit(40, 30) === 0)
check('10% risk, 30% limit -> 3 losses (27.1%)', lossesBeforeLimit(10, 30) === 3)

// Breakeven coin flip at RR 1 shrinks the account (volatility drag), so no goal.
check('50% WR, RR 1 does not grow', growthPerTrade(0.5, 10, 1) < 0)
check('...and never reaches the goal', tradesToGoal(100, 200, 0.5, 10, 1) === null)
check('goal already reached -> 0 trades', tradesToGoal(200, 100, 0.7, 10, 1) === 0)
// All wins at 10% x RR 1: 100 -> 200 takes ceil(ln2 / ln1.1) = 8 trades.
check('100% WR doubles in 8 trades', tradesToGoal(100, 200, 1, 10, 1) === 8)

// Always lose: the daily limit stops the day after 2 losses at 15% / 30%.
const lose = monteCarlo({ start: 100, goal: 200, winRate: 0, riskPct: 15, rr: 1, tradesPerDay: 5, dailyLimitPct: 30, days: 1, paths: 1, rand: () => 0.99 })
check('limit stops the losing day at -27.75%', near(lose.paths[0].series[1], 72.25))
const noLimit = monteCarlo({ start: 100, goal: 200, winRate: 0, riskPct: 15, rr: 1, tradesPerDay: 5, days: 1, paths: 1, rand: () => 0.99 })
check('without the limit all 5 trades lose', near(noLimit.paths[0].series[1], 100 * 0.85 ** 5))

// Always win: reaches the goal and stops there.
const win = monteCarlo({ start: 100, goal: 200, winRate: 1, riskPct: 10, rr: 1, tradesPerDay: 3, days: 10, paths: 3, rand: () => 0 })
check('all-win paths reach the goal on day 3 (8 trades)', win.paths.every((x) => x.reachedDay === 3))
check('series ends (null) after the goal', win.paths[0].series[4] === null)
check('success rate 100%, no drawdown', win.successRate === 1 && win.worstDD === 0)

if (failures) { console.log(`\n${failures} FAILED`); process.exit(1) }
console.log('\nALL PASSED')
