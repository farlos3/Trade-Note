<script setup>
import { computed, onBeforeMount, onMounted, onUnmounted, ref, watch, nextTick } from 'vue'
import * as echarts from 'echarts'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc.js'; dayjs.extend(utc)
import timezone from 'dayjs/plugin/timezone.js'; dayjs.extend(timezone)
import SpinnerLoadingPage from '../components/SpinnerLoadingPage.vue';
import Filters from '../components/Filters.vue'
import { selectedDashTab, spinnerLoadingPage, dashboardIdMounted, totals, amountCase, amountCapital, profitAnalysis, renderData, selectedRatio, dashboardChartsMounted, hasData, satisfactionArray, availableTags, groups, barChartNegativeTagGroups, currentUser, filteredTrades, timeZoneTrade } from '../stores/globals';
import { useThousandCurrencyFormat, useTwoDecCurrencyFormat, useXDecCurrencyFormat, useMountDashboard, useRefreshDashboardData, useThousandFormat, useXDecFormat } from '../utils/utils';
import { activePlan } from '../utils/planStore'
import { numOrNull } from '../utils/planMath'
import { useJournalUpdates } from '../utils/journalStream'
import { useScopedMt5Accounts, useScopedMt5Balance, useScopedMt5CashFlows } from '../utils/mt5Accounts'
import { profileStartUnix, activeStatsProfile } from '../utils/statsProfile'
import { openSeconds } from '../utils/marketHours'

const dashTabs = [{
    id: "overviewTab",
    label: "Overview",
    target: "#overviewNav"
},
{
    id: "timeTab",
    label: "Time&Date",
    target: "#timeNav"
},
{
    id: "tradesTab",
    label: "Trades&Executions",
    target: "#tradesNav"
},
{
    id: "setupsTab",
    label: "Setups",
    target: "#setupsNav"
},
{
    id: "financialsTab",
    label: "Financials",
    target: "#financialsNav"
}
]
amountCapital.value = amountCase.value ? amountCase.value.charAt(0).toUpperCase() + amountCase.value.slice(1) : ''

// MT5 account snapshot (broker / login / balance / deposit / withdrawal), pushed
// by the sync and stored on the user. Only the account chosen in the top-right
// switcher -- every other number on this page is that account's, and a card per
// synced account showed the other account's balance next to them.
const mt5Accounts = computed(() => useScopedMt5Accounts())

// Headline performance stats derived from the already-computed `totals`
// (gross/net per the amount toggle). Fills the dashboard with the numbers a
// trader scans first: win rate, counts, averages, profit factor.
const keyStats = computed(() => {
    const ac = amountCase.value
    const cap = amountCapital.value
    const trades = Number(totals.trades) || 0
    const wins = Number(totals[ac + 'WinsCount']) || 0
    const losses = Number(totals[ac + 'LossCount']) || 0
    const winRate = trades ? Number(totals['prob' + cap + 'Wins']) * 100 : 0
    const avgWin = Number(totals['avg' + cap + 'Wins'])
    const avgLoss = Number(totals['avg' + cap + 'Loss'])
    const sumWin = Number(totals[ac + 'Wins']) || 0
    const sumLoss = Math.abs(Number(totals[ac + 'Loss']) || 0)
    const profitFactor = sumLoss > 0 ? sumWin / sumLoss : null
    const profit = Number(totals[ac + 'Proceeds']) || 0   // net P&L over the period (gross/net per toggle)
    return { trades, wins, losses, winRate, avgWin, avgLoss, profitFactor, profit }
})

// Seconds -> compact human duration ("29s", "5m 12s", "2h 05m").
const formatDuration = (seconds) => {
    if (!isFinite(seconds) || seconds < 0) return '-'
    const s = Math.round(seconds)
    if (s < 60) return s + 's'
    const m = Math.floor(s / 60)
    if (m < 60) return m + 'm ' + String(s % 60).padStart(2, '0') + 's'
    return Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm'
}

// Per-trade stats that `totals` doesn't carry: position size range, how long
// trades are held, and the long/short win split. Walks filteredTrades (the same
// set every other dashboard number is built from) so it follows the filters.
const tradeStats = computed(() => {
    const statusKey = amountCase.value + 'Status'   // grossStatus | netStatus
    let minLot = null, maxLot = null
    let durationSum = 0, durationCount = 0
    let longs = 0, longsWon = 0, shorts = 0, shortsWon = 0

    filteredTrades.forEach(day => {
        (day.trades || []).forEach(t => {
            // Skip still-open positions: they have no exit and no realised P&L,
            // so counting them would inflate the long/short totals (and can't be
            // won/lost yet). Matches `totals`, which ignores them (tradesCount 0).
            if (t.openPosition) return
            // buyQuantity is the position size. MT5 sends it in lots; for stock
            // imports it is a share count. Either way min/max are comparable
            // within one account's own history.
            const lot = Number(t.buyQuantity)
            if (isFinite(lot) && lot > 0) {
                if (minLot === null || lot < minLot) minLot = lot
                if (maxLot === null || lot > maxLot) maxLot = lot
            }

            // Only closed trades have a usable exit; open ones have exitTime 0.
            const entry = Number(t.entryTime), exit = Number(t.exitTime)
            if (isFinite(entry) && isFinite(exit) && exit > entry) {
                // Market-open time only: a position held over the weekend or the
                // daily break was not tradable then, so the closure is not "length".
                durationSum += openSeconds(entry, exit)
                durationCount++
            }

            const won = t[statusKey] === 'win'
            if (t.strategy === 'long') { longs++; if (won) longsWon++ }
            else if (t.strategy === 'short') { shorts++; if (won) shortsWon++ }
        })
    })

    return {
        minLot, maxLot,
        avgLength: durationCount ? formatDuration(durationSum / durationCount) : '-',
        longs, longsWon, shorts, shortsWon
    }
})

// Lots need more than 2 decimals (0.01 is a common minimum) but trailing zeros
// on share counts are noise, so trim them.
const formatLot = (v) => v === null ? '-' : String(Number(v.toFixed(4)))

const ratioCompute = computed(() => {
    let ratio = {}
    if (localStorage.getItem('selectedRatio') == 'appt') {
        ratio.shortName = "APPT"
        ratio.name = "Average Profit Factor per Trade"
        ratio.value = useTwoDecCurrencyFormat(totals[amountCase.value + 'Proceeds'] / totals.trades)
        ratio.tooltipTitle = '<div>Average Profit Per Trade</div><div> APPT = Proceeds &divide; Number of Trades</div><div>Proceeds: ' + useThousandCurrencyFormat(totals[amountCase.value + 'Proceeds']) + '</div><div>Trades: ' + useThousandFormat(totals.trades) + '</div>'
    }
    if (localStorage.getItem('selectedRatio') == 'apps') {
        ratio.name = "Average Profit Factor per Security"
        ratio.shortName = "APPS"
        ratio.value = useXDecCurrencyFormat(totals[amountCase.value + 'Proceeds'] / (totals.quantity / 2), 4)
        ratio.tooltipTitle = '<div>Average Profit Per Security</div><div> APPS = Proceeds &divide; Number of Securities Acquired</div><div>Proceeds: ' + useThousandCurrencyFormat(totals[amountCase.value + 'Proceeds']) + '</div><div>Securities Acquired: ' + useThousandFormat(totals.quantity / 2) + '</div>'
    }
    if (localStorage.getItem('selectedRatio') == 'profitFactor') {
        ratio.shortName = "Profit Factor"
        ratio.name = "Profit Factor"
        let wins = parseFloat(totals[amountCase.value + 'Wins']).toFixed(2)
        let loss = parseFloat(-totals[amountCase.value + 'Loss']).toFixed(2)
        let profitFactor = 0
        //console.log("wins " + wins + " and loss " + loss)
        if (loss != 0) {
            profitFactor = wins / loss
            //console.log(" -> profitFactor "+profitFactor)
        }
        ratio.value = useXDecFormat(profitFactor, 2)
        ratio.tooltipTitle = '<div> Profit Factor = Wins &divide; Losses</div><div>Wins: ' + useThousandCurrencyFormat(totals[amountCase.value + 'Wins']) + '</div><div>Losses: ' + useThousandCurrencyFormat(totals[amountCase.value + 'Loss']) + '</div>'
    }
    return ratio
})

// The MT5 sync pushes new trades in the background on its own schedule (every
// ~1 minute); a Dashboard tab left open otherwise never learns about them and
// sits frozen on whatever loaded at the last mount. Poll on the same cadence
// so the charts and stat tiles pick up new trades without a manual refresh.
let dashboardRefreshTimer = null

onBeforeMount(async () => {
    barChartNegativeTagGroups.length = 0
    await useMountDashboard()
    //console.log(" availableTags "+JSON.stringify(availableTags))
    //console.log(" groups "+JSON.stringify(groups))

    //getting the "id" of barChartNegative based on the tag groups
    
    //console.log(" barChartNegativeTagGroups "+JSON.stringify(barChartNegativeTagGroups.value))
})

/* Deposit / withdraw re-cut for the active stats profile.
 *
 * acc.deposit and acc.withdrawal from the sync are LIFETIME totals, so under a
 * "fresh start" profile they still reported money moved long before the reset --
 * precisely what the profile exists to exclude. These sum the dated cashFlows
 * inside the window instead.
 *
 * Balance is untouched: it is what the broker holds right now, not a figure over
 * a window.
 */
const profileAccountStats = (acc) => {
    const floor = profileStartUnix.value
    // No profile: keep the sync's own lifetime totals, which are authoritative and
    // include anything predating the oldest cashFlow entry.
    if (!floor) return { deposit: acc.deposit, withdrawal: acc.withdrawal }

    const flows = Array.isArray(acc.cashFlows) ? acc.cashFlows : []
    const sum = (type) => flows
        .filter((cf) => cf && cf.type === type && Number(cf.t) >= floor)
        .reduce((t, cf) => t + Math.abs(Number(cf.amount) || 0), 0)
    return { deposit: sum('deposit'), withdrawal: sum('withdrawal') }
}

/* Real-balance equity curve: starts at the plan's starting balance, steps by each
   traded day's net P&L, drops when money is withdrawn and rises when money is
   deposited (both from MT5's dated cashFlows, pushed by the sync — the same
   source and pattern PlanVsActual.vue uses for its withdrawal-aware Equity line).
   Only shown when a start balance is set; without it there is no baseline to plot. */
const equitySeries = computed(() => {
    if (!filteredTrades.length) return null
    const field = amountCase.value + 'Proceeds'
    const tz = timeZoneTrade.value || 'UTC'
    // Net P&L per traded date.
    const netByDate = new Map()
    filteredTrades.forEach((t) => {
        const date = dayjs.unix(t.dateUnix).tz(tz).format('YYYY-MM-DD')
        netByDate.set(date, (netByDate.get(date) || 0) + Number(t.pAndL && t.pAndL[field] || 0))
    })
    const firstDate = [...netByDate.keys()].sort()[0]
    // Cash-flow totals per date, from MT5's dated balance ops (pushed by the sync)
    // — so the curve moves on the day money actually left or landed, even a day
    // with no trades.
    //
    // Scoped to the account filter, like filteredTrades above: taking every
    // account's deposits while charting one account's trades put a second
    // account's funding into this account's curve.
    const cashFlows = useScopedMt5CashFlows()
    const sumByDate = (type) => {
        const m = new Map()
        cashFlows
            .filter((cf) => cf && cf.type === type)
            .forEach((cf) => {
                const date = dayjs.unix(Number(cf.t)).tz(tz).format('YYYY-MM-DD')
                const amt = Math.abs(Number(cf.amount) || 0)
                if (amt > 0 && date >= firstDate) m.set(date, (m.get(date) || 0) + amt)
            })
        return m
    }
    const wdByDate = sumByDate('withdrawal')
    const depByDate = sumByDate('deposit')
    // Unified timeline: every traded day AND every cash-flow day gets a point.
    const allDates = [...new Set([...netByDate.keys(), ...wdByDate.keys(), ...depByDate.keys()])].sort()
    if (!allDates.length) return null

    const dates = [], deposits = [], withdrawals = [], deltas = []
    for (const date of allDates) {
        const dep = depByDate.get(date) || 0
        const wd = wdByDate.get(date) || 0
        dates.push(date)
        deposits.push(Number(dep.toFixed(2)))
        withdrawals.push(Number(wd.toFixed(2)))
        deltas.push((netByDate.get(date) || 0) + dep - wd)
    }

    /* Anchor on the balance MT5 actually reports and walk BACKWARD, rather than
       adding everything up forward from the plan's startBalance.
       Forward-from-startBalance double-counts: startBalance is normally the money
       you funded the account with, and those same funding deposits are also in
       cashFlows -- so they got added twice and the curve ended far above the real
       balance (measured: ~486 charted vs 188.56 actual). Anchoring at the newest
       point makes the right-hand end always equal the broker's number by
       construction, and any drift between the journal and the broker (swap,
       commission, a trade that never imported) lands in the distant past instead
       of corrupting today's figure. Falls back to the old forward walk only when
       no MT5 balance is available. */
    // Of the accounts the filter selects -- mt5Accounts[0] was whichever account
    // the sync happened to push first, which stopped being the charted one the
    // moment a second account existed.
    const liveBalance = useScopedMt5Balance()
    const equity = new Array(allDates.length)
    if (Number.isFinite(liveBalance)) {
        let bal = liveBalance
        for (let i = allDates.length - 1; i >= 0; i--) {
            equity[i] = Number(bal.toFixed(2))
            bal -= deltas[i]
        }
    } else {
        const startBal = numOrNull(activePlan.value && activePlan.value.startBalance)
        if (!startBal || startBal <= 0) return null
        let bal = startBal
        for (let i = 0; i < allDates.length; i++) {
            bal += deltas[i]
            equity[i] = Number(bal.toFixed(2))
        }
    }
    return { dates, equity, deposits, withdrawals }
})

/* Drawdown from trading only: deposits and withdrawals are taken out of the curve
   first, so cashing out is not counted as a loss and a top-up does not hide one.
   Max = deepest peak-to-trough fall; current = how far below the last peak now. */
const drawdown = computed(() => {
    const s = equitySeries.value
    if (!s || !s.equity.length) return null
    let flow = 0, peak = -Infinity, peakDate = null, peakBal = 0
    let max = { pct: 0, amt: 0, from: null, to: null }
    let cur = { pct: 0, amt: 0 }
    s.equity.forEach((bal, i) => {
        flow += s.deposits[i] - s.withdrawals[i]
        const v = bal - flow
        if (v > peak) { peak = v; peakDate = s.dates[i]; peakBal = bal }
        const amt = peak - v
        const pct = peakBal > 0 ? (amt / peakBal) * 100 : 0   // % of the real balance at the peak
        cur = { pct, amt }
        if (amt > max.amt) max = { pct, amt, from: peakDate, to: s.dates[i] }
    })
    return { max, cur }
})

// Same hues PlanVsActual.vue uses for its cash-flow annotations: neither is a
// profit/loss so neither borrows the win/loss red-green.
const DEPOSIT_COLOR = '#00CA73'
const WITHDRAW_COLOR = '#c084fc'

// Which cash-flow marks the Equity chart draws; a per-browser view choice.
const readFlag = (k) => { try { return localStorage.getItem(k) !== 'false' } catch { return true } }
const showDeposits = ref(readFlag('dashEquityShowDeposits'))
const showWithdrawals = ref(readFlag('dashEquityShowWithdrawals'))
watch(showDeposits, (v) => { try { localStorage.setItem('dashEquityShowDeposits', String(v)) } catch { /* ignore */ } })
watch(showWithdrawals, (v) => { try { localStorage.setItem('dashEquityShowWithdrawals', String(v)) } catch { /* ignore */ } })

const equityChartEl = ref(null)
let equityChart = null
function renderEquityChart() {
    const el = equityChartEl.value
    const s = equitySeries.value
    if (!el || !s) return
    equityChart = echarts.getInstanceByDom(el) || echarts.init(el)

    /* Vertical marks on the days money moved, same treatment as PlanVsActual.vue:
       a markLine (not an extra series) so cash flows never enter the legend or
       the axis scale -- they're an annotation on the Equity curve, not a third
       quantity to compare against. */
    // One mark per day: a deposit and a withdrawal on the same day share an x, so
    // two marks would print their labels on top of each other. One label, two colours.
    const marks = []
    s.dates.forEach((date, i) => {
        const dep = showDeposits.value ? (s.deposits[i] || 0) : 0
        const wd = showWithdrawals.value ? (s.withdrawals[i] || 0) : 0
        if (dep <= 0 && wd <= 0) return
        const parts = []
        if (dep > 0) parts.push(`{dep|+${useTwoDecCurrencyFormat(dep)}}`)
        if (wd > 0) parts.push(`{wd|-${useTwoDecCurrencyFormat(wd)}}`)
        marks.push({
            xAxis: date,
            lineStyle: { color: dep > 0 ? DEPOSIT_COLOR : WITHDRAW_COLOR },
            label: { formatter: () => parts.join('  ') },
        })
    })
    const cashFlowMarkLine = marks.length
        ? {
            silent: true, symbol: 'none', lineStyle: { width: 1, type: 'dotted' },
            label: {
                show: true, position: 'insideEndTop', fontSize: 10,
                rich: { dep: { color: DEPOSIT_COLOR, fontSize: 10 }, wd: { color: WITHDRAW_COLOR, fontSize: 10 } },
            },
            data: marks,
        }
        : { data: [] }   // explicit empty: setOption merges, so undefined would keep the old marks

    equityChart.setOption({
        backgroundColor: 'transparent',
        grid: { left: 58, right: 16, top: 16, bottom: 28 },
        tooltip: { trigger: 'axis', valueFormatter: (v) => useTwoDecCurrencyFormat(v) },
        xAxis: { type: 'category', data: s.dates, boundaryGap: false, axisLabel: { color: 'rgba(255,255,255,0.5)' } },
        yAxis: {
            type: 'value', scale: true,
            axisLabel: { color: 'rgba(255,255,255,0.5)', formatter: (v) => useTwoDecCurrencyFormat(v) },
            splitLine: { lineStyle: { color: 'rgba(255,255,255,0.06)' } },
        },
        series: [{
            name: 'Equity', type: 'line', smooth: true, showSymbol: false, data: s.equity,
            lineStyle: { color: '#2f9bff', width: 2 }, areaStyle: { color: 'rgba(47,155,255,0.08)' },
            markLine: cashFlowMarkLine,
        }],
    })
    requestAnimationFrame(() => equityChart && equityChart.resize())
}

onMounted(() => nextTick(renderEquityChart))

/* Refresh when the journal actually changes, instead of every 60s regardless.
   The old timer meant a synced trade could sit invisible for up to a minute, and
   burned a full re-fetch every minute even on a closed market. The slow timer is
   kept as a safety net (a missed push should cost a minute, not the session). */
let unsubscribeJournal = null
const handleResize = () => {
    document.querySelectorAll('.chartClass').forEach((el) => {
        const inst = echarts.getInstanceByDom(el)
        if (inst && !inst.isDisposed()) inst.resize()
    })
}
onMounted(() => {
    unsubscribeJournal = useJournalUpdates(useRefreshDashboardData)
    dashboardRefreshTimer = setInterval(useRefreshDashboardData, 300000)
    window.addEventListener('resize', handleResize)
})
onUnmounted(() => {
    if (unsubscribeJournal) unsubscribeJournal()
    if (dashboardRefreshTimer) clearInterval(dashboardRefreshTimer)
    window.removeEventListener('resize', handleResize)
})
watch([equitySeries, renderData, showDeposits, showWithdrawals], () => nextTick(renderEquityChart))


</script>

<template>
    <SpinnerLoadingPage />
    <div class="row mt-2">

        <div v-show="!spinnerLoadingPage">
            <Filters />

            <!-- MT5 ACCOUNT SNAPSHOT -->
            <div v-if="mt5Accounts.length" class="row g-3 mb-3">
                <div v-for="acc in mt5Accounts" :key="acc.login" class="col-12">
                    <div class="dailyCard acctCard">
                        <div class="acctHead">
                            <span class="acctBroker"><i class="uil uil-university me-1"></i>{{ acc.server }}</span>
                            <span class="acctLogin">MT5 #{{ acc.login }}</span>
                            <span v-if="profileStartUnix" class="acctScope">
                                since {{ activeStatsProfile.name }}
                            </span>
                        </div>
                        <div class="acctStats">
                            <div class="acctStat">
                                <span class="acctStatLabel">Balance</span>
                                <span class="acctStatVal">{{ useTwoDecCurrencyFormat(acc.balance) }}</span>
                            </div>
                            <div class="acctStat">
                                <span class="acctStatLabel">Deposit</span>
                                <span class="acctStatVal acctPos">{{ useTwoDecCurrencyFormat(profileAccountStats(acc).deposit) }}</span>
                            </div>
                            <div class="acctStat">
                                <span class="acctStatLabel">Withdraw</span>
                                <span class="acctStatVal acctNeg">{{ useTwoDecCurrencyFormat(profileAccountStats(acc).withdrawal) }}</span>
                            </div>
                            <div class="acctStat">
                                <span class="acctStatLabel">Currency</span>
                                <span class="acctStatVal">{{ acc.currency }}</span>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <!-- KEY PERFORMANCE STATS -->
            <!-- Ordered so related tiles sit next to each other and stay paired at
                 every breakpoint (6 / 4 / 3 / 2 per row): volume, outcome counts,
                 rates, money per trade, direction, position size. -->
            <!-- Always rendered, data or not: an empty period reads as 0 trades / $0.00 /
                 0% rather than swapping the page for an "add data" prompt -- the
                 zeros ARE the answer for that period, and the layout stays put. -->
                <!-- Hero stats: the three numbers a trader scans first -->
                <div class="row g-2 mb-2 text-center">
                    <div class="col-6 col-md-4 order-2 order-md-1">
                        <div class="dailyCard statCard statCardHero">
                            <h5 class="titleWithDesc heroValue">{{ useThousandFormat(keyStats.trades) }}</h5>
                            <span class="dashInfoTitle">Total Trades</span>
                        </div>
                    </div>
                    <div class="col-12 col-md-4 order-1 order-md-2">
                        <div class="dailyCard statCard statCardHero">
                            <h5 class="titleWithDesc heroValue"
                                v-bind:class="keyStats.profit > 0 ? 'acctPos' : keyStats.profit < 0 ? 'acctNeg' : ''">
                                {{ useTwoDecCurrencyFormat(keyStats.profit) }}</h5>
                            <span class="dashInfoTitle">Profit</span>
                        </div>
                    </div>
                    <div class="col-6 col-md-4 order-3">
                        <div class="dailyCard statCard statCardHero">
                            <h5 class="titleWithDesc heroValue">{{ keyStats.winRate.toFixed(1) }}%</h5>
                            <span class="dashInfoTitle">Win Rate</span>
                        </div>
                    </div>
                </div>
                <!-- Secondary stats -->
                <div class="row g-2 mb-3 text-center">
                    <div class="col-6 col-lg-4 col-xl">
                        <div class="dailyCard statCard statCardSub"
                            title="Average time a position was held, not counting market closures (daily break and weekend)">
                            <h5 class="titleWithDesc">{{ tradeStats.avgLength }}</h5>
                            <span class="dashInfoTitle">Avg. Trade Length</span>
                        </div>
                    </div>
                    <div class="col-6 col-lg-4 col-xl">
                        <div class="dailyCard statCard statCardSub">
                            <h5 class="titleWithDesc">
                                {{ keyStats.profitFactor === null ? (keyStats.wins ? '∞' : '-') : keyStats.profitFactor.toFixed(2) }}
                            </h5>
                            <span class="dashInfoTitle">Profit Factor</span>
                        </div>
                    </div>
                    <div class="col-6 col-lg-4 col-xl">
                        <div class="dailyCard statCard statCardSub"
                            :title="drawdown && drawdown.max.amt > 0 ? `Max drawdown ${drawdown.max.from} → ${drawdown.max.to}: −${drawdown.max.amt.toFixed(2)}. Now ${drawdown.cur.pct.toFixed(1)}% (−${drawdown.cur.amt.toFixed(2)}) below the last peak. Deposits and withdrawals are left out.` : 'Deepest fall from a balance peak; deposits and withdrawals are left out'">
                            <h5 class="titleWithDesc" :class="drawdown && drawdown.max.amt > 0 ? 'acctNeg' : ''">
                                {{ drawdown ? (drawdown.max.amt > 0 ? '−' + drawdown.max.pct.toFixed(1) + '%' : '0%') : '-' }}
                            </h5>
                            <span class="dashInfoTitle">Max DD<span v-if="drawdown && drawdown.cur.amt > 0" class="text-muted"> · now −{{ drawdown.cur.pct.toFixed(1) }}%</span></span>
                        </div>
                    </div>
                    <div class="col-6 col-lg-4 col-xl">
                        <div class="dailyCard statCard statCardSub">
                            <h5 class="titleWithDesc acctPos">
                                {{ tradeStats.longs ? tradeStats.longsWon + '/' + tradeStats.longs : '-' }}
                            </h5>
                            <span class="dashInfoTitle"><i class="uil uil-arrow-up me-1 acctPos"></i>Longs Won</span>
                        </div>
                    </div>
                    <div class="col-6 col-lg-4 col-xl">
                        <div class="dailyCard statCard statCardSub">
                            <h5 class="titleWithDesc acctPos">
                                {{ tradeStats.shorts ? tradeStats.shortsWon + '/' + tradeStats.shorts : '-' }}
                            </h5>
                            <span class="dashInfoTitle"><i class="uil uil-arrow-down me-1 acctNeg"></i>Shorts Won</span>
                        </div>
                    </div>
                    <div class="col-6 col-lg-4 col-xl">
                        <div class="dailyCard statCard statCardSub">
                            <h5 class="titleWithDesc">{{ formatLot(tradeStats.minLot) }}</h5>
                            <span class="dashInfoTitle">Minimum Lot</span>
                        </div>
                    </div>
                    <div class="col-6 col-lg-4 col-xl">
                        <div class="dailyCard statCard statCardSub">
                            <h5 class="titleWithDesc">{{ formatLot(tradeStats.maxLot) }}</h5>
                            <span class="dashInfoTitle">Maximum Lot</span>
                        </div>
                    </div>
                </div>

            <!-- Charts and breakdowns only when there is something to draw. -->
            <div v-if="hasData">
                <nav>
                    <div class="nav nav-tabs mb-2" id="nav-tab" role="tablist">
                        <button v-for="dashTab in dashTabs" :key="dashTab.id"
                            :class="'nav-link ' + (selectedDashTab == dashTab.id ? 'active' : '')" :id="dashTab.id"
                            data-bs-toggle="tab" :data-bs-target="dashTab.target" type="button" role="tab"
                            aria-controls="nav-overview" aria-selected="true">{{ dashTab.label }}</button>
                    </div>
                </nav>

                <div class="tab-content" id="nav-tabContent">

                    <!-- ============ OVERVIEW ============ -->
                    <div v-bind:class="'tab-pane fade ' + (selectedDashTab == 'overviewTab' ? 'active show' : '')"
                        id="overviewNav" role="tabpanel" aria-labelledby="nav-overview-tab">
                        <!-- ============ LINE 2: ID CARDS ============ -->
                        <div class="col-12 text-center">
                            <div class="row">

                                <div v-if="dashboardIdMounted">
                                    <!-- FIRST LINE -->
                                    <div class="col-12 mb-3">
                                        <div class="row">
                                            <div class="col-6 mb-2 mb-lg-0 col-lg-3">
                                                <div class="dailyCard">
                                                    <h4 class="titleWithDesc">
                                                        {{
            useTwoDecCurrencyFormat(totals[amountCase
                +
                'Proceeds']) }}
                                                    </h4>
                                                    <span class="dashInfoTitle">Cumulated P&L</span>

                                                </div>
                                            </div>
                                            <div class="col-6 mb-2 mb-lg-0 col-lg-3">
                                                <div class="dailyCard">
                                                    <h4 class="titleWithDesc">
                                                        {{ ratioCompute.value }}
                                                    </h4>
                                                    <span class="dashInfoTitle">{{ ratioCompute.shortName }}<i
                                                            class="ps-1 uil uil-info-circle"
                                                            data-bs-custom-class="tooltipLargeLeft"
                                                            data-bs-toggle="tooltip" data-bs-html="true"
                                                            :data-bs-title="ratioCompute.tooltipTitle"></i></span>
                                                </div>
                                            </div>
                                            <div
                                                v-bind:class="[profitAnalysis[amountCase + 'MfeR'] != null ? 'col-6 col-lg-3' : 'col-12 col-lg-6']">
                                                <div class="dailyCard">
                                                    <h4 class="titleWithDesc">
                                                        <span v-if="!isNaN(profitAnalysis[amountCase + 'R'])">{{
            (profitAnalysis[amountCase +
                'R']).toFixed(2)
        }}</span>
                                                        <span v-else>-</span>
                                                    </h4>
                                                    <span class="dashInfoTitle">P/L Ratio</span>
                                                </div>
                                            </div>
                                            <div v-show="profitAnalysis[amountCase + 'MfeR'] != null"
                                                class="col-6 col-lg-3">
                                                <div class="dailyCard">
                                                    <h4 class="titleWithDesc">
                                                        <span v-if="profitAnalysis[amountCase + 'MfeR'] != null">{{
            (profitAnalysis[amountCase +
                'MfeR']).toFixed(2)
        }}</span>
                                                        <span v-else>-</span>
                                                    </h4>
                                                    <span class="dashInfoTitle">MFE P/L Ratio</span>
                                                </div>
                                            </div>
                                        </div>
                                    </div>

                                </div>
                            </div>
                        </div>

                        <!-- ============ LINE 3 : TOTAL CHARTS ============ -->
                        <div class="col-12">
                            <div class="row">
                                <!-- EQUITY (real balance: start + P&L, drops on withdrawals) -->
                                <div class="col-12 mb-3" v-if="equitySeries">
                                    <div class="dailyCard">
                                        <div class="d-flex justify-content-between align-items-center flex-wrap gap-2">
                                            <h6 class="mb-0">Equity</h6>
                                            <div class="d-flex gap-1" role="group" aria-label="Cash-flow marks">
                                                <button type="button" class="btn btn-sm py-0 px-2 flowToggle dep"
                                                    :class="{ active: showDeposits }" :aria-pressed="showDeposits"
                                                    v-on:click="showDeposits = !showDeposits">Deposits</button>
                                                <button type="button" class="btn btn-sm py-0 px-2 flowToggle wd"
                                                    :class="{ active: showWithdrawals }" :aria-pressed="showWithdrawals"
                                                    v-on:click="showWithdrawals = !showWithdrawals">Withdrawals</button>
                                            </div>
                                        </div>
                                        <div ref="equityChartEl" class="chartClass"></div>
                                    </div>
                                </div>

                                <!-- CUMULATIVE P&L -->
                                <div class="col-12 mb-3">
                                    <div class="dailyCard">
                                        <h6>Cumulated P&L</h6>
                                        <!--<div class="text-center" v-if="!dashboardChartsMounted">
                                    <div class="spinner-border text-blue" role="status"></div>
                                </div>-->
                                        <div v-bind:key="renderData" id="lineBarChart1" class="chartClass"></div>
                                    </div>
                                </div>


                                <!-- RISK REWARD CHART
                    <div class="col-12 col-xl-6 mb-3">
                        <div class="dailyCard">
                            <h6>Risk & Reward</h6>
                            <div class="text-center" v-if="!dashboardChartsMounted">
                                <div class="spinner-border text-blue" role="status"></div>
                            </div>
                            <div v-bind:key="renderData" id="boxPlotChart1" class="chartClass"></div>
                        </div>
                    </div>-->

                            </div>
                        </div>

                    </div>

                    <!-- ============ TIME ============ -->
                    <div v-bind:class="'tab-pane fade ' + (selectedDashTab == 'timeTab' ? 'active show' : '')"
                        id="timeNav" role="tabpanel" aria-labelledby="nav-time-tab">
                        <div class="col-12">
                            <div class="row">
                                <!-- GROUP BY DAY OF WEEK -->
                                <div class="col-12 col-xl-4 mb-3">
                                    <div class="dailyCard">
                                        <h6>Group by Day of Week ({{ ratioCompute.shortName }})
                                        </h6>
                                        <!--<div class="text-center" v-if="!dashboardChartsMounted">
                                    <div class="spinner-border text-blue" role="status"></div>
                                </div>-->
                                        <div v-bind:key="renderData" id="barChartNegative3" class="chartClass"></div>
                                    </div>
                                </div>

                                <!-- GROUP BY TIMEFRAME -->
                                <div class="col-12 col-xl-4 mb-3">
                                    <div class="dailyCard">
                                        <h6>Group by Timeframe ({{ratioCompute.shortName}})
                                        </h6>
                                        <!--<div class="text-center" v-if="!dashboardChartsMounted">
                                    <div class="spinner-border text-blue" role="status"></div>
                                </div>-->
                                        <div v-bind:key="renderData" id="barChartNegative1" class="chartClass"></div>
                                    </div>
                                </div>

                                <!-- GROUP BY DURATION -->
                                <div class="col-12 col-xl-4 mb-3">
                                    <div class="dailyCard">
                                        <h6>Group by Duration ({{ ratioCompute.shortName }})
                                        </h6>
                                        <!--<div class="text-center" v-if="!dashboardChartsMounted">
                                    <div class="spinner-border text-blue" role="status"></div>
                                </div>-->
                                        <div v-bind:key="renderData" id="barChartNegative2" class="chartClass"></div>
                                    </div>
                                </div>


                                <!-- SCATTER WINS
                                <div class="col-12">
                                    <div class="dailyCard">
                                        <h6>Scatter Wins</h6>
                                        <div v-bind:key="renderData" id="scatterChart1" class="chartClass"></div>
                                    </div>
                                </div>

                                SCATTER LOSSES 
                                <div class="col-12">
                                    <div class="dailyCard">
                                        <h6>Scatter Losses</h6>
                                        <div v-bind:key="renderData" id="scatterChart2" class="chartClass"></div>
                                    </div>
                                </div>-->

                            </div>
                        </div>
                    </div>

                    <!-- ============ TRADES ============ -->
                    <div v-bind:class="'tab-pane fade ' + (selectedDashTab == 'tradesTab' ? 'active show' : '')"
                        id="tradesNav" role="tabpanel" aria-labelledby="nav-trades-tab">
                        <div class="col-12">
                            <div class="row">

                                <!-- GROUP BY TRADES -->
                                <div class="col-12 col-xl-6 mb-3">
                                    <div class="dailyCard">
                                        <h6>Group by Trades ({{ ratioCompute.shortName }})</h6>
                                        <!--<div class="text-center" v-if="!dashboardChartsMounted">
                                    <div class="spinner-border text-blue" role="status"></div>
                                </div>-->
                                        <div v-bind:key="renderData" id="barChartNegative4" class="chartClass"></div>
                                    </div>
                                </div>

                                <!-- GROUP BY EXECUTIONS -->
                                <div class="col-12 col-xl-6 mb-3">
                                    <div class="dailyCard">
                                        <h6>Group by Executions ({{ ratioCompute.shortName }})</h6>
                                        <!--<div class="text-center" v-if="!dashboardChartsMounted">
                                    <div class="spinner-border text-blue" role="status"></div>
                                </div>-->
                                        <div v-bind:key="renderData" id="barChartNegative7" class="chartClass"></div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>

                    <!-- ============ SETUPS ============ -->
                    <div v-bind:class="'tab-pane fade ' + (selectedDashTab == 'setupsTab' ? 'active show' : '')"
                        id="setupsNav" role="tabpanel" aria-labelledby="nav-setups-tab">
                        <div class="col-12">
                            <div class="row">

                                <!-- GROUP BY POSITION -->
                                <div class="col-12 col-xl-6 mb-3">
                                    <div class="dailyCard">
                                        <h6>Group by Position ({{ ratioCompute.shortName }})</h6>
                                        <div class="text-center" v-if="!dashboardChartsMounted">
                                            <div class="spinner-border text-blue" role="status"></div>
                                        </div>
                                        <div v-bind:key="renderData" id="barChartNegative17" class="chartClass"></div>
                                    </div>
                                </div>

                                <!-- GROUP BY TAGS -->
                                <div class="col-12 col-xl-6 mb-3">
                                    <div class="dailyCard">
                                        <h6>Group by Tag ({{ ratioCompute.shortName }})</h6>
                                        <div class="text-center" v-if="!dashboardChartsMounted">
                                            <div class="spinner-border text-blue" role="status"></div>
                                        </div>
                                        <div v-bind:key="renderData" id="barChartNegative18" class="chartClass"></div>
                                    </div>
                                </div>

                                <!-- GROUP BY TAG COMBINATION -->
                                <div class="col-12 col-xl-6 mb-3" v-for="obj in barChartNegativeTagGroups">
                                    <div class="dailyCard">
                                        <h6>Group by Tag Group - {{ obj.name }} ({{ ratioCompute.shortName }})</h6>
                                        <div class="text-center" v-if="!dashboardChartsMounted">
                                            <div class="spinner-border text-blue" role="status"></div>
                                        </div>
                                        <div v-bind:key="renderData" :id="'barChartNegative'+obj.id" class="chartClass"></div>
                                    </div>
                                </div>

                            </div>
                        </div>
                    </div>

                    <!-- ============ FINANCIALS ============ -->
                    <div v-bind:class="'tab-pane fade ' + (selectedDashTab == 'financialsTab' ? 'active show' : '')"
                        id="financialsNav" role="tabpanel" aria-labelledby="nav-financials-tab">
                        <div class="col-12">
                            <div class="row">

                                <!-- GROUP BY SYMBOL -->
                                <div class="col-12 col-xl-6 mb-3">
                                    <div class="dailyCard">
                                        <h6>Group by Symbol ({{ ratioCompute.shortName }})</h6>
                                        <!--<div class="text-center" v-if="!dashboardChartsMounted">
                                    <div class="spinner-border text-blue" role="status"></div>
                                </div>-->
                                        <div v-bind:key="renderData" id="barChartNegative16" class="chartClass"></div>
                                    </div>
                                </div>

                                <!-- GROUP BY FLOAT
                        <div class="col-12 col-xl-4 mb-3">
                            <div class="dailyCard">
                                <h6>Group by Share Float</h6>
                                <div class="text-center" v-if="!dashboardChartsMounted">
                                    <div class="spinner-border text-blue" role="status"></div>
                                </div>
                                <div v-bind:key="renderData" id="barChartNegative12" class="chartClass"></div>
                            </div>
                        </div>-->

                                <!-- GROUP BY MARKET CAP
                        <div class="col-12 col-xl-4 mb-3">
                            <div class="dailyCard">
                                <h6>Group by Market Cap</h6>
                                <div class="text-center" v-if="!dashboardChartsMounted">
                                    <div class="spinner-border text-blue" role="status"></div>
                                </div>
                                <div v-bind:key="renderData" id="barChartNegative14" class="chartClass"></div>
                            </div>
                        </div>-->

                                <!-- GROUP BY ENTRYPRICE -->
                                <div class="col-12 col-xl-6 mb-3">
                                    <div class="dailyCard">
                                        <h6>Group by Entry Price ({{ ratioCompute.shortName }})</h6>
                                        <!--<div class="text-center" v-if="!dashboardChartsMounted">
                                    <div class="spinner-border text-blue" role="status"></div>
                                </div>-->
                                        <div v-bind:key="renderData" id="barChartNegative13" class="chartClass"></div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>

                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
/* Equity chart: show/hide the deposit and withdrawal marks (same hues as the marks). */
.flowToggle {
    font-size: 0.75rem;
    border: 1px solid rgba(255, 255, 255, 0.15);
    color: rgba(255, 255, 255, 0.45);
    background: transparent;
}
.flowToggle.dep.active { color: #00CA73; border-color: #00CA73; }
.flowToggle.wd.active { color: #c084fc; border-color: #c084fc; }

/* Hero stat tiles (Total Trades / Profit / Win Rate) — bigger + emphasized. */
.statCardHero {
    min-height: 7rem;
    padding: 1.1rem 1rem;
    border: 1px solid var(--border-strong);
    background: rgba(255, 255, 255, 0.04);
}

.statCardHero .heroValue {
    font-size: 2.1rem;
    line-height: 1.1;
}

.statCardHero .dashInfoTitle {
    font-size: 0.8rem;
    text-transform: uppercase;
    opacity: 0.85;
}

@media (max-width: 767px) {
    .statCardHero {
        min-height: 5rem;
        padding: 0.8rem 0.6rem;
    }

    .statCardHero .heroValue {
        font-size: 1.6rem;
    }
}

/* Secondary stat tiles — quieter than the hero row. */
.statCardSub {
    opacity: 0.9;
}

.statCardSub .titleWithDesc {
    font-size: 1.1rem;
}

.acctCard {
    padding: 1rem 1.25rem;
}

.acctHead {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-bottom: 0.85rem;
    padding-bottom: 0.75rem;
    border-bottom: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.1));
}

.acctBroker {
    font-weight: 700;
    font-size: 1rem;
    color: var(--white-87, rgba(255, 255, 255, 0.87));
}

.acctLogin {
    font-weight: 600;
    font-size: 0.85rem;
    color: var(--white-70, rgba(255, 255, 255, 0.6));
    font-variant-numeric: tabular-nums;
}

.acctStats {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 0.75rem;
}

@media (max-width: 576px) {
    .acctStats {
        grid-template-columns: repeat(2, 1fr);
    }
}

.acctStat {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
}

.acctStatLabel {
    font-size: 0.72rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--white-50, rgba(255, 255, 255, 0.45));
}

.acctStatVal {
    font-weight: 800;
    font-size: 1.2rem;
    color: var(--white-87, rgba(255, 255, 255, 0.87));
    font-variant-numeric: tabular-nums;
}

.acctPos {
    color: #16a34a;
}

.acctNeg {
    color: #dc2626;
}

/* Equal-height, vertically-centered stat cards so rows line up (no jagged
   bottoms when a card's value/label wraps to a different height). Account
   snapshot card keeps its own layout. */
.dailyCard:not(.acctCard) {
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
}

/* Names the window the deposit/withdraw figures cover -- without it they read as
   lifetime totals, which is exactly what they no longer are under a profile. */
.acctScope {
    font-size: 0.7rem;
    color: var(--white-60);
    background: rgba(47, 155, 255, 0.14);
    padding: 0.1rem 0.4rem;
    border-radius: 0.25rem;
    margin-left: 0.5rem;
}

</style>
