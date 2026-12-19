<script setup>
/**
 * Per-trade risk simulator (Trading Plan -> Risk Simulator tab): daily loss limit,
 * what RR does to the trade count, and a 200-path Monte Carlo. Defaults come from
 * the trader's own stats (win rate, avg win / avg loss, trades per day); every
 * figure can be overridden to ask "what if". Math lives in utils/riskSim.js.
 */
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import * as echarts from 'echarts'
import axios from 'axios'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc.js'; dayjs.extend(utc)
import timezone from 'dayjs/plugin/timezone.js'; dayjs.extend(timezone)
import { tradesToGoal, growthPerTrade, lossStreakDD, lossesBeforeLimit, monteCarlo } from '../utils/riskSim'
import { fmt, fmtCompact, numOrNull } from '../utils/planMath'
import { activePlan } from '../utils/planStore'
import { activeAccount, useScopedMt5Balance } from '../utils/mt5Accounts'
import { timeZoneTrade } from '../stores/globals'
import { useAuthHeaders } from '../utils/apiAuth'
import { clampFromDate } from '../utils/statsProfile'

/* ---- The trader's own numbers: last STATS_DAYS of trades on the active account ---- */
const STATS_DAYS = 90
const stats = ref(null)
const tradedDays = ref(0)
async function loadStats() {
    try {
        const tz = timeZoneTrade.value || 'UTC'
        const from = clampFromDate(dayjs().subtract(STATS_DAYS, 'day').format('YYYY-MM-DD'),
            (u) => dayjs.unix(u).tz(tz).format('YYYY-MM-DD'))
        const params = { tz, account: activeAccount.value, from, to: dayjs().add(1, 'day').format('YYYY-MM-DD') }
        const res = await axios.get('/api/analysis/behavior', { params, headers: useAuthHeaders() })
        stats.value = res.data.stats || null
        tradedDays.value = (res.data.daily || []).filter((d) => d.trades > 0).length
    } catch {
        stats.value = null   // the simulator still works on typed-in figures
    }
}
onMounted(loadStats)
watch(activeAccount, loadStats)

const currentBalance = computed(() => {
    const mt5 = useScopedMt5Balance()
    return mt5 > 0 ? mt5 : numOrNull(activePlan.value.startBalance)
})
const planGoal = computed(() => numOrNull(activePlan.value.goalBalance))

const STORAGE_KEY = 'tradenote_risk_sim_v1'
const saved = (() => { try { return JSON.parse(localStorage.getItem(STORAGE_KEY)) || {} } catch { return {} } })()

// What the trader's own history says; null when there is not enough of it.
const mine = computed(() => {
    const s = stats.value
    if (!s || !(s.trades > 0)) return null
    return {
        winRate: s.winRate != null ? Math.round(s.winRate * 1000) / 10 : null,
        rr: s.avgWin > 0 && s.avgLoss > 0 ? Math.round((s.avgWin / s.avgLoss) * 100) / 100 : null,
        tradesPerDay: tradedDays.value > 0 ? Math.max(1, Math.round(s.trades / tradedDays.value)) : null,
        trades: s.trades,
    }
})

const p = reactive({
    riskPct: saved.riskPct ?? 10,
    dailyLimitPct: saved.dailyLimitPct ?? 30,
    winRate: null,
    rr: null,
    tradesPerDay: null,
    goal: null,
    enforceLimit: saved.enforceLimit ?? true,
    startMode: saved.startMode === 'custom' ? 'custom' : 'current',   // 'current' | 'custom'
    customStart: saved.customStart ?? null,
})
watch(() => [p.riskPct, p.dailyLimitPct, p.enforceLimit, p.startMode, p.customStart], () => {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({
            riskPct: p.riskPct, dailyLimitPct: p.dailyLimitPct, enforceLimit: p.enforceLimit,
            startMode: p.startMode, customStart: p.customStart,
        }))
    } catch { /* private mode */ }
})

function useMyStats() {
    p.winRate = mine.value?.winRate ?? 60
    p.rr = mine.value?.rr ?? 1
    p.tradesPerDay = mine.value?.tradesPerDay ?? 3
}
function pickCustom() {
    p.startMode = 'custom'
    if (p.customStart == null) p.customStart = currentBalance.value
}

// Fill from the data once it arrives; after that the inputs are the trader's.
watch(mine, (m) => { if (p.winRate == null && m) useMyStats() }, { immediate: true })

const start = computed(() => (p.startMode === 'custom' ? numOrNull(p.customStart) : currentBalance.value))
watch([planGoal, start], () => {
    if (p.goal == null && start.value > 0) p.goal = planGoal.value > 0 ? planGoal.value : Math.round(start.value * 2)
}, { immediate: true })
const ready = computed(() => start.value > 0 && p.goal > 0 && p.winRate != null && p.rr > 0 && p.riskPct > 0 && p.riskPct < 100)
const wr = computed(() => p.winRate / 100)

const safeLosses = computed(() => lossesBeforeLimit(p.riskPct, p.dailyLimitPct))
const limitLevel = computed(() => (safeLosses.value < 2 ? 'bad' : safeLosses.value < p.tradesPerDay ? 'warn' : 'ok'))

const growthPct = computed(() => (Math.exp(growthPerTrade(wr.value, p.riskPct, p.rr)) - 1) * 100)
const expTrades = computed(() => tradesToGoal(start.value, p.goal, wr.value, p.riskPct, p.rr))

const rrRows = computed(() => {
    const list = [1, 1.5, 2]
    if (p.rr > 0 && !list.some((x) => Math.abs(x - p.rr) < 0.005)) list.push(Number(p.rr))
    return list.sort((a, b) => a - b).map((rr) => {
        const t = tradesToGoal(start.value, p.goal, wr.value, p.riskPct, rr)
        return {
            rr,
            mine: Math.abs(rr - p.rr) < 0.005,
            growth: (Math.exp(growthPerTrade(wr.value, p.riskPct, rr)) - 1) * 100,
            trades: t,
            days: t != null ? Math.ceil(t / p.tradesPerDay) : null,
        }
    })
})

/* ---- Monte Carlo ---- */
const DAYS = 60
const PATHS = 200   // stats come from all of them; 20 paths alone swung the reach-goal % by +-15
const DRAWN = 20    // grey sample lines on the chart; more is just noise
const mc = ref(null)
function run() {
    if (!ready.value) { mc.value = null; return }
    mc.value = monteCarlo({
        start: start.value, goal: p.goal, winRate: wr.value, riskPct: p.riskPct, rr: p.rr,
        tradesPerDay: p.tradesPerDay, dailyLimitPct: p.enforceLimit ? p.dailyLimitPct : null,
        days: DAYS, paths: PATHS,
    })
}
watch(() => [start.value, p.goal, p.winRate, p.riskPct, p.rr, p.tradesPerDay, p.dailyLimitPct, p.enforceLimit], run, { immediate: true })
const dayLabel = (x) => (x.reachedDay != null ? `${x.reachedDay}d` : 'not reached')

const chartEl = ref(null)
let chart = null
const INK_MUTED = 'rgba(237,240,247,0.55)'
function render() {
    if (!chartEl.value || !mc.value) return
    // The chart div sits under v-if, so it can be a new element since the last render.
    if (chart && chart.getDom() !== chartEl.value) { chart.dispose(); chart = null }
    if (!chart) chart = echarts.init(chartEl.value)
    const { paths, best, median, worst } = mc.value
    const hi = new Map([[best.id, ['#00CA73', 'Best']], [median.id, ['#2f9bff', 'Median']], [worst.id, ['#F6465D', 'Worst']]])
    const series = paths
        .filter((x) => x.id < DRAWN || hi.has(x.id))
        .sort((a, b) => (hi.has(a.id) ? 1 : 0) - (hi.has(b.id) ? 1 : 0)) // highlighted paths drawn last, on top
        .map((x) => {
            const h = hi.get(x.id)
            return {
                type: 'line', name: h ? `${h[1]} (${dayLabel(x)})` : `Path ${x.id + 1}`,
                data: x.series, showSymbol: false, connectNulls: false, silent: !h,
                lineStyle: { width: h ? 2.4 : 1, color: h ? h[0] : 'rgba(148,163,184,0.25)' },
                itemStyle: { color: h ? h[0] : 'rgba(148,163,184,0.25)' },
            }
        })
    series.push({
        type: 'line', name: 'Goal', data: [], silent: true,
        markLine: {
            silent: true, symbol: 'none',
            lineStyle: { color: 'rgba(237,240,247,0.5)', type: 'dashed' },
            label: { color: INK_MUTED, fontSize: 10, formatter: `Goal ${fmtCompact(p.goal, 0)}` },
            data: [{ yAxis: p.goal }],
        },
    })
    chart.setOption({
        backgroundColor: 'transparent',
        grid: { left: 56, right: 16, top: 16, bottom: 32 },
        tooltip: {
            trigger: 'axis', backgroundColor: 'rgba(20,22,28,0.95)', borderColor: 'rgba(255,255,255,0.1)',
            textStyle: { color: 'rgba(237,240,247,0.92)', fontSize: 12 },
            formatter: (items) => {
                const rows = items.filter((i) => i.value != null && !i.seriesName.startsWith('Path'))
                return [`Day ${items[0]?.axisValue}`, ...rows.map((i) => `${i.marker}${i.seriesName}: ${fmt(i.value)}`)].join('<br/>')
            },
        },
        xAxis: { type: 'category', data: Array.from({ length: DAYS + 1 }, (_, i) => i), axisLabel: { color: INK_MUTED, fontSize: 10 }, name: 'trading days', nameLocation: 'middle', nameGap: 22, nameTextStyle: { color: INK_MUTED, fontSize: 10 } },
        yAxis: { type: 'value', scale: true, splitLine: { lineStyle: { color: 'rgba(255,255,255,0.06)' } }, axisLabel: { color: INK_MUTED, fontSize: 10, formatter: (v) => fmtCompact(v, 0) } },
        series,
    }, true)
}
watch(mc, () => nextTick(render))
const onResize = () => chart && chart.resize()
onMounted(() => { window.addEventListener('resize', onResize); nextTick(render) })
onBeforeUnmount(() => { window.removeEventListener('resize', onResize); if (chart) chart.dispose(); chart = null })
</script>

<template>
    <div class="rsCard">
        <div class="rsHead">
            <span class="rsTitle">Risk Simulator (per trade)</span>
            <span class="txt-small text-muted">
                <template v-if="mine">Defaults from your {{ mine.trades }} trades in the last {{ STATS_DAYS }} days</template>
                <template v-else>No trades in this period — enter your own figures</template>
            </span>
        </div>

        <div class="rsInputs mt-3">
            <div>
                <label class="rsLabel">Start balance</label>
                <div class="rsSeg mb-1" role="group" aria-label="Start balance">
                    <button type="button" :class="{ active: p.startMode === 'current' }" v-on:click="p.startMode = 'current'">Current</button>
                    <button type="button" :class="{ active: p.startMode === 'custom' }" v-on:click="pickCustom">Custom</button>
                </div>
                <input v-if="p.startMode === 'custom'" type="number" min="1" step="10" class="form-control form-control-sm" v-model.number="p.customStart" />
                <div v-else class="rsStatic">{{ currentBalance > 0 ? fmt(currentBalance) : '—' }}</div>
            </div>
            <div>
                <label class="rsLabel">Risk % / trade</label>
                <input type="number" min="0.1" max="99" step="0.5" class="form-control form-control-sm" v-model.number="p.riskPct" />
            </div>
            <div>
                <label class="rsLabel">Win rate %</label>
                <input type="number" min="0" max="100" step="1" class="form-control form-control-sm" v-model.number="p.winRate" />
            </div>
            <div>
                <label class="rsLabel">RR (1 : x)</label>
                <input type="number" min="0.1" step="0.1" class="form-control form-control-sm" v-model.number="p.rr" />
            </div>
            <div>
                <label class="rsLabel">Trades / day</label>
                <input type="number" min="1" max="50" step="1" class="form-control form-control-sm" v-model.number="p.tradesPerDay" />
            </div>
            <div>
                <label class="rsLabel">Daily loss limit %</label>
                <input type="number" min="1" max="100" step="1" class="form-control form-control-sm" v-model.number="p.dailyLimitPct" />
            </div>
            <div>
                <label class="rsLabel">Goal balance</label>
                <input type="number" min="1" step="10" class="form-control form-control-sm" v-model.number="p.goal" />
            </div>
        </div>
        <div class="txt-small text-muted mt-2" v-if="mine">
            <button type="button" class="rsLink" v-on:click="useMyStats">Reset win rate, RR and trades/day to my stats</button>
        </div>

        <template v-if="ready">
            <div class="rsTiles mt-3">
                <div :class="['rsTile', limitLevel]">
                    <div class="rsTileLabel">Daily loss limit {{ p.dailyLimitPct }}%</div>
                    <div class="rsTileValue">
                        {{ safeLosses > 0 ? `${safeLosses} loss${safeLosses > 1 ? 'es' : ''} / day` : 'One loss breaks it' }}
                    </div>
                    <div class="rsTileSub">2 in a row −{{ fmt(lossStreakDD(p.riskPct, 2), 1) }}% · 3 in a row −{{ fmt(lossStreakDD(p.riskPct, 3), 1) }}%</div>
                </div>
                <div class="rsTile">
                    <div class="rsTileLabel">Expected growth / trade</div>
                    <div :class="['rsTileValue', growthPct > 0 ? 'greenTrade' : 'redTrade']">{{ growthPct >= 0 ? '+' : '' }}{{ fmt(growthPct, 2) }}%</div>
                    <div class="rsTileSub">compounded, after losses</div>
                </div>
                <div class="rsTile">
                    <div class="rsTileLabel">To goal (expected)</div>
                    <div class="rsTileValue">{{ expTrades == null ? 'Never' : expTrades === 0 ? 'Reached' : `${expTrades} trades` }}</div>
                    <div class="rsTileSub">
                        <template v-if="expTrades > 0">~{{ Math.ceil(expTrades / p.tradesPerDay) }} trading days at {{ p.tradesPerDay }}/day</template>
                        <template v-else-if="expTrades == null">raise win rate or RR, or lower risk</template>
                    </div>
                </div>
                <div class="rsTile" v-if="mc">
                    <div class="rsTileLabel">Monte Carlo ({{ PATHS }} paths, {{ DAYS }}d)</div>
                    <div class="rsTileValue">{{ fmt(mc.successRate * 100, 0) }}% reach goal</div>
                    <div class="rsTileSub">avg max DD −{{ fmt(mc.avgDD, 1) }}% · worst −{{ fmt(mc.worstDD, 1) }}%</div>
                </div>
            </div>

            <div class="rsSub mt-3">
                <div class="rsSubTitle">RR vs trades to goal <span class="text-muted">(win rate {{ p.winRate }}%, risk {{ p.riskPct }}%)</span></div>
                <table class="rsTable">
                    <thead><tr><th>RR</th><th>Growth / trade</th><th>Trades</th><th>Trading days</th></tr></thead>
                    <tbody>
                        <tr v-for="row in rrRows" :key="row.rr" :class="{ mine: row.mine }">
                            <td>1 : {{ fmt(row.rr, 2) }}<span v-if="row.mine" class="text-muted"> (yours)</span></td>
                            <td :class="row.growth > 0 ? 'greenTrade' : 'redTrade'">{{ row.growth >= 0 ? '+' : '' }}{{ fmt(row.growth, 2) }}%</td>
                            <td>{{ row.trades == null ? 'never' : row.trades }}</td>
                            <td>{{ row.days == null ? '—' : `~${row.days}` }}</td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <div class="rsSub mt-3" v-if="mc">
                <div class="rsChartHead">
                    <div class="rsSubTitle">
                        Monte Carlo: Best {{ dayLabel(mc.best) }} · Median {{ dayLabel(mc.median) }} · Worst {{ dayLabel(mc.worst) }}
                    </div>
                    <div class="d-flex align-items-center gap-3">
                        <label class="txt-small d-flex align-items-center gap-1 mb-0">
                            <input type="checkbox" v-model="p.enforceLimit" /> Stop for the day at the loss limit
                        </label>
                        <button type="button" class="rsBtn" v-on:click="run">Re-run</button>
                    </div>
                </div>
                <div ref="chartEl" class="rsChart"></div>
                <p class="txt-small text-muted mb-0">
                    {{ PATHS }} random win/loss sequences ({{ DRAWN }} shown in grey); each at your win rate, compounding {{ p.riskPct }}% of the balance per trade,
                    {{ p.tradesPerDay }} trades a day; one point per trading day. A path stops once it reaches the goal.
                </p>
            </div>
        </template>
        <p v-else class="txt-small text-muted mt-3 mb-0">Need a balance, a goal, a win rate, an RR and a risk between 0 and 100%.</p>
    </div>
</template>

<style scoped>
.rsCard {
    border: 1px solid rgba(255, 255, 255, 0.06);
    background-color: rgba(255, 255, 255, 0.03);
    border-radius: 0.6rem;
    padding: 0.9rem 1rem;
}
.rsHead, .rsChartHead {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
}
.rsTitle { font-weight: 700; }
.rsInputs {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
    gap: 0.75rem;
}
.rsLabel, .rsTileLabel {
    font-size: 0.70rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    opacity: 0.6;
    margin-bottom: 0.2rem;
    display: block;
}
.rsTiles {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
    gap: 0.75rem;
}
.rsTile {
    background-color: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 0.6rem;
    padding: 0.75rem 0.9rem;
}
.rsTile.ok { border-color: rgba(0, 202, 115, 0.35); }
.rsTile.warn { border-color: rgba(245, 158, 11, 0.45); }
.rsTile.bad { border-color: rgba(246, 70, 93, 0.5); background-color: rgba(246, 70, 93, 0.06); }
.rsTileValue {
    font-size: 1.2rem;
    font-weight: 700;
    margin-top: 0.15rem;
    font-variant-numeric: tabular-nums;
}
.rsTileSub { font-size: 0.72rem; opacity: 0.65; margin-top: 0.1rem; }
.rsSub {
    border: 1px solid rgba(255, 255, 255, 0.06);
    background-color: rgba(255, 255, 255, 0.02);
    border-radius: 0.5rem;
    padding: 0.75rem 0.9rem;
}
.rsSubTitle { font-weight: 600; font-size: 0.85rem; margin-bottom: 0.5rem; }
.rsTable { width: 100%; font-size: 0.82rem; font-variant-numeric: tabular-nums; }
.rsTable th { font-weight: 500; opacity: 0.6; padding: 0.3rem 0.4rem; text-align: right; }
.rsTable td { padding: 0.3rem 0.4rem; text-align: right; border-top: 1px solid rgba(255, 255, 255, 0.05); }
.rsTable th:first-child, .rsTable td:first-child { text-align: left; }
.rsTable tr.mine td { background: rgba(47, 155, 255, 0.08); }
.rsChart { width: 100%; height: clamp(280px, 42vh, 420px); }
.rsBtn, .rsLink {
    border: 0;
    background: rgba(47, 155, 255, 0.18);
    color: #2f9bff;
    font-size: 0.75rem;
    font-weight: 600;
    padding: 0.25rem 0.7rem;
    border-radius: 0.3rem;
    cursor: pointer;
}
.rsLink { background: transparent; padding: 0; text-decoration: underline; }
.rsSeg { display: inline-flex; gap: 2px; padding: 2px; border-radius: 0.4rem; background: rgba(255, 255, 255, 0.04); }
.rsSeg button {
    border: 0; background: transparent; color: var(--white-60); font-size: 0.72rem; font-weight: 600;
    padding: 0.15rem 0.55rem; border-radius: 0.3rem; cursor: pointer;
}
.rsSeg button.active { background: rgba(47, 155, 255, 0.18); color: #2f9bff; }
.rsStatic { font-size: 0.9rem; font-weight: 600; padding-top: 0.2rem; font-variant-numeric: tabular-nums; }
</style>
