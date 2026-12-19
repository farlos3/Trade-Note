<script setup>
// Losses in a row at a fixed risk %: balance left, drawdown, and the chance of such a run.
import { computed } from 'vue'
import { lossStreakDD, lossesToDD, streakChance } from '../utils/riskSim'
import { fmt } from '../utils/planMath'

const props = defineProps({
    start: { type: Number, required: true },
    riskPct: { type: Number, required: true },
    winRate: { type: Number, default: null },  // %; no win rate = no chance column
    trades: { type: Number, default: null },   // horizon for the chance; null = 100
})

const s = computed(() => {
    const r = props.riskPct
    const n = props.trades > 0 ? props.trades : 100
    const toHalf = lossesToDD(r, 50), toQuarter = lossesToDD(r, 75)
    const q = props.winRate != null ? 1 - props.winRate / 100 : null
    const last = Math.min(Math.max(toQuarter ?? 10, 5), 15)
    const rows = Array.from({ length: last }, (_, i) => {
        const k = i + 1, dd = lossStreakDD(r, k)
        return { k, dd, left: props.start * (1 - dd / 100), chance: q != null ? streakChance(n, q, k) * 100 : null }
    })
    return { n, toHalf, toQuarter, rows }
})
</script>

<template>
    <div class="lsSub">
        <div class="lsTitle">
            Losses in a row <span class="text-muted">({{ riskPct }}% risk from {{ fmt(start) }})</span>
            · −50% after <b>{{ s.toHalf }}</b> · −75% after <b>{{ s.toQuarter }}</b>
            <slot name="title-extra" />
        </div>
        <table class="lsTable">
            <thead><tr><th>Losses</th><th>Balance left</th><th>Lost</th><th>Drawdown</th><th v-if="winRate != null">Chance in {{ s.n }} trades</th></tr></thead>
            <tbody>
                <tr v-for="row in s.rows" :key="row.k" :class="{ mine: row.k === s.toHalf }">
                    <td>{{ row.k }}</td>
                    <td>{{ fmt(row.left) }}</td>
                    <td class="redTrade">−{{ fmt(start - row.left) }}</td>
                    <td :class="row.dd >= 50 ? 'redTrade' : ''">−{{ fmt(row.dd, 1) }}%</td>
                    <td v-if="winRate != null">{{ row.chance >= 99.95 ? '~100' : fmt(row.chance, 1) }}%</td>
                </tr>
            </tbody>
        </table>
        <div class="txt-small text-muted mt-1">
            Each loss takes {{ riskPct }}% of what is left, so the balance never hits 0; it falls below a tradable size first.
            <template v-if="winRate != null">Chance = at least one such run at win rate {{ fmt(winRate, 1) }}% over {{ s.n }} trades.</template>
        </div>
    </div>
</template>

<style scoped>
.lsSub {
    border: 1px solid rgba(255, 255, 255, 0.06);
    background-color: rgba(255, 255, 255, 0.02);
    border-radius: 0.5rem;
    padding: 0.75rem 0.9rem;
}
.lsTitle { font-weight: 600; font-size: 0.85rem; margin-bottom: 0.5rem; }
.lsTable { width: 100%; font-size: 0.82rem; font-variant-numeric: tabular-nums; }
.lsTable th { font-weight: 500; opacity: 0.6; padding: 0.3rem 0.4rem; text-align: right; }
.lsTable td { padding: 0.3rem 0.4rem; text-align: right; border-top: 1px solid rgba(255, 255, 255, 0.05); }
.lsTable th:first-child, .lsTable td:first-child { text-align: left; }
.lsTable tr.mine td { background: rgba(47, 155, 255, 0.08); }
</style>
