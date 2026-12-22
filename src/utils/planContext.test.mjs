import { buildPlanContext } from './planContext.js'
let fail = 0
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) fail++ }

const plan = { name: 'Plan 1', startBalance: '150', goalBalance: '2000', tradeTargetMode: 'pct', tradePct: '15', rr: '1.5', symbol: 'XAUUSD' }
const tracker = { tradesTaken: 3, wins: 2, losses: 1, winRatePct: 66.7, currentBalance: 180, progressToGoalPct: 1.6, nextTrade: { targetDollars: 27 } }
let seed = 1; const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
const c = buildPlanContext({ plan, tracker, sim: { winRate: 60, tradesPerDay: 3 }, rand })
check('risk per trade = target / RR', c.plan.riskPerTradePct === 10 && c.plan.rr === '1:1.5')
check('progress carried', c.progress.balance === 180 && c.progress.nextTradeTarget === 27)
check('Monte Carlo from current balance at the simulator win rate', c.monteCarlo.from === 'current balance' && c.monteCarlo.winRatePct === 60)
check('expectancy 0.6*1.5-0.4 = 0.5R', c.monteCarlo.expectancyR === 0.5)
check('chance is a percentage', c.monteCarlo.chanceToReachGoalIn60DaysPct >= 0 && c.monteCarlo.chanceToReachGoalIn60DaysPct <= 100)
check('small enough for the server cap', JSON.stringify(c).length < 4000)
const noWr = buildPlanContext({ plan, tracker: { ...tracker, winRatePct: null }, sim: {} })
check('no win rate: no Monte Carlo', !noWr.monteCarlo)
console.log(fail ? `\n${fail} FAILED` : '\nALL PASSED'); process.exit(fail ? 1 : 0)
