/**
 * Per-trade compounding risk math: every trade risks a fixed % of the CURRENT
 * balance; a win pays that risk times RR, a loss costs it. Pure, zero-dep, so it
 * runs under plain node (test: node src/utils/riskSim.test.mjs).
 *
 * Complements growthForecast.js, which works from whole-day results: this one
 * answers per-trade questions -- how many losses fit under a daily loss limit,
 * what RR does to the trade count, how wide the luck spread is.
 */

/** Expected log-growth per trade. <= 0 means the account does not grow. */
export function growthPerTrade(winRate, riskPct, rr) {
    const r = riskPct / 100
    if (!(r > 0) || r >= 1) return -Infinity
    return winRate * Math.log(1 + r * rr) + (1 - winRate) * Math.log(1 - r)
}

/** Classic expectancy per trade in R (multiples of the amount risked): WR*RR - (1-WR). */
export const expectancyR = (winRate, rr) => winRate * rr - (1 - winRate)

/** Win rate at which this RR breaks even on expectancy: 1 / (1 + RR). */
export const breakEvenWinRate = (rr) => 1 / (1 + rr)

/**
 * Kelly fraction, in % of the balance to risk per trade: WR - (1-WR)/RR. The risk
 * that maximises compounded growth; risking more than twice it shrinks the account
 * even with a positive edge. <= 0 means there is no edge to size.
 */
export const kellyPct = (winRate, rr) => (winRate - (1 - winRate) / rr) * 100

/** Trades needed on the expected path; 0 if already there, null if it never gets there. */
export function tradesToGoal(start, goal, winRate, riskPct, rr) {
    if (!(start > 0) || !(goal > 0)) return null
    if (goal <= start) return 0
    const g = growthPerTrade(winRate, riskPct, rr)
    return g > 0 ? Math.ceil(Math.log(goal / start) / g) : null
}

/** Drawdown % after k losses in a row: 1 - (1 - r)^k. */
export const lossStreakDD = (riskPct, k) => (1 - Math.pow(1 - riskPct / 100, k)) * 100

/** Losses in a row until the balance is down ddPct% (compounded risk never reaches 0). */
export const lossesToDD = (riskPct, ddPct) => (riskPct > 0 && riskPct < 100 ? Math.ceil(Math.log(1 - ddPct / 100) / Math.log(1 - riskPct / 100) - 1e-9) : null)

/** Chance of at least one run of k+ losses somewhere in n trades, each a loss with probability q. */
export function streakChance(n, q, k) {
    if (k <= 0) return 1
    // dp[j] = P(no k-run yet and the current run of losses is j)
    let dp = new Array(k).fill(0); dp[0] = 1
    for (let t = 0; t < n; t++) {
        const nx = new Array(k).fill(0)
        for (let j = 0; j < k; j++) {
            nx[0] += dp[j] * (1 - q)
            if (j + 1 < k) nx[j + 1] += dp[j] * q
        }
        dp = nx
    }
    return 1 - dp.reduce((a, b) => a + b, 0)
}

/** Most losses in a row that stay within the daily limit (0 = one loss already breaks it). */
export function lossesBeforeLimit(riskPct, limitPct) {
    if (!(riskPct > 0) || riskPct >= 100) return 0
    let k = 0
    while (k < 100 && lossStreakDD(riskPct, k + 1) <= limitPct + 1e-9) k++
    return k
}

/**
 * Random win/loss sequences, one balance point per trading day (end of day).
 * The daily limit is measured from the day's opening balance: no trade is taken
 * whose loss would put the day past limitPct. A path stops when it reaches the goal.
 */
export function monteCarlo({
    start, goal, winRate, riskPct, rr, tradesPerDay, dailyLimitPct = null,
    days = 60, paths = 20, rand = Math.random,
}) {
    const r = riskPct / 100
    const perDay = Math.max(1, Math.round(tradesPerDay))
    const out = []
    for (let p = 0; p < paths; p++) {
        let bal = start
        let peak = start
        let maxDD = 0
        let reachedDay = null
        let wins = 0, losses = 0, limitDays = 0
        let run = 0, maxWinRun = 0, maxLossRun = 0   // run > 0 wins in a row, < 0 losses in a row
        const series = [start]
        const log = []   // per day: 'W'/'L' per trade, '!' when the loss limit ended the day
        for (let d = 1; d <= days; d++) {
            if (reachedDay != null) break   // the path ends at the goal; no padding, a long horizon stays light
            const dayOpen = bal
            let day = ''
            for (let t = 0; t < perDay; t++) {
                // Skip a trade whose loss would take the day past the limit (matches lossesBeforeLimit).
                if (dailyLimitPct != null && (dayOpen - bal * (1 - r)) / dayOpen * 100 > dailyLimitPct + 1e-9) { limitDays++; day += '!'; break }
                if (rand() < winRate) {
                    bal *= 1 + r * rr; wins++; day += 'W'
                    run = run > 0 ? run + 1 : 1; maxWinRun = Math.max(maxWinRun, run)
                } else {
                    bal *= 1 - r; losses++; day += 'L'
                    run = run < 0 ? run - 1 : -1; maxLossRun = Math.max(maxLossRun, -run)
                }
                if (bal > peak) peak = bal
                maxDD = Math.max(maxDD, (peak - bal) / peak * 100)
                if (bal >= goal) break
            }
            series.push(bal)
            log.push(day)
            if (bal >= goal) reachedDay = d
        }
        out.push({ id: p, series, log, final: bal, maxDD, reachedDay, wins, losses, limitDays, maxWinRun, maxLossRun })
    }
    // Fastest to the goal first, then the highest balance among those that never got there.
    const ranked = [...out].sort((a, b) => {
        if (a.reachedDay != null && b.reachedDay != null) return a.reachedDay - b.reachedDay
        if (a.reachedDay != null) return -1
        if (b.reachedDay != null) return 1
        return b.final - a.final
    })
    return {
        paths: out,
        best: ranked[0],
        median: ranked[Math.floor(ranked.length / 2)],
        worst: ranked[ranked.length - 1],
        successRate: out.filter((x) => x.reachedDay != null).length / out.length,
        avgDD: out.reduce((s, x) => s + x.maxDD, 0) / out.length,
        worstDD: Math.max(...out.map((x) => x.maxDD)),
    }
}

/**
 * The simulated path that tracks the real balance most closely, and where the
 * real balance stands among all paths. actual[0] is the start, actual[d] the
 * balance after day d. Distance = mean squared log-ratio over the days both
 * have (a path that already hit the goal keeps its last value).
 * Returns null with fewer than 2 actual points.
 */
export function closestPath(paths, actual) {
    const n = actual.length - 1
    if (!(n >= 1) || !paths.length) return null
    const at = (x, d) => x.series[Math.min(d, x.series.length - 1)]
    let best = null, bestErr = Infinity
    for (const x of paths) {
        let err = 0
        for (let d = 1; d <= n; d++) err += Math.log(Math.max(at(x, d), 1e-9) / Math.max(actual[d], 1e-9)) ** 2
        if (err < bestErr) { bestErr = err; best = x }
    }
    const now = actual[n]
    const below = paths.filter((x) => at(x, n) < now).length
    return { path: best, day: n, actual: now, sim: at(best, n), aheadPct: (below / paths.length) * 100 }
}
