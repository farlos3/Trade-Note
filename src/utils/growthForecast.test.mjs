// Run: node src/utils/growthForecast.test.mjs
import { analyzeDailyResults, buildGrowthForecast } from './growthForecast.js'

let failures = 0
const check = (name, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`); if (!cond) failures++ }

// The 7D case that drew a +28%/day line to 6e24: four days, one of them -68% on a tiny balance.
const daily = [
    { date: '2026-11-26', net: -25.5 }, { date: '2026-11-27', net: -11.46 },
    { date: '2026-12-01', net: 80.79 }, { date: '2026-12-02', net: 41.08 },
]
const opening = new Map([['2026-11-26', 37.3], ['2026-11-27', 222.2], ['2026-12-01', 100.33], ['2026-12-02', 181.12]])
const summary = analyzeDailyResults(daily, opening, 222.2)
check('4 days: recent pace = all days, not the last 3', summary.recentCount === 4 && summary.recentGeoMeanPct === summary.geoMeanPct)
const tenDays = analyzeDailyResults(Array.from({ length: 12 }, (_, i) => ({ date: `2026-10-${String(i + 1).padStart(2, '0')}`, net: i })), null, 100)
check('12 days: recent window is 6 of them', tenDays.recentCount === 6)
const inBand = (f) => f.expectedEquity.every((v, t) => v >= f.p10Equity[t] && v <= f.p90Equity[t])

for (const mode of ['compound', 'linear']) {
    for (const paceBasis of ['mean', 'recent']) {
        const f = buildGrowthForecast({ summary, currentBalance: 222.2, horizonMonths: 12, mode, paceBasis, anchorDate: '2026-12-02' })
        check(`${mode}/${paceBasis}: forecast line inside its P10-P90 band`, inBand(f))
        check(`${mode}/${paceBasis}: no balance below 0`, Math.min(...f.p10Equity) >= 0)
        check(`${mode}/${paceBasis}: drawdown at most 100%`, f.maxDrawdownP90Pct <= 100)
    }
}
// Without a known balance the fixed-$ mode is plain P&L and may go negative.
const noBal = buildGrowthForecast({ summary, currentBalance: 0, horizonMonths: 3, mode: 'linear', anchorDate: '2026-12-02' })
check('no balance: P&L-only forecast may go negative', Math.min(...noBal.p10Equity) < 0)

console.log(failures ? `${failures} FAILED` : 'ALL PASSED')
process.exit(failures ? 1 : 0)
