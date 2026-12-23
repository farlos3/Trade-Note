// Run: node src/utils/riskSim.test.mjs
import { expectancyR, breakEvenWinRate, kellyPct, growthPerTrade, tradesToGoal, lossStreakDD, lossesToDD, streakChance, lossesBeforeLimit, monteCarlo, closestPath } from './riskSim.js'

let failures = 0
const check = (name, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`); if (!cond) failures++ }
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps

// 15% risk: 2 losses = 27.75%, 3 = 38.59% -> 2 losses fit under a 30% limit.
check('2 losses at 15% = 27.75% DD', near(lossStreakDD(15, 2), 27.75))
check('15% risk, 30% limit -> 2 losses', lossesBeforeLimit(15, 30) === 2)
check('40% risk, 30% limit -> 0 losses', lossesBeforeLimit(40, 30) === 0)
check('10% risk, 30% limit -> 3 losses (27.1%)', lossesBeforeLimit(10, 30) === 3)

// Edge: 60% at RR 1 -> +0.2R, break-even 50%, Kelly 20%.
check('expectancy 60% RR1 = +0.2R', near(expectancyR(0.6, 1), 0.2))
check('break-even WR at RR 2 = 33.3%', near(breakEvenWinRate(2), 1 / 3))
check('Kelly 60% RR1 = 20%', near(kellyPct(0.6, 1), 20))
// Positive expectancy, shrinking account: 55% RR1 at 25% risk (over ~2x Kelly 10%).
check('+EV but over-risked does not grow', expectancyR(0.55, 1) > 0 && growthPerTrade(0.55, 25, 1) < 0)
check('...while Kelly risk does grow', growthPerTrade(0.55, 10, 1) > 0)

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
check('limit day counted, 2 losses taken', lose.paths[0].limitDays === 1 && lose.paths[0].losses === 2)
check('without the limit all 5 trades lose', near(noLimit.paths[0].series[1], 100 * 0.85 ** 5))

// Always win: reaches the goal and stops there.
const win = monteCarlo({ start: 100, goal: 200, winRate: 1, riskPct: 10, rr: 1, tradesPerDay: 3, days: 10, paths: 3, rand: () => 0 })
check('all-win paths reach the goal on day 3 (8 trades)', win.paths.every((x) => x.reachedDay === 3))
check('series ends at the goal day', win.paths[0].series.length === 4)
check('8 wins counted', win.paths[0].wins === 8 && win.paths[0].losses === 0)
check('day log: limit day reads LL!', lose.paths[0].log[0] === 'LL!' && lose.paths[0].maxLossRun === 2)
check('day log: WWW, WWW, WW then goal; win run 8', win.paths[0].log.join(',') === 'WWW,WWW,WW' && win.paths[0].maxWinRun === 8)
check('success rate 100%, no drawdown', win.successRate === 1 && win.worstDD === 0)

check('15% risk: 5 losses to -50%', lossesToDD(15, 50) === 5)   // 4 = 47.8%, 5 = 55.6%
check('10% risk: 7 losses to -50%', lossesToDD(10, 50) === 7)   // 0.9^7 = 0.478
check('1 trade, k=1: chance = q', near(streakChance(1, 0.4, 1), 0.4))
check('2 trades, k=2: chance = q^2', near(streakChance(2, 0.4, 2), 0.16))
check('3 trades, k=2: 2q^2 - q^3', near(streakChance(3, 0.4, 2), 2 * 0.16 - 0.064))

if (failures) { console.log(`\n${failures} FAILED`); process.exit(1) }
// Closest path to the real balance
{
    const paths = [{ id: 0, series: [100, 50, 25] }, { id: 1, series: [100, 110, 120] }, { id: 2, series: [100, 200] }]
    const c = closestPath(paths, [100, 108, 125])
    check('closest path tracks the actual balance', c.path.id === 1 && c.day === 2)
    check('ahead of the paths below it (goal path keeps its last value)', Math.abs(c.aheadPct - 200 / 3) < 1e-9)
    check('closest path: needs 2 actual points', closestPath(paths, [100]) === null)
}
console.log('\nALL PASSED')
