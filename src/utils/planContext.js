// What AI Trade Talk may read about the trader's plan: the Per-Trade Plan (targets,
// progress so far) and its Monte Carlo (what the edge says to expect). Plain numbers
// only, so the coach can say how far the day kept to the plan.
import { numOrNull } from './planMath.js'
import { expectancyR, growthPerTrade, tradesToGoal, monteCarlo } from './riskSim.js'

const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100)

/**
 * plan: the active plan (planStore). tracker: usePlanTracker().tracker.value.
 * sim: the plan's saved Monte Carlo profile ({ winRate, tradesPerDay, dailyLimitPct, enforceLimit }).
 */
export function buildPlanContext({ plan, tracker, sim = {}, rand }) {
    if (!plan) return null
    const start = numOrNull(plan.startBalance)
    const goal = numOrNull(plan.goalBalance)
    const targetPct = numOrNull(plan.tradePct)
    const rr = numOrNull(plan.rr) > 0 ? numOrNull(plan.rr) : 1
    const riskPct = targetPct > 0 ? targetPct / rr : null

    const out = {
        plan: {
            name: plan.name, startDate: plan.startDate || null, startBalance: start, goalBalance: goal,
            targetPerTrade: targetPct > 0 ? `${r2(targetPct)}% of balance` : null,
            rr: `1:${r2(rr)}`, riskPerTradePct: r2(riskPct), symbol: plan.symbol || null,
        },
    }
    if (tracker) {
        out.progress = {
            tradesTaken: tracker.tradesTaken, wins: tracker.wins, losses: tracker.losses,
            winRatePct: r2(tracker.winRatePct), balance: r2(tracker.currentBalance),
            progressToGoalPct: r2(tracker.progressToGoalPct), goalReached: !!tracker.goalReached,
            nextTradeTarget: r2(tracker.nextTrade?.targetDollars), tradesLeftAtPlanRate: tracker.tradesLeftAtPlanRate ?? null,
        }
    }
    // Monte Carlo needs a win rate: the one set on the simulator, else the plan's actual.
    const wrPct = numOrNull(sim.winRate) ?? numOrNull(tracker?.winRatePct)
    const base = numOrNull(tracker?.currentBalance) ?? start
    if (wrPct != null && riskPct > 0 && riskPct < 100 && base > 0 && goal > base) {
        const wr = wrPct / 100
        const perDay = numOrNull(sim.tradesPerDay) || 3
        const mc = monteCarlo({
            start: base, goal, winRate: wr, riskPct, rr, tradesPerDay: perDay,
            dailyLimitPct: sim.enforceLimit === false ? null : (numOrNull(sim.dailyLimitPct) ?? 30),
            days: 60, paths: 300, rand,
        })
        out.monteCarlo = {
            from: base === start ? 'start balance' : 'current balance', winRatePct: r2(wrPct), tradesPerDay: perDay,
            expectancyR: r2(expectancyR(wr, rr)),
            expectedGrowthPerTradePct: r2((Math.exp(growthPerTrade(wr, riskPct, rr)) - 1) * 100),
            expectedTradesToGoal: tradesToGoal(base, goal, wr, riskPct, rr),
            chanceToReachGoalIn60DaysPct: r2(mc.successRate * 100),
            medianDaysToGoal: mc.median.reachedDay, avgMaxDrawdownPct: r2(mc.avgDD),
        }
    }
    return out
}
