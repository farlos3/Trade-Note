<script setup>
/**
 * Monte Carlo simulation, shown under the Per-Trade Plan (Trading Plan page): daily loss limit,
 * what RR does to the trade count, and a 1,000-path Monte Carlo. Defaults come from
 * the trader's own stats (win rate, avg win / avg loss, trades per day); every
 * figure can be overridden to ask "what if". Math lives in utils/riskSim.js.
 */
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import * as echarts from 'echarts'
import axios from 'axios'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc.js'; dayjs.extend(utc)
import timezone from 'dayjs/plugin/timezone.js'; dayjs.extend(timezone)
import { expectancyR, breakEvenWinRate, kellyPct, tradesToGoal, growthPerTrade, lossStreakDD, lossesBeforeLimit, monteCarlo, closestPath } from '../utils/riskSim'
import { fmt, fmtCompact, numOrNull } from '../utils/planMath'
import LossStreakTable from './LossStreakTable.vue'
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

const props = defineProps({
    // The plan's % gain per winning trade (risk x RR): the simulator's risk follows it.
    planPct: { type: Number, default: null },
    // The trader's real balance at the end of each trading day since the plan started
    // (index 0 = start). Drawn over the random paths when the start balance is the plan's.
    actual: { type: Array, default: () => [] },
    // The same days with each real trade's P/L and opening balance: [{ date, nets: [..], opens: [..], close }].
    actualDays: { type: Array, default: () => [] },
})

const planStart = computed(() => numOrNull(activePlan.value.startBalance))
const currentBalance = computed(() => {
    const mt5 = useScopedMt5Balance()
    return mt5 > 0 ? mt5 : numOrNull(activePlan.value.startBalance)
})
const planGoal = computed(() => numOrNull(activePlan.value.goalBalance))
// Locked to the Per-Trade Plan while it has a % target: RR is the plan's, risk = target % / RR
// (a loss costs target / RR), and the goal is the plan's goal.
const planRr = computed(() => (numOrNull(activePlan.value.rr) > 0 ? numOrNull(activePlan.value.rr) : 1))
const planRisk = computed(() => {
    const r = props.planPct > 0 ? Math.round((props.planPct / planRr.value) * 100) / 100 : null
    return r > 0 && r < 100 ? r : null
})
const planLinked = computed(() => planRisk.value != null)

// One saved profile per plan: switching plans switches the inputs.
const STORAGE_KEY = 'tradenote_risk_sim_v1'
const storageKey = computed(() => `${STORAGE_KEY}:${activePlan.value.id}`)
function loadSaved(key) {
    try {
        // A plan with no profile yet starts from the old single (pre-profile) entry.
        return JSON.parse(localStorage.getItem(key) ?? localStorage.getItem(STORAGE_KEY)) || {}
    } catch { return {} }
}
function fromSaved(saved) {
    return {
        riskPct: saved.riskPct ?? 10,
        dailyLimitPct: saved.dailyLimitPct ?? 30,
        // null = not set yet: filled from the trader's stats / plan goal below
        winRate: saved.winRate ?? null,
        rr: saved.rr ?? null,
        tradesPerDay: saved.tradesPerDay ?? null,
        goal: saved.goal ?? null,
        enforceLimit: saved.enforceLimit ?? true,
        days: [60, 120, 250, 1000].includes(saved.days) ? saved.days : 60,   // horizon of the simulation, trading days
        startMode: ['plan', 'current', 'custom'].includes(saved.startMode) ? saved.startMode : 'plan',
        customStart: saved.customStart ?? null,
        followPlan: saved.followPlan ?? true,   // off = risk, RR and goal are the trader's own
    }
}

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

const p = reactive(fromSaved(loadSaved(storageKey.value)))
const locked = computed(() => planLinked.value && p.followPlan)
// Keep the locked inputs on the plan's numbers.
function syncPlan() {
    if (!locked.value) return
    p.riskPct = planRisk.value
    p.rr = planRr.value
    if (planGoal.value > 0) p.goal = planGoal.value
}
syncPlan()
watch([planRisk, planRr, planGoal, () => p.followPlan], syncPlan)
watch(storageKey, (k) => { Object.assign(p, fromSaved(loadSaved(k))); syncPlan() })
// Every input is kept, so leaving the page does not reset it.
watch(p, () => {
    try { localStorage.setItem(storageKey.value, JSON.stringify({ ...p })) } catch { /* private mode */ }
}, { deep: true })

function useMyStats() {
    p.winRate = mine.value?.winRate ?? 60
    if (!locked.value) p.rr = mine.value?.rr ?? 1
    p.tradesPerDay = mine.value?.tradesPerDay ?? 3
}
function pickCustom() {
    p.startMode = 'custom'
    if (p.customStart == null) p.customStart = currentBalance.value
}

// Fill from the data once it arrives; after that the inputs are the trader's.
watch(mine, (m) => {
    if (p.winRate != null || !m) return
    useMyStats()
}, { immediate: true })

const start = computed(() => (
    p.startMode === 'custom' ? numOrNull(p.customStart)
        : p.startMode === 'plan' ? planStart.value
            : currentBalance.value))
watch([planGoal, start], () => {
    if (p.goal == null && start.value > 0) p.goal = planGoal.value > 0 ? planGoal.value : Math.round(start.value * 2)
}, { immediate: true })
const ready = computed(() => start.value > 0 && p.goal > 0 && p.winRate != null && p.rr > 0 && p.riskPct > 0 && p.riskPct < 100)
const wr = computed(() => p.winRate / 100)

const safeLosses = computed(() => lossesBeforeLimit(p.riskPct, p.dailyLimitPct))
const limitLevel = computed(() => (safeLosses.value < 2 ? 'bad' : safeLosses.value < p.tradesPerDay ? 'warn' : 'ok'))

/* ---- Edge: plain expectancy vs what compounding at this risk actually keeps ---- */
const edge = computed(() => {
    const e = expectancyR(wr.value, p.rr)
    const k = kellyPct(wr.value, p.rr)
    return {
        r: e,
        pct: e * p.riskPct,                 // % of balance per trade, before compounding
        beWr: breakEvenWinRate(p.rr) * 100,
        wrMargin: p.winRate - breakEvenWinRate(p.rr) * 100,
        kelly: k,
        // Positive edge thrown away by sizing: EV > 0 but the compounded path shrinks.
        overRisked: e > 0 && growthPerTrade(wr.value, p.riskPct, p.rr) <= 0,
        riskVsKelly: k > 0 ? p.riskPct / k : null,
    }
})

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
            ev: expectancyR(wr.value, rr),
            beWr: breakEvenWinRate(rr) * 100,
            kelly: kellyPct(wr.value, rr),
            growth: (Math.exp(growthPerTrade(wr.value, p.riskPct, rr)) - 1) * 100,
            trades: t,
            days: t != null ? Math.ceil(t / p.tradesPerDay) : null,
        }
    })
})

/* ---- Monte Carlo ---- */
const HORIZONS = [60, 120, 250, 1000]   // 1000 = run until every path reaches the goal (cap)
const horizonLabel = (d) => (d === 1000 ? 'All to goal' : `${d}d`)
const expanded = ref(false)   // chart blown up to the whole screen
const PATHS = 10000  // all count toward the stats; 20 paths alone swung the reach-goal % by +-15
const DRAWN = 1000   // lines on the chart: every 10th path plus Best/Median/Worst (10k lines lag the hover)
const mc = ref(null)
const hoverId = ref(null)    // path under the mouse
const detailId = ref(null)   // path clicked: shown day by day in a popup
const shownPath = computed(() => {
    if (!mc.value) return null
    const id = hoverId.value
    return (id != null && mc.value.paths[id]) || mc.value.median
})
// Day-by-day story of the path in the panel: why it got there fast, or never did.
const pathDays = computed(() => {
    const x = detailPath.value
    if (!x?.log) return []
    return x.log.map((t, i) => {
        const open = x.series[i], close = x.series[i + 1]
        const trades = t.replace('!', '').split('')
        // Replay the day trade by trade: a win adds risk x RR of the balance, a loss takes the risk.
        let b = open
        const amounts = trades.map((w) => { const a = w === 'W' ? b * (p.riskPct / 100) * p.rr : -b * (p.riskPct / 100); b += a; return a })
        return { day: i + 1, trades, amounts, stopped: t.endsWith('!'), open, close, pnl: close - open, pct: (close / open - 1) * 100, goal: x.reachedDay === i + 1 }
    })
})
const pathWhy = computed(() => {
    const x = detailPath.value
    if (!x?.log) return null
    const all = x.log.join('').replace(/!/g, '')
    const first = all.slice(0, 10)
    return {
        firstN: first.length, firstWins: (first.match(/W/g) || []).length,
        wr: all.length ? (x.wins / all.length) * 100 : 0,
        maxWinRun: x.maxWinRun, maxLossRun: x.maxLossRun,
    }
})
const detailPath = computed(() => (detailId.value != null && mc.value?.paths[detailId.value]) || null)
function openPath(path) { detailId.value = path ? path.id : null }
const onKey = (e) => { if (e.key !== 'Escape') return; if (detailId.value != null) detailId.value = null; else expanded.value = false }
// The simulated path nearest to what really happened (plan start only, like the Actual line).
const closest = computed(() => (mc.value && p.startMode === 'plan' && props.actual.length > 1
    ? closestPath(mc.value.paths, props.actual.slice(0, p.days + 1)) : null))
// One real trade against the plan: risk = opening x risk %, a win should make risk x RR.
// over = how much a loss went past the planned risk (management broke the SL).
function judge(net, open) {
    const risk = open > 0 ? open * (p.riskPct / 100) : null
    const over = risk && net < -risk * 1.02 ? -net - risk : 0
    return { net, risk, over, target: risk ? risk * p.rr : null }
}
// Opened the closest path: compare it day by day with the real trades.
const compareRows = computed(() => {
    const x = detailPath.value
    if (!x || x.id !== closest.value?.path.id || !props.actualDays.length) return null
    const sim = pathDays.value
    const n = Math.max(sim.length, Math.min(props.actualDays.length, p.days))
    let realOpen = props.actual[0]
    return Array.from({ length: n }, (_, i) => {
        const r = props.actualDays[i] || null
        const s = sim[i] || null
        const row = { day: i + 1, real: null, sim: s }
        if (r) {
            row.real = { date: r.date, trades: r.nets.map((net, k) => judge(net, r.opens?.[k])), pnl: r.close - realOpen, close: r.close }
            realOpen = r.close
        }
        row.gap = r && s ? r.close - s.close : null
        return row
    })
})
const compareSum = computed(() => {
    if (!compareRows.value) return null
    const nets = props.actualDays.flatMap((d) => d.nets)
    const w = nets.filter((v) => v > 0).length
    const judged = compareRows.value.flatMap((d) => d.real?.trades || [])
    const overs = judged.filter((t) => t.over > 0)
    const days = props.actualDays.length
    const sim = pathDays.value.slice(0, days).flatMap((d) => d.trades)
    const sw = sim.filter((t) => t === 'W').length
    return { days, overN: overs.length, overSum: overs.reduce((a, t) => a + t.over, 0),
        real: { n: nets.length, w, wr: nets.length ? (w / nets.length) * 100 : 0 }, sim: { n: sim.length, w: sw, wr: sim.length ? (sw / sim.length) * 100 : 0 } }
})
const pathRole = (x) => (!mc.value ? '' : x.id === mc.value.best.id ? 'Best' : x.id === mc.value.median.id ? 'Median' : x.id === mc.value.worst.id ? 'Worst'
    : x.id === closest.value?.path.id ? 'Closest to actual' : '')
function run() {
    if (!ready.value) { mc.value = null; return }
    hoverId.value = null
    detailId.value = null
    mc.value = monteCarlo({
        start: start.value, goal: p.goal, winRate: wr.value, riskPct: p.riskPct, rr: p.rr,
        tradesPerDay: p.tradesPerDay, dailyLimitPct: p.enforceLimit ? p.dailyLimitPct : null,
        days: p.days, paths: PATHS,
    })
}
watch(() => [start.value, p.goal, p.winRate, p.riskPct, p.rr, p.tradesPerDay, p.dailyLimitPct, p.enforceLimit, p.days], run, { immediate: true })
const dayLabel = (x) => (x.reachedDay != null ? `${x.reachedDay}d` : 'not reached')

const chartEl = ref(null)
let chart = null
const mouse = ref(null)   // { x, y, day } under the cursor
// Own tooltip, not ECharts': line hover (triggerLineEvent) gives no item tooltip, and an
// axis tooltip marks a point on all 1,000 lines.
const tip = computed(() => {
    const x = hoverId.value != null && mc.value?.paths[hoverId.value]
    if (!x || !mouse.value) return null
    let day = Math.min(Math.max(0, Math.round(mouse.value.day)), x.series.length - 1)
    while (day > 0 && x.series[day] == null) day--   // past the goal day: last point
    const val = x.series[day], pl = val - start.value
    return { x, day, val, pl, pct: (pl / start.value) * 100, role: pathRole(x), left: mouse.value.x, top: mouse.value.y }
})
const INK_MUTED = 'rgba(237,240,247,0.55)'
const GREY = 'rgba(148,163,184,0.08)'   // faint: 1,000 overlapping lines read as a density cloud
let seriesPathIds = []   // series index -> path id; line events (triggerLineEvent) carry no seriesId
const idOf = (e) => seriesPathIds[e.seriesIndex] ?? null
function render() {
    if (!chartEl.value || !mc.value) return
    // The chart div sits under v-if, so it can be a new element since the last render.
    if (chart && chart.getDom() !== chartEl.value) { chart.dispose(); chart = null }
    if (!chart) {
        chart = echarts.init(chartEl.value)
        chart.on('mouseover', (e) => {  const id = idOf(e); if (id != null) hoverId.value = id })
        chart.on('mouseout', () => {  hoverId.value = null })
        chart.on('click', (e) => { const id = idOf(e); if (id != null) detailId.value = id })
        // Line hover (triggerLineEvent) carries no dataIndex, so read the day from the mouse x.
        chart.getZr().on('mousemove', (e) => {
            const d = chart.convertFromPixel({ gridIndex: 0 }, [e.offsetX, e.offsetY])
            mouse.value = { x: e.offsetX, y: e.offsetY, day: Array.isArray(d) ? d[0] : d }
        })
        chart.getZr().on('globalout', () => { mouse.value = null })
    }
    const { paths, best, median, worst } = mc.value
    // Stop the x axis where the last path ends, so a long horizon all reached early is not blank space.
    const axisDays = Math.min(p.days, Math.max(...paths.map((x) => x.reachedDay ?? p.days), props.actual.length - 1) + 2)
    const hi = new Map([[best.id, ['#00CA73', 'Best']], [median.id, ['#2f9bff', 'Median']], [worst.id, ['#F6465D', 'Worst']]])
    if (closest.value && !hi.has(closest.value.path.id)) hi.set(closest.value.path.id, ['#ff9f43', 'Closest to actual'])
    const step = Math.max(1, Math.round(paths.length / DRAWN))
    const ordered = paths.filter((x) => x.id % step === 0 || hi.has(x.id)).sort((a, b) => (hi.has(a.id) ? 1 : 0) - (hi.has(b.id) ? 1 : 0)) // highlighted paths drawn last, on top
    seriesPathIds = ordered.map((x) => x.id)
    const series = ordered
        .map((x) => {
            const h = hi.get(x.id)
            return {
                type: 'line', name: h ? `${h[1]} (${dayLabel(x)})` : `Path ${x.id + 1}`,
                id: `p${x.id}`, data: x.series, showSymbol: false, connectNulls: false, triggerLineEvent: true,
                lineStyle: { width: h ? 2.4 : 1, color: h ? h[0] : GREY },
                itemStyle: { color: h ? h[0] : GREY },
                emphasis: { focus: 'self', blurScope: 'coordinateSystem', lineStyle: { width: 2.4, color: h ? h[0] : '#f5c542' } },
            }
        })
    // What actually happened, day by day, on the same axes (only from the plan's own start).
    if (props.actual.length > 1 && p.startMode === 'plan') {
        series.push({
            type: 'line', name: 'Actual', data: props.actual.slice(0, p.days + 1), showSymbol: true, symbolSize: 5, silent: true, z: 10,
            lineStyle: { width: 3, color: '#ffffff' }, itemStyle: { color: '#ffffff' },
        })
    }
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
        animation: false,   // 1,000 lines
        grid: { left: 56, right: 16, top: 16, bottom: 32 },
        xAxis: { type: 'category', data: Array.from({ length: axisDays + 1 }, (_, i) => i), axisLabel: { color: INK_MUTED, fontSize: 10 }, name: 'trading days', nameLocation: 'middle', nameGap: 22, nameTextStyle: { color: INK_MUTED, fontSize: 10 } },
        yAxis: { type: 'value', scale: true, splitLine: { lineStyle: { color: 'rgba(255,255,255,0.06)' } }, axisLabel: { color: INK_MUTED, fontSize: 10, formatter: (v) => fmtCompact(v, 0) } },
        series,
    }, true)
}
watch([mc, () => props.actual], () => nextTick(render))
watch(expanded, () => nextTick(() => chart && chart.resize()))
const onResize = () => chart && chart.resize()
onMounted(() => { window.addEventListener('resize', onResize); window.addEventListener('keydown', onKey); nextTick(render) })
onBeforeUnmount(() => { window.removeEventListener('resize', onResize); window.removeEventListener('keydown', onKey); if (chart) chart.dispose(); chart = null })
</script>

<template>
    <div class="rsCard">
        <div class="rsHead">
            <span class="rsTitle">Monte Carlo Simulation</span>
            <span class="txt-small text-muted">
                <template v-if="mine">Defaults from your {{ mine.trades }} trades in the last {{ STATS_DAYS }} days</template>
                <template v-else>No trades in this period — enter your own figures</template>
            </span>
        </div>

        <div class="rsInputs mt-3">
            <div class="rsStartCell">
                <label class="rsLabel">Start balance</label>
                <div class="form-control form-control-sm rsStartBox">
                    <input v-if="p.startMode === 'custom'" type="number" min="1" step="10" class="rsStartInput" aria-label="Custom start balance" v-model.number="p.customStart" />
                    <span v-else class="rsStartVal">{{ start > 0 ? fmt(start) : '—' }}</span>
                    <div class="rsSeg" role="group" aria-label="Start balance">
                        <button type="button" :class="{ active: p.startMode === 'plan' }" v-on:click="p.startMode = 'plan'">Plan</button>
                        <button type="button" :class="{ active: p.startMode === 'current' }" v-on:click="p.startMode = 'current'">Current</button>
                        <button type="button" :class="{ active: p.startMode === 'custom' }" v-on:click="pickCustom">Custom</button>
                    </div>
                </div>
            </div>
            <div>
                <label class="rsLabel">Risk % / trade</label>
                <input type="number" min="0.1" max="99" step="0.5" class="form-control form-control-sm" v-model.number="p.riskPct" :disabled="locked" :title="locked ? 'Plan target ÷ RR' : ''" />
            </div>
            <div>
                <label class="rsLabel">Win rate %</label>
                <input type="number" min="0" max="100" step="1" class="form-control form-control-sm" v-model.number="p.winRate" />
            </div>
            <div>
                <label class="rsLabel">RR (1 : x)</label>
                <input type="number" min="0.1" step="0.1" class="form-control form-control-sm" v-model.number="p.rr" :disabled="locked" :title="locked ? 'The plan\'s RR' : ''" />
            </div>
            <div>
                <label class="rsLabel">Trades / day</label>
                <input type="number" min="1" max="50" step="1" class="form-control form-control-sm" v-model.number="p.tradesPerDay" />
            </div>
            <div>
                <label class="rsLabel" title="Daily loss limit %">Loss limit / day %</label>
                <input type="number" min="1" max="100" step="1" class="form-control form-control-sm" v-model.number="p.dailyLimitPct" />
            </div>
            <div>
                <label class="rsLabel">Goal balance</label>
                <input type="number" min="1" step="10" class="form-control form-control-sm" v-model.number="p.goal" :disabled="locked && planGoal > 0" :title="locked && planGoal > 0 ? 'The plan\'s goal' : ''" />
            </div>
        </div>
        <div class="txt-small text-muted mt-2 d-flex flex-wrap gap-3">
            <label v-if="planLinked" class="d-inline-flex align-items-center gap-1 mb-0" title="On: risk, RR and goal follow the Per-Trade Plan. Off: type your own.">
                <input type="checkbox" v-model="p.followPlan" />
                Follow {{ activePlan.name }}<template v-if="locked">: risk {{ fmt(planRisk, 2) }}% = target {{ fmt(planPct, 2) }}% ÷ RR {{ fmt(planRr, 2) }}<template v-if="planGoal > 0">, goal {{ fmt(planGoal, 0) }}</template></template>
            </label>
            <span v-else>Saved for {{ activePlan.name }}.</span>
            <button v-if="mine" type="button" class="rsLink" v-on:click="useMyStats">Reset win rate{{ locked ? '' : ', RR' }} and trades/day to my stats</button>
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
                    <div class="rsTileLabel">Monte Carlo ({{ fmt(PATHS, 0) }} paths, {{ p.days }}d)</div>
                    <div class="rsTileValue">{{ fmt(mc.successRate * 100, 0) }}% reach goal</div>
                    <div class="rsTileSub">avg max DD −{{ fmt(mc.avgDD, 1) }}% · worst −{{ fmt(mc.worstDD, 1) }}%</div>
                </div>
            </div>

            <div class="rsTiles mt-3">
                <div class="rsTile">
                    <div class="rsTileLabel">Expectancy / trade</div>
                    <div :class="['rsTileValue', edge.r > 0 ? 'greenTrade' : 'redTrade']">{{ edge.r >= 0 ? '+' : '' }}{{ fmt(edge.r, 2) }}R</div>
                    <div class="rsTileSub">{{ edge.pct >= 0 ? '+' : '' }}{{ fmt(edge.pct, 2) }}% of balance at {{ p.riskPct }}% risk (not compounded)</div>
                </div>
                <div class="rsTile">
                    <div class="rsTileLabel">Break-even win rate</div>
                    <div class="rsTileValue">{{ fmt(edge.beWr, 1) }}%</div>
                    <div class="rsTileSub" :class="edge.wrMargin > 0 ? 'greenTrade' : 'redTrade'">
                        yours {{ fmt(p.winRate, 1) }}% ({{ edge.wrMargin >= 0 ? '+' : '' }}{{ fmt(edge.wrMargin, 1) }} pts)
                    </div>
                </div>
                <div :class="['rsTile', edge.riskVsKelly == null ? 'bad' : edge.riskVsKelly > 2 ? 'bad' : edge.riskVsKelly > 1 ? 'warn' : 'ok']">
                    <div class="rsTileLabel">Kelly risk (growth-optimal)</div>
                    <div class="rsTileValue">{{ edge.kelly > 0 ? fmt(edge.kelly, 1) + '%' : 'No edge' }}</div>
                    <div class="rsTileSub">
                        <template v-if="edge.kelly > 0">half-Kelly {{ fmt(edge.kelly / 2, 1) }}% · you risk {{ fmt(edge.riskVsKelly, 1) }}× Kelly</template>
                        <template v-else>no risk % grows this account</template>
                    </div>
                </div>
            </div>
            <div v-if="edge.overRisked" class="rsWarn mt-2">
                Positive expectancy, but at {{ p.riskPct }}% risk the account shrinks: losses compound harder than wins
                (roughly over 2× Kelly). Below about {{ fmt(edge.kelly * 2, 1) }}% risk it grows; {{ fmt(edge.kelly / 2, 1) }}–{{ fmt(edge.kelly, 1) }}% is the usual range.
            </div>

            <div :class="['rsSub', 'mt-3', { rsExpanded: expanded }]" v-if="mc">
                <div class="rsChartHead">
                    <div class="rsSubTitle">
                        Monte Carlo: Best {{ dayLabel(mc.best) }} · Median {{ dayLabel(mc.median) }} · Worst {{ dayLabel(mc.worst) }}
                    </div>
                    <div class="d-flex align-items-center gap-3">
                        <label class="txt-small d-flex align-items-center gap-1 mb-0">
                            <input type="checkbox" v-model="p.enforceLimit" /> Stop for the day at the loss limit
                        </label>
                        <span class="rsSeg" role="group" aria-label="Horizon" title="How many trading days to simulate">
                            <button v-for="d in HORIZONS" :key="d" type="button" :class="{ active: p.days === d }" v-on:click="p.days = d">{{ horizonLabel(d) }}</button>
                        </span>
                        <button type="button" class="rsBtn" v-on:click="run">Re-run</button>
                        <button type="button" class="rsBtn" :title="expanded ? 'Close (Esc)' : 'Full screen'" v-on:click="expanded = !expanded">
                            <i :class="['uil', expanded ? 'uil-compress-arrows' : 'uil-expand-arrows-alt']"></i>
                        </button>
                    </div>
                </div>
                <div class="rsChartWrap">
                    <div ref="chartEl" class="rsChart"></div>
                    <div v-if="tip" class="rsTip" :style="{ left: tip.left + 14 + 'px', top: tip.top + 14 + 'px', transform: tip.left > (chartEl?.clientWidth || 0) / 2 ? 'translateX(calc(-100% - 28px))' : '' }">
                        <b>Path #{{ tip.x.id + 1 }}</b><span v-if="tip.role"> ({{ tip.role }})</span> · Day {{ tip.day }}<br />
                        Balance: <b>{{ fmt(tip.val) }}</b><br />
                        P/L: <span :class="tip.pl >= 0 ? 'greenTrade' : 'redTrade'">{{ tip.pl >= 0 ? '+' : '−' }}{{ fmt(Math.abs(tip.pl)) }} ({{ tip.pl >= 0 ? '+' : '−' }}{{ fmt(Math.abs(tip.pct), 1) }}%)</span><br />
                        End: {{ fmt(tip.x.final) }} · Goal: {{ tip.x.reachedDay != null ? 'day ' + tip.x.reachedDay : 'not reached' }}<br />
                        Max DD: <span class="redTrade">−{{ fmt(tip.x.maxDD, 1) }}%</span> · {{ tip.x.wins }}W / {{ tip.x.losses }}L<br />
                        <span class="text-muted">Click to see it day by day</span>
                    </div>
                </div>
                <div class="rsPath" v-if="shownPath">
                    <div class="rsPathHead">
                        <strong>Path #{{ shownPath.id + 1 }}</strong>
                        <span v-if="pathRole(shownPath)" class="text-muted"> ({{ pathRole(shownPath) }})</span>
                        <span class="text-muted txt-small ms-2">
                            {{ hoverId != null ? 'under the mouse — click it to see it day by day' : 'median path — hover a line, click it for the day-by-day story' }}
                        </span>
                        <span class="ms-auto rsSeg" role="group" aria-label="Show path">
                            <button type="button" v-on:click="openPath(mc.best)">Best</button>
                            <button type="button" v-on:click="openPath(mc.median)">Median</button>
                            <button type="button" v-on:click="openPath(mc.worst)">Worst</button>
                            <button v-if="closest" type="button" v-on:click="openPath(closest.path)">Closest to actual</button>
                        </span>
                    </div>
                    <div v-if="closest" class="txt-small mb-2">
                        <span style="color: #ff9f43">●</span> Day {{ closest.day }}: your real balance {{ fmt(closest.actual) }} is ahead of
                        <strong>{{ fmt(closest.aheadPct, 0) }}%</strong> of the {{ fmt(PATHS, 0) }} paths.
                        Closest path: #{{ closest.path.id + 1 }} ({{ fmt(closest.sim) }} that day,
                        {{ closest.path.reachedDay != null ? `goal on day ${closest.path.reachedDay}` : `goal not reached in ${p.days}d` }}).
                    </div>
                    <div class="rsPathGrid">
                        <div><span class="rsTileLabel">Start → End</span>{{ fmt(start) }} → <strong>{{ fmt(shownPath.final) }}</strong></div>
                        <div><span class="rsTileLabel">Return</span>
                            <strong :class="shownPath.final >= start ? 'greenTrade' : 'redTrade'">
                                {{ shownPath.final >= start ? '+' : '' }}{{ fmt((shownPath.final / start - 1) * 100, 1) }}%
                            </strong>
                            <span class="text-muted"> ({{ shownPath.final >= start ? '+' : '−' }}{{ fmt(Math.abs(shownPath.final - start)) }})</span>
                        </div>
                        <div><span class="rsTileLabel">Goal</span>{{ shownPath.reachedDay != null ? `reached day ${shownPath.reachedDay}` : `not reached in ${p.days}d` }}</div>
                        <div><span class="rsTileLabel">Max drawdown</span><span class="redTrade">−{{ fmt(shownPath.maxDD, 1) }}%</span></div>
                        <div><span class="rsTileLabel">Trades</span>{{ shownPath.wins + shownPath.losses }}
                            <span class="text-muted">({{ shownPath.wins }}W / {{ shownPath.losses }}L,
                                {{ fmt(shownPath.wins / Math.max(1, shownPath.wins + shownPath.losses) * 100, 0) }}%)</span></div>
                        <div v-if="p.enforceLimit"><span class="rsTileLabel">Days stopped at limit</span>{{ shownPath.limitDays }}</div>
                    </div>
                </div>

                <Teleport to="body">
                    <div v-if="detailPath" class="rsBackdrop" v-on:click.self="detailId = null">
                        <div :class="['rsModal', { rsModalWide: compareRows }]" role="dialog" aria-modal="true" :aria-label="`Path #${detailPath.id + 1}`">
                            <div class="rsModalHead">
                                <span>Path #{{ detailPath.id + 1 }}<span v-if="pathRole(detailPath)" class="text-muted"> ({{ pathRole(detailPath) }})</span>
                                    · {{ detailPath.reachedDay != null ? `goal on day ${detailPath.reachedDay}` : `goal not reached in ${p.days}d` }}</span>
                                <button type="button" class="rsModalClose" aria-label="Close" v-on:click="detailId = null"><i class="uil uil-times"></i></button>
                            </div>
                            <div class="rsModalBody">
                                <div class="rsPathGrid">
                                    <div><span class="rsTileLabel">Start → End</span>{{ fmt(start) }} → <strong>{{ fmt(detailPath.final) }}</strong></div>
                                    <div><span class="rsTileLabel">Max drawdown</span><span class="redTrade">−{{ fmt(detailPath.maxDD, 1) }}%</span></div>
                                    <div><span class="rsTileLabel">Trades</span>{{ detailPath.wins }}W / {{ detailPath.losses }}L</div>
                                    <div v-if="p.enforceLimit"><span class="rsTileLabel">Days stopped at limit</span>{{ detailPath.limitDays }}</div>
                                </div>
                        <div class="rsWhy mt-2">
                            Won <strong>{{ pathWhy.firstWins }} of the first {{ pathWhy.firstN }}</strong> trades ·
                            path win rate <strong :class="pathWhy.wr >= p.winRate ? 'greenTrade' : 'redTrade'">{{ fmt(pathWhy.wr, 0) }}%</strong>
                            <span class="text-muted ms-1">(you set {{ p.winRate }}%)</span> ·
                            longest win run <strong class="greenTrade">{{ pathWhy.maxWinRun }}</strong> ·
                            longest loss run <strong class="redTrade">{{ pathWhy.maxLossRun }}</strong>
                        </div>
                        <template v-if="compareRows">
                        <div class="rsWhy mt-2">
                            First {{ compareSum.days }} days — <strong>real</strong>: {{ compareSum.real.n }} trades, {{ compareSum.real.w }}W / {{ compareSum.real.n - compareSum.real.w }}L
                            (<strong>{{ fmt(compareSum.real.wr, 0) }}%</strong>) · <strong style="color: #ff9f43">simulated</strong>: {{ compareSum.sim.n }} trades,
                            {{ compareSum.sim.w }}W / {{ compareSum.sim.n - compareSum.sim.w }}L (<strong>{{ fmt(compareSum.sim.wr, 0) }}%</strong>)
                            <div class="mt-1">
                                <template v-if="compareSum.overN">
                                    <i class="uil uil-exclamation-triangle text-warning"></i>
                                    <strong class="redTrade">{{ compareSum.overN }}</strong> loss{{ compareSum.overN > 1 ? 'es' : '' }} went past the plan's risk ({{ p.riskPct }}% of the balance):
                                    <strong class="redTrade">−{{ fmt(compareSum.overSum) }}</strong> lost beyond the SL in total.
                                </template>
                                <template v-else><i class="uil uil-check-circle greenTrade"></i> No loss went past the plan's risk ({{ p.riskPct }}% of the balance).</template>
                            </div>
                        </div>
                        <div class="rsDays mt-2">
                            <table class="rsTable rsCompare">
                                <thead>
                                    <tr><th>Day</th><th></th><th>Trades P/L</th><th>Day P/L</th><th>Balance</th><th>Gap</th></tr>
                                </thead>
                                <tbody>
                                    <template v-for="d in compareRows" :key="d.day">
                                        <tr class="rsDayStart">
                                            <td rowspan="2" class="rsDayCell">{{ d.day }}<div v-if="d.real" class="text-muted">{{ d.real.date.slice(5) }}</div></td>
                                            <td class="rsWho">Real</td>
                                            <template v-if="d.real">
                                                <td class="rsTradesCell"><div class="rsChips">
                                                    <span v-for="(t, i) in d.real.trades" :key="i" :class="['rsAmt', t.net > 0 ? 'greenTrade' : t.net < 0 ? 'redTrade' : 'text-muted']"
                                                        :title="t.risk ? `Plan: risk −${fmt(t.risk)}, target +${fmt(t.target)}` : ''">{{ t.net > 0 ? '+' : '' }}{{ fmt(t.net) }}<span v-if="t.over" class="rsOver"
                                                            :title="`Lost ${fmt(t.over)} more than the planned risk ${fmt(t.risk)}`"><i class="uil uil-exclamation-triangle"></i>+{{ fmt(t.over) }}</span></span>
                                                </div></td>
                                                <td :class="d.real.pnl >= 0 ? 'greenTrade' : 'redTrade'">{{ d.real.pnl >= 0 ? '+' : '' }}{{ fmt(d.real.pnl) }}</td>
                                                <td>{{ fmt(d.real.close) }}</td>
                                            </template>
                                            <td v-else colspan="3" class="text-muted rsTradesCell">no trades yet</td>
                                            <td rowspan="2" :class="['rsGapCell', d.gap == null ? 'text-muted' : d.gap >= 0 ? 'greenTrade' : 'redTrade']">{{ d.gap == null ? '' : (d.gap >= 0 ? '+' : '') + fmt(d.gap) }}</td>
                                        </tr>
                                        <tr>
                                            <td class="rsWho" style="color: #ff9f43">Sim</td>
                                            <template v-if="d.sim">
                                                <td class="rsTradesCell"><div class="rsChips">
                                                    <span v-for="(v, i) in d.sim.amounts" :key="i" :class="['rsAmt', v > 0 ? 'greenTrade' : 'redTrade']">{{ v > 0 ? '+' : '' }}{{ fmt(v) }}</span>
                                                    <span v-if="d.sim.stopped" class="text-muted">(limit)</span><span v-if="d.sim.goal" class="text-muted">(goal)</span>
                                                </div></td>
                                                <td :class="d.sim.pnl >= 0 ? 'greenTrade' : 'redTrade'">{{ d.sim.pnl >= 0 ? '+' : '' }}{{ fmt(d.sim.pnl) }}</td>
                                                <td>{{ fmt(d.sim.close) }}</td>
                                            </template>
                                            <td v-else colspan="3" class="text-muted rsTradesCell">goal already reached</td>
                                        </tr>
                                    </template>
                                </tbody>
                            </table>
                        </div>
                        <div class="txt-small text-muted mt-1">Gap = real balance − simulated balance at the end of that day. <i class="uil uil-exclamation-triangle text-warning"></i> = the loss went past the plan's risk ({{ p.riskPct }}% of that trade's opening balance), with the extra amount lost.</div>
                        </template>
                        <div v-else class="rsDays mt-2">
                            <table class="rsTable">
                                <thead><tr><th>Day</th><th>Trades</th><th>Day P/L</th><th>Balance</th><th></th></tr></thead>
                                <tbody>
                                    <tr v-for="d in pathDays" :key="d.day">
                                        <td>{{ d.day }}</td>
                                        <td><span v-for="(t, i) in d.trades" :key="i" :class="['rsWL', t === 'W' ? 'w' : 'l']">{{ t }}</span></td>
                                        <td :class="d.pct >= 0 ? 'greenTrade' : 'redTrade'">{{ d.pct >= 0 ? '+' : '' }}{{ fmt(d.pct, 1) }}%</td>
                                        <td>{{ fmt(d.close) }}</td>
                                        <td class="text-muted">
                                            <template v-if="d.goal">goal reached</template>
                                            <template v-else-if="d.stopped">stopped at loss limit</template>
                                        </td>
                                    </tr>
                                </tbody>
                            </table>
                        </div>
                            </div>
                        </div>
                    </div>
                </Teleport>
                <p class="txt-small text-muted mb-0">
                    {{ fmt(PATHS, 0) }} random win/loss sequences ({{ fmt(DRAWN, 0) }} drawn, Best/Median/Worst always among them; stats use all); each at your win rate, compounding {{ p.riskPct }}% of the balance per trade,
                    {{ p.tradesPerDay }} trades a day; one point per trading day. A path stops once it reaches the goal.
                </p>
            </div>

            <LossStreakTable class="mt-3" :start="start" :risk-pct="p.riskPct" :win-rate="p.winRate" :trades="expTrades" />

            <div class="rsSub mt-3">
                <div class="rsSubTitle">RR vs trades to goal <span class="text-muted">(win rate {{ p.winRate }}%, risk {{ p.riskPct }}%)</span></div>
                <table class="rsTable">
                    <thead><tr><th>RR</th><th>Expectancy</th><th>Break-even WR</th><th>Kelly</th><th>Growth / trade</th><th>Trades</th><th>Trading days</th></tr></thead>
                    <tbody>
                        <tr v-for="row in rrRows" :key="row.rr" :class="{ mine: row.mine }">
                            <td>1 : {{ fmt(row.rr, 2) }}<span v-if="row.mine" class="text-muted"> (yours)</span></td>
                            <td :class="row.ev > 0 ? 'greenTrade' : 'redTrade'">{{ row.ev >= 0 ? '+' : '' }}{{ fmt(row.ev, 2) }}R</td>
                            <td>{{ fmt(row.beWr, 1) }}%</td>
                            <td>{{ row.kelly > 0 ? fmt(row.kelly, 1) + '%' : '—' }}</td>
                            <td :class="row.growth > 0 ? 'greenTrade' : 'redTrade'">{{ row.growth >= 0 ? '+' : '' }}{{ fmt(row.growth, 2) }}%</td>
                            <td>{{ row.trades == null ? 'never' : row.trades }}</td>
                            <td>{{ row.days == null ? '—' : `~${row.days}` }}</td>
                        </tr>
                    </tbody>
                </table>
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
    align-items: end;
    gap: 0.75rem;
}
.rsLabel {
    /* one line, so every input in the row sits at the same height */
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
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
.rsChartWrap { position: relative; }
/* Full screen: the same chart, taller, over the page. */
.rsExpanded {
    position: fixed; inset: 1rem; z-index: 1500; margin: 0 !important; overflow-y: auto;
    background: var(--black-bg-7); border: 1px solid var(--border-strong); border-radius: var(--radius);
    box-shadow: 0 0 0 100vmax rgba(0, 0, 0, 0.6);
}
.rsExpanded .rsChart { height: calc(100vh - 16rem); }
.rsTip { position: absolute; z-index: 5; pointer-events: none; white-space: nowrap; padding: 6px 10px; border-radius: 6px;
    background: rgba(20,22,28,0.95); border: 1px solid rgba(255,255,255,0.1); color: rgba(237,240,247,0.92); font-size: 12px; line-height: 1.5; }
.rsPath { border-top: 1px solid rgba(255, 255, 255, 0.06); margin: 0.5rem 0; padding-top: 0.6rem; font-size: 0.85rem; }
.rsPathGrid {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 0.6rem; margin-top: 0.4rem;
    font-variant-numeric: tabular-nums;
}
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
.rsWarn { font-size: 0.8rem; color: #F6465D; background: rgba(246, 70, 93, 0.08); border: 1px solid rgba(246, 70, 93, 0.35); border-radius: 0.4rem; padding: 0.45rem 0.7rem; }
.rsStartCell { grid-column: span 2; }
.rsPathHead { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem; }
.rsWhy { font-size: 0.85rem; }
.rsDays { overflow-y: auto; }
.rsBackdrop { position: fixed; inset: 0; z-index: 2000; background: rgba(0, 0, 0, 0.6); display: flex; align-items: center; justify-content: center; padding: 1rem; }
.rsModal { width: min(760px, 100%); max-height: calc(100vh - 2rem); display: flex; flex-direction: column; background: var(--black-bg-7); border: 1px solid var(--border-strong); border-radius: var(--radius); box-shadow: 0 18px 50px rgba(0, 0, 0, 0.5); overflow: hidden; text-align: left; }
.rsModalHead { display: flex; justify-content: space-between; align-items: center; padding: 0.85rem 1rem; font-weight: 700; border-bottom: 1px solid var(--border-subtle); }
.rsModalClose { border: 0; background: transparent; color: var(--white-60); font-size: 1.2rem; }
.rsModalClose:hover { color: var(--white-87); }
.rsModalBody { padding: 0.85rem 1rem; overflow-y: auto; }
.rsWL { display: inline-block; width: 1.3rem; text-align: center; margin-right: 2px; border-radius: 3px; font-size: 0.72rem; font-weight: 700; }
.rsWL.w { background: rgba(0, 202, 115, 0.18); color: #00CA73; }
.rsOver { color: #f5c542; font-weight: 600; margin-left: 0.2rem; font-size: 0.8em; }
.rsModalWide { width: min(1100px, 100%); }
/* Real on top, simulated under it, one day per block; trade amounts wrap in equal slots. */
.rsCompare th:nth-child(3), .rsCompare td.rsTradesCell { text-align: left; width: 100%; }
.rsCompare td { vertical-align: top; white-space: nowrap; }
.rsCompare tr.rsDayStart td { border-top: 1px solid rgba(255, 255, 255, 0.12); }
.rsCompare tr:not(.rsDayStart) td { border-top: 0; }
.rsDayCell { font-weight: 600; }
.rsDayCell div { font-weight: 400; font-size: 0.75rem; }
.rsWho { text-align: left !important; font-size: 0.75rem; opacity: 0.8; }
.rsGapCell { vertical-align: middle !important; font-weight: 600; }
.rsChips { display: flex; flex-wrap: wrap; gap: 0.15rem 0.35rem; white-space: normal; }
.rsAmt { min-width: 4.4rem; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.rsCompare th { text-align: left; white-space: nowrap; }
.rsWL.l { background: rgba(246, 70, 93, 0.18); color: #F6465D; }
/* Value and Plan/Current/Custom share one input-height box. */
.rsStartBox { display: flex; align-items: center; gap: 0.5rem; padding: 0 3px 0 0.6rem; min-height: calc(1.5em + 1rem + 2px); /* same height as the other inputs */ }
.rsStartVal { flex: 1; font-weight: 600; font-variant-numeric: tabular-nums; }
.rsStartInput { flex: 1; min-width: 0; border: 0; outline: 0; background: transparent; color: inherit; padding: 0; }
/* Every input on one row once there is room. */
@media (min-width: 1100px) {
    .rsInputs { grid-template-columns: 2fr repeat(6, minmax(0, 1fr)); }
    .rsStartCell { grid-column: auto; }
}
.rsSeg { display: inline-flex; gap: 2px; padding: 2px; border-radius: 0.4rem; background: rgba(255, 255, 255, 0.04); }
.rsSeg button {
    border: 0; background: transparent; color: var(--white-60); font-size: 0.72rem; font-weight: 600;
    padding: 0.15rem 0.55rem; border-radius: 0.3rem; cursor: pointer;
}
.rsSeg button.active { background: rgba(47, 155, 255, 0.18); color: #2f9bff; }
</style>
