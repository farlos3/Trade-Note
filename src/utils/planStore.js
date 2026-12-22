/**
 * Multiple trading plans, each identified by a numeric ID (Plan 1, Plan 2, ...),
 * shared between the Trading Plan and Plan vs Actual pages so switching plans on
 * one page is reflected on the other. Saved on the user record (_User.tradingPlans)
 * so a plan follows the login to any browser; localStorage is only the instant
 * first paint and the offline fallback.
 *
 * Deliberately empty by default — nothing is ever computed from made-up numbers.
 */
import { reactive, computed, watch } from 'vue'
import dayjs from 'dayjs'
import Parse from 'parse/dist/parse.min.js'
import { currentUser } from '../stores/globals.js'

const KEY = 'tradenote_plans_v1'
const LEGACY_KEY = 'tradenote_plan_settings' // pre-multi-plan single settings blob

function blankPlan(id) {
    return {
        id,
        name: `Plan ${id}`,
        startDate: dayjs().format('YYYY-MM-DD'),
        startBalance: '',
        horizonMonths: '',
        dailyPct: '',
        // 'pct' compounds a percentage of the balance; 'amount' targets a flat sum
        // every trading day. Two different goals -- growing an account versus
        // earning a wage from it -- and a percentage cannot express the second.
        targetMode: 'pct',
        dailyAmount: '',
        goalBalance: '',
        // Optional stepped daily target: { id, from, pct }. Once the balance
        // reaches `from`, switch to `pct` %/day (highest reached level wins).
        // Below the first level, the flat dailyPct applies. Empty = flat only.
        tiers: [],
        // Ad-hoc deposits: { id, date: 'YYYY-MM-DD', amount }. No fixed cadence —
        // add one whenever you actually put money in.
        deposits: [],
        // Ad-hoc withdrawals: { id, date, amount, note }. Money taken out mid-way,
        // with a note for what it was for.
        withdrawals: [],
        // Recurring cost of running the operation itself -- hosting, the VPS the
        // terminal sits on, data. Money that leaves every month whether or not a
        // trade is taken, and which never appears in the account's own cash flows
        // because it is paid from somewhere else.
        //
        // A LIST, not one number: the bill is several things (a web deploy, the box
        // MT5 runs on, a data feed) and one figure cannot say which of them is
        // worth cutting when the total turns out to exceed what the account makes.
        // Each entry is { id, label, amount } and the monthly cost is their sum.
        fixedCosts: [],
        // Superseded by fixedCosts; kept so an older plan's single figure can be
        // migrated on load rather than silently dropped (see load()).
        fixedCostMonthly: '',
        // Translates the $/day target into pips/day, using the same pip-size /
        // contract-size conventions as manual order entry (see addOrder.js).
        symbol: 'XAUUSD',
        lotSize: '',
        // SL distance (pips) the trader lets a trade run to. Set: lot = risk / (SL x $/pip), TP = SL x RR.
        slPips: '',
        slSteps: {},
        // Reward:risk per trade (1:rr). Blank = 1:1, SL as far as TP.
        rr: '',
        // What the trader types: risk per trade, % of balance. The profit target
        // tradePct = risk x RR is derived from it (Plan.vue keeps it in step).
        riskPct: '',
        // Per-trade growth plan fields (used by Trading Plan). Kept separate from
        // dailyPct/dailyAmount/horizonMonths so Plan vs Actual keeps its daily benchmark.
        tradeTargetMode: 'pct',
        tradePct: '',
        tradeAmount: '',
        horizonTrades: '',
        tradeTiers: [],
        // The reverse direction: a pip distance to size the lot FROM -- "make the
        // target (e.g. 10% of the account) over this many pips". Blank means
        // "show me the options" rather than "no sizing".
        targetPips: '',
        // Trades explicitly skipped from this plan's History tracker (array of trade.id).
        excludedTradeIds: [],
        // Groups of position IDs merged into a single plan trade step (array of string[]).
        tradeGroups: [],
    }
}

function load() {
    try {
        const raw = JSON.parse(localStorage.getItem(KEY))
        if (raw && Array.isArray(raw.plans) && raw.plans.length) return raw
    } catch {
        // fall through to legacy migration / fresh state
    }

    // One-time migration from the single-plan settings this replaced. Deposits
    // there were cadence-based (amount + every week/month) with no explicit
    // dates, so they can't be converted to ad-hoc entries — only the balance
    // and rate fields carry over; deposits start empty on the migrated plan.
    try {
        const legacy = JSON.parse(localStorage.getItem(LEGACY_KEY))
        if (legacy) {
            const p = blankPlan(1)
            p.startBalance = legacy.startBalance ?? ''
            p.horizonMonths = legacy.horizonMonths ?? ''
            p.dailyPct = legacy.dailyPct ?? ''
            p.goalBalance = legacy.goalBalance ?? ''
            return { plans: [p], activePlanId: 1, nextId: 2 }
        }
    } catch {
        // fall through to fresh state
    }

    return { plans: [blankPlan(1)], activePlanId: 1, nextId: 2 }
}

/** Backfill any fields added after a plan was first saved (e.g. symbol/lotSize),
 * so older persisted plans don't silently miss new features. */
function normalize(raw) {
    const template = blankPlan(0)
    raw.plans = raw.plans.map((p) => {
        const plan = { ...template, ...p, id: p.id }
        if (!Array.isArray(plan.excludedTradeIds)) plan.excludedTradeIds = []
        if (!Array.isArray(plan.tradeGroups)) plan.tradeGroups = []
        // A plan written before fixedCosts existed carries a single
        // fixedCostMonthly. Promote it to one row so the number the trader typed
        // survives the change instead of quietly reading as zero.
        if (!plan.fixedCosts.length && String(plan.fixedCostMonthly || '').trim()) {
            plan.fixedCosts = [{ id: Date.now() + Math.random(), label: 'Running cost', amount: plan.fixedCostMonthly }]
        }
        // Plans from before risk was the input: risk = the saved target / RR, so the target is unchanged.
        const rr = Number(plan.rr) > 0 ? Number(plan.rr) : 1
        if (!String(plan.riskPct ?? '').trim() && Number(plan.tradePct) > 0) plan.riskPct = String(Math.round((plan.tradePct / rr) * 1000) / 1000)
        // The $-per-trade mode is gone: every plan is % of balance.
        plan.tradeTargetMode = 'pct'
        return plan
    })
    return raw
}

const state = reactive(normalize(load()))

export const plans = computed(() => state.plans)

export const activePlanId = computed({
    get: () => state.activePlanId,
    set: (id) => { if (state.plans.some((p) => p.id === id)) state.activePlanId = id },
})

export const activePlan = computed(
    () => state.plans.find((p) => p.id === state.activePlanId) || state.plans[0],
)

export function createPlan() {
    const id = state.nextId++
    const p = blankPlan(id)
    state.plans.push(p)
    state.activePlanId = id
    return p
}

/** Never deletes the last remaining plan — there must always be one to edit. */
export function deletePlan(id) {
    if (state.plans.length <= 1) return
    const idx = state.plans.findIndex((p) => p.id === id)
    if (idx === -1) return
    state.plans.splice(idx, 1)
    if (state.activePlanId === id) state.activePlanId = state.plans[0].id
}

export function renamePlan(id, name) {
    const p = state.plans.find((p) => p.id === id)
    if (p) p.name = (name || '').trim() || `Plan ${id}`
}

export function addDeposit(plan) {
    plan.deposits.push({ id: Date.now() + Math.random(), date: dayjs().format('YYYY-MM-DD'), amount: '' })
}

export function removeDeposit(plan, depositId) {
    const idx = plan.deposits.findIndex((d) => d.id === depositId)
    if (idx !== -1) plan.deposits.splice(idx, 1)
}

export function addFixedCost(plan) {
    if (!Array.isArray(plan.fixedCosts)) plan.fixedCosts = []
    plan.fixedCosts.push({ id: Date.now() + Math.random(), label: '', amount: '' })
}

export function removeFixedCost(plan, costId) {
    const idx = plan.fixedCosts.findIndex((c) => c.id === costId)
    if (idx !== -1) plan.fixedCosts.splice(idx, 1)
}

export function addWithdrawal(plan) {
    if (!Array.isArray(plan.withdrawals)) plan.withdrawals = []
    plan.withdrawals.push({ id: Date.now() + Math.random(), date: dayjs().format('YYYY-MM-DD'), amount: '', note: '' })
}

export function removeWithdrawal(plan, withdrawalId) {
    const idx = plan.withdrawals.findIndex((w) => w.id === withdrawalId)
    if (idx !== -1) plan.withdrawals.splice(idx, 1)
}

export function addTier(plan) {
    if (!Array.isArray(plan.tiers)) plan.tiers = []
    plan.tiers.push({ id: Date.now() + Math.random(), from: '', pct: '' })
}

export function removeTier(plan, tierId) {
    const idx = plan.tiers.findIndex((t) => t.id === tierId)
    if (idx !== -1) plan.tiers.splice(idx, 1)
}

export function addTradeTier(plan) {
    if (!Array.isArray(plan.tradeTiers)) plan.tradeTiers = []
    plan.tradeTiers.push({ id: Date.now() + Math.random(), from: '', pct: '' })
}

export function removeTradeTier(plan, tierId) {
    const idx = plan.tradeTiers.findIndex((t) => t.id === tierId)
    if (idx !== -1) plan.tradeTiers.splice(idx, 1)
}

export function isTradeExcluded(plan, tradeId) {
    if (!plan || !tradeId || !Array.isArray(plan.excludedTradeIds)) return false
    return plan.excludedTradeIds.includes(String(tradeId))
}

export function removeTradeFromGroup(plan, tradeId) {
    if (!plan || !tradeId || !Array.isArray(plan.tradeGroups)) return
    const id = String(tradeId)
    plan.tradeGroups = plan.tradeGroups
        .map((g) => (Array.isArray(g) ? g.map(String).filter((x) => x !== id) : []))
        .filter((g) => g.length >= 2)
}

export function toggleTradeExcluded(plan, tradeId) {
    if (!plan || !tradeId) return
    if (!Array.isArray(plan.excludedTradeIds)) plan.excludedTradeIds = []
    const id = String(tradeId)
    const idx = plan.excludedTradeIds.indexOf(id)
    if (idx === -1) {
        plan.excludedTradeIds.push(id)
        removeTradeFromGroup(plan, id)
    } else {
        plan.excludedTradeIds.splice(idx, 1)
    }
}

export function excludeTradeIds(plan, tradeIds) {
    if (!plan || !Array.isArray(tradeIds)) return
    if (!Array.isArray(plan.excludedTradeIds)) plan.excludedTradeIds = []
    for (const rawId of tradeIds) {
        const id = String(rawId)
        if (!plan.excludedTradeIds.includes(id)) plan.excludedTradeIds.push(id)
        removeTradeFromGroup(plan, id)
    }
}

export function mergeTradesInPlan(plan, tradeIds) {
    if (!plan || !Array.isArray(tradeIds)) return
    const incoming = [...new Set(tradeIds.map(String).filter(Boolean))]
    if (incoming.length < 2) return
    if (!Array.isArray(plan.tradeGroups)) plan.tradeGroups = []
    if (!Array.isArray(plan.excludedTradeIds)) plan.excludedTradeIds = []

    const combined = new Set(incoming)
    const kept = []
    for (const g of plan.tradeGroups) {
        if (!Array.isArray(g)) continue
        const norm = g.map(String).filter(Boolean)
        if (norm.some((id) => combined.has(id))) {
            for (const id of norm) combined.add(id)
        } else if (norm.length >= 2) {
            kept.push(norm)
        }
    }
    kept.push([...combined])
    plan.tradeGroups = kept
    plan.excludedTradeIds = plan.excludedTradeIds.filter((id) => !combined.has(String(id)))
}

export function unmergeTradeGroup(plan, memberIds) {
    if (!plan || !Array.isArray(plan.tradeGroups) || !Array.isArray(memberIds)) return
    const target = new Set(memberIds.map(String))
    plan.tradeGroups = plan.tradeGroups.filter((g) => {
        if (!Array.isArray(g)) return false
        return !g.some((id) => target.has(String(id)))
    })
}

/*********************
 * DATABASE COPY (_User.tradingPlans)
 * On login the record wins: a new browser shows the plans saved from any other.
 * Until it has been read nothing is written back, or a fresh browser's blank
 * default plan would overwrite the real ones. A record with no plans yet takes
 * this browser's plans if they hold anything (the one-time move off localStorage).
 * Last write wins between two browsers editing at once.
 *********************/
const DB_FIELD = 'tradingPlans'
let dbLoadedFor = null   // user id whose record has been read
let lastSavedJson = ''
let saveTimer = null

const hasContent = (s) => s.plans.some((p) =>
    ['startBalance', 'goalBalance', 'tradePct', 'tradeAmount', 'dailyPct', 'dailyAmount'].some((k) => String(p[k] ?? '').trim())
    || (p.tradeGroups || []).length || (p.excludedTradeIds || []).length)

function saveToDb() {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(async () => {
        const user = Parse.User.current()
        if (!user || dbLoadedFor !== user.id) return
        const json = JSON.stringify(state)
        if (json === lastSavedJson) return
        try {
            user.set(DB_FIELD, JSON.parse(json))
            await user.save()
            lastSavedJson = json
        } catch (e) {
            console.error(' -> Could not save trading plans', e)   // localStorage still has them
        }
    }, 800)
}

// Set once this browser's plans have gone into the record; after that the record wins.
const SYNCED_KEY = KEY + '_synced_user'

// A plan's content without its id, to spot one the record already holds.
const planKey = (p) => JSON.stringify({ ...p, id: 0 })
const hasPlanContent = (p) => hasContent({ plans: [p] })

async function loadFromDb() {
    const user = Parse.User.current()
    if (!user || dbLoadedFor === user.id) return
    try { await user.fetch() } catch { return }   // offline: keep the local copy, retry next login
    const remote = user.get(DB_FIELD)
    dbLoadedFor = user.id
    let synced = false
    try { synced = localStorage.getItem(SYNCED_KEY) === user.id } catch { /* ignore */ }
    if (remote && Array.isArray(remote.plans) && remote.plans.length) {
        // Keep what this browser had, in case it held edits never saved to the record.
        try { localStorage.setItem(KEY + '_before_db', JSON.stringify(state)) } catch { /* ignore */ }
        const loaded = normalize(JSON.parse(JSON.stringify(remote)))
        if (!synced) {
            // First visit from this browser: its own plans join the record's instead
            // of being replaced by them (renumbered so ids never clash).
            const known = new Set(loaded.plans.map(planKey))
            for (const p of state.plans) {
                if (!hasPlanContent(p) || known.has(planKey(p))) continue
                loaded.plans.push({ ...JSON.parse(JSON.stringify(p)), id: loaded.nextId++ })
            }
        }
        lastSavedJson = JSON.stringify(normalize(JSON.parse(JSON.stringify(remote))))
        state.plans = loaded.plans
        state.activePlanId = loaded.activePlanId
        state.nextId = loaded.nextId
    } else if (hasContent(state)) {
        saveToDb()
    }
    try { localStorage.setItem(SYNCED_KEY, user.id) } catch { /* ignore */ }
}

watch(() => currentUser.value && currentUser.value.objectId, (id) => { if (id) loadFromDb() }, { immediate: true })

watch(state, () => {
    try {
        localStorage.setItem(KEY, JSON.stringify(state))
    } catch {
        // storage unavailable (private mode / quota) — plans still work in-session
    }
    saveToDb()
}, { deep: true })
