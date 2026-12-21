<script setup>
import { onBeforeMount, onMounted, onUnmounted, computed, reactive, ref } from 'vue';
import Filters from '../components/Filters.vue'
import SpinnerLoadingPage from '../components/SpinnerLoadingPage.vue';
import Calendar from '../components/Calendar.vue';
import Screenshot from '../components/Screenshot.vue'

import { spinnerLoadingPage, calendarData, filteredTrades, screenshots, diaries, modalDailyTradeOpen, amountCase, markerAreaOpen, screenshot, tradeScreenshotChanged, excursion, tradeExcursionChanged, spinnerSetups, spinnerSetupsText, tradeExcursionId, tradeExcursionDateUnix, hasData, tradeId, excursions, saveButton, itemTradeIndex, tradeIndex, tradeIndexPrevious, spinnerLoadMore, endOfList, selectedGrossNet, availableTags, tradeTagsChanged, tagInput, tags, tradeTags, showTagsList, selectedTagIndex, tradeTagsId, tradeTagsDateUnix, newTradeTags, notes, tradeNote, tradeNoteChanged, tradeReason, tradeReasonChanged, tradeNoteDateUnix, tradeNoteId, availableTagsArray, timeZoneTrade, screenshotsInfos, idCurrentType, idCurrentNumber, tabGettingScreenshots, currentUser, apis, satisfactionTradeArray, satisfactionArray } from '../stores/globals';

import { useCreatedDateFormat, useTwoDecCurrencyFormat, useTimeFormat, useTimeDuration, useMountDaily, useRefreshDailyData, useGetSelectedRange, useLoadMore, useCheckVisibleScreen, useDecimalsArithmetic, useInitTooltip, useDateCalFormat, useSwingDuration, useStartOfDay, useInitTab } from '../utils/utils';
import { useJournalUpdates } from '../utils/journalStream';
import { loadEntryChecklists } from '../utils/entryChecklist';

import { useSetupImageUpload, useSaveScreenshot, useGetScreenshots } from '../utils/screenshots';

import { useGetExcursions, useGetTags, useGetAvailableTags, useUpdateAvailableTags, useUpdateTags, useFindHighestIdNumber, useFindHighestIdNumberTradeTags, useUpdateNote, useGetNotes, useGetTagInfo, useCreateAvailableTagsArray, useFilterSuggestions, useTradeTagsChange, useFilterTags, useToggleTagsDropdown, useResetTags, useDailySatisfactionChange, useSaveDayNote, useSaveWeekNote } from '../utils/daily';

import { useCandlestickChart } from '../utils/charts';

import { useGetMFEPrices } from '../utils/addTrades';
import { dayFiles } from '../stores/globals';
import { useUploadDayFile, useDeleteDayFile, useGetDayFiles, useDayFilesFor } from '../utils/dayFiles';
import { usePlanTracker } from '../utils/usePlanTracker';
import { fmt, fmtCompact, lotForDollars, floorLot, LOT_STEP, pnlClass } from '../utils/planMath';

const {
    plan: activePlan, projection: planProjection, tracker: planTracker,
    toggleSkipTrade, mergeTrades: mergePlanTrades, unmergeTrades: unmergePlanTrades,
} = usePlanTracker();

const selectedPlanTradeIds = ref([]);
const activeSelectedPlanIds = computed(() =>
    selectedPlanTradeIds.value.filter((id) => planTracker.value.tradeMap[id]?.status === 'tracked'),
);

function isPlanTradeSelected(tradeId) {
    return selectedPlanTradeIds.value.includes(String(tradeId));
}

function togglePlanTradeSelected(tradeId) {
    const id = String(tradeId);
    if (selectedPlanTradeIds.value.includes(id)) {
        selectedPlanTradeIds.value = selectedPlanTradeIds.value.filter((x) => x !== id);
    } else {
        selectedPlanTradeIds.value = [...selectedPlanTradeIds.value, id];
    }
}

function mergeSelectedPlanTrades() {
    if (activeSelectedPlanIds.value.length < 2) return;
    mergePlanTrades(activeSelectedPlanIds.value);
    selectedPlanTradeIds.value = [];
}

function clearPlanTradeSelection() {
    selectedPlanTradeIds.value = [];
}

function planEntryForTrade(trade) {
    if (!trade || trade.openPosition || trade.tradesCount === 0) return null;
    return planTracker.value.tradeMap[String(trade.id)] || null;
}

const planGoalAmount = computed(() => {
    const g = Number(activePlan.value?.goalBalance);
    return Number.isFinite(g) && g > 0 ? g : null;
});

const planProgressBarPct = computed(() => {
    const p = planTracker.value.progressToGoalPct;
    if (p == null || !Number.isFinite(p)) return 0;
    return Math.max(0, Math.min(100, p));
});

const nextPlanLotHint = computed(() => {
    const nextDollars = planTracker.value.nextTrade?.targetDollars;
    const pips = Number(activePlan.value?.targetPips);
    if (!(nextDollars > 0) || !(pips > 0)) return null;
    const lot = floorLot(lotForDollars(nextDollars, pips, activePlan.value?.symbol));
    return {
        pips,
        lot: lot >= LOT_STEP ? lot : null,
        symbol: activePlan.value?.symbol || 'symbol',
    };
});

// Day-summary file (whole-day PDF): read the picked file and upload it for the day.
async function onDayFileChange(event, dateUnixDay) {
    const files = event.target && event.target.files
    if (files && files.length) await useUploadDayFile(files, dateUnixDay)
    if (event.target) event.target.value = ''
}

/* History grouping: the per-day cards are unchanged, but a Weekly/Monthly filter
   inserts a group header (with a P&L + trade-count subtotal) above the first day
   of each week/month. Subtotals cover the days currently loaded in the list. */
const historyGroup = ref('daily')   // 'daily' | 'weekly' | 'monthly'

function historyGroupKey(dateUnix) {
    if (historyGroup.value === 'daily') return null
    const d = dayjs.unix(dateUnix).tz(timeZoneTrade.value)
    return historyGroup.value === 'weekly' ? `${d.isoWeekYear()}-W${d.isoWeek()}` : d.format('YYYY-MM')
}

function historyGroupLabel(dateUnix) {
    const d = dayjs.unix(dateUnix).tz(timeZoneTrade.value)
    if (historyGroup.value === 'weekly') return 'Week of ' + d.startOf('isoWeek').format('MMM D, YYYY')
    return d.format('MMMM YYYY')
}

// Aggregate loaded days into their week/month buckets once (O(1) lookups below).
const historyGroups = computed(() => {
    const m = {}
    if (historyGroup.value === 'daily') return m
    const field = amountCase.value + 'Proceeds'
    for (const t of filteredTrades) {
        const k = historyGroupKey(t.dateUnix)
        if (!m[k]) m[k] = { net: 0, trades: 0 }
        m[k].net += Number(t.pAndL?.[field] || 0)
        m[k].trades += Number(t.pAndL?.trades || 0)
    }
    return m
})

function historyGroupSubtotal(dateUnix) {
    return historyGroups.value[historyGroupKey(dateUnix)] || { net: 0, trades: 0 }
}

// First day of its week/month in the current list order -> render the header.
function isGroupStart(index) {
    if (historyGroup.value === 'daily') return false
    if (index === 0) return true
    return historyGroupKey(filteredTrades[index - 1].dateUnix) !== historyGroupKey(filteredTrades[index].dateUnix)
}

/* MODULES */
import Parse from 'parse/dist/parse.min.js'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc.js'
dayjs.extend(utc)
import isoWeek from 'dayjs/plugin/isoWeek.js'
dayjs.extend(isoWeek)
import timezone from 'dayjs/plugin/timezone.js'
dayjs.extend(timezone)
import duration from 'dayjs/plugin/duration.js'
dayjs.extend(duration)
import updateLocale from 'dayjs/plugin/updateLocale.js'
dayjs.extend(updateLocale)
import localizedFormat from 'dayjs/plugin/localizedFormat.js'
dayjs.extend(localizedFormat)
import customParseFormat from 'dayjs/plugin/customParseFormat.js'
dayjs.extend(customParseFormat)
import axios from 'axios'
import { useAuthHeaders } from '../utils/apiAuth'
import { useCreateOHLCV } from '../utils/addTrades';


const dailyTabs = [{
    id: "trades",
    label: "Trades",
    target: "#tradesNav"
},
{
    id: "blotter",
    label: "Blotter",
    target: "#blotterNav"
},
{
    id: "screenshots",
    label: "Screenshots",
    target: "#screenshotsNav"
},
{
    id: "diaries",
    label: "Diary",
    target: "#diariesNav"
},
]

let tradesModal = null
let tagsModal = null
let dayNoteModal = null
const dayNoteDateUnix = ref(null)

/* Both note boxes are UNCONTROLLED: a template ref, filled when the modal opens
   and read when Save is pressed, rather than v-model.
 *
 * v-model made every keystroke a reactive write owned by this component -- and
 * this component renders every day card, all ~240 trade rows and the charts, so
 * Vue re-ran that whole render function per character. Measured at ~165ms a
 * keystroke (worst 209ms) against 5,400 DOM nodes, which is exactly the typing lag
 * you feel. Nothing reads these values while typing; only Save does. Dropping the
 * binding takes the per-keystroke cost to zero, and also stops a re-render landing
 * in the middle of an IME composition, which matters for Thai input.
 */
const dayNoteEl = ref(null)

// Week note: single fixed target (the real current ISO week), not per-list-item like day notes.
let weekNoteModal = null
const weekNoteEl = ref(null)
const weekNoteDateUnix = computed(() => dayjs().tz(timeZoneTrade.value).startOf('isoWeek').unix())
const weekNoteExisting = computed(() => {
    const existing = notes.find((n) => n.tradeId === 'week' && n.dateUnix === weekNoteDateUnix.value)
    return (existing && existing.note) || ''
})
const weekNoteHasContent = computed(() => !!weekNoteExisting.value.trim())

// Display-only highlighting for the week note preview (raw text in DB/textarea stays untouched):
// red/bold on loss figures, green/bold on gain figures, amber/bold on the named risk callouts.
const WEEK_NOTE_HIGHLIGHT_KEYWORDS = ['Lot Size เกินกำหนด', 'Oversize', 'Revenge Trade', 'สรุป:', 'แพ้ตัวเอง', 'คุมไซส์ คุมอารมณ์']
function escapeHtml(str) {
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
const weekNoteHighlighted = computed(() => {
    let html = escapeHtml(weekNoteExisting.value)
    for (const kw of WEEK_NOTE_HIGHLIGHT_KEYWORDS) {
        html = html.split(escapeHtml(kw)).join(`<strong class="wnHi wnHiWarn">${escapeHtml(kw)}</strong>`)
    }
    html = html.replace(/-\$[\d,]+\.\d{2}/g, (m) => `<strong class="wnHi wnHiLoss">${m}</strong>`)
    html = html.replace(/\+\$[\d,]+\.\d{2}/g, (m) => `<strong class="wnHi wnHiGain">${m}</strong>`)
    return html
})

let tradeSatisfactionId
let tradeSatisfaction
let tradeSatisfactionDateUnix


let ohlcArray = [] // array used for charts
let ohlcv = [] // array used for MFE / excursion calculation (same as in addTrades.js)


const candlestickChartFailureMessage = ref(null)
const apiIndex = ref(-1)
const apiKey = ref(null)
const apiSource = ref(null)

/* Post-entry review: offer any trade that just synced in and has no checklist
   yet. Bounded to a recent lookback (unlike Live's open positions, which are
   always few and current) or a first-ever page load would queue up every trade
   ever imported instead of just what "just arrived". */
/* The saved entry review for each trade, keyed by the MT5 position id -- the same
   value the checklist stores as tradeId. Shown inline under its own order so the
   answers sit next to the trade they describe, rather than only in Diary's Entry
   reviews tab where they have to be matched up by hand. */
const entryReviews = ref({})
// Message count per day that has a Journal chat, so the card's AI Coach pill can show it.
const dayChatCounts = ref({})
async function loadDayChatCounts() {
    try {
        const { data } = await axios.get('/api/daychat/list', { headers: useAuthHeaders() })
        dayChatCounts.value = Object.fromEntries((data.chats || []).map((c) => [c.dateUnix, c.count]))
    } catch { /* the pill still works without counts */ }
}
const reviewFor = (trade) => (trade && trade.positionId) ? entryReviews.value[String(trade.positionId)] : null

/* Every review belonging to the orders of one day card, in the order they were
   entered. Driven off the day's own trades rather than the review timestamps, so a
   swing trade filed under this day shows its review here and only here -- matching
   whatever the Trades tab above is listing. */
const reviewsForDay = (itemTrade) => {
    const out = []
    const seen = new Set()
    for (const t of (itemTrade.trades || [])) {
        const r = reviewFor(t)
        if (r && !seen.has(r.objectId)) { seen.add(r.objectId); out.push(r) }
    }
    return out.sort((a, b) => a.dateUnix - b.dateUnix)
}

const REVIEW_EMOTION_COLORS = {
    calm: '#22c55e', confident: '#38bdf8', nervous: '#ef4444',
    excited: '#f59e0b', frustrated: '#94a3b8',
}

async function loadEntryReviews() {
    try {
        const rows = await loadEntryChecklists()
        const byId = {}
        rows.forEach((r) => { byId[String(r.tradeId)] = r })
        entryReviews.value = byId
    } catch (e) {
        console.error('could not load entry reviews', e)
    }
}

/* Nothing here asks for an entry review any more -- the popup that used to queue
   today's trades is gone. What stays is reviewFor/entryReviews above: reading the
   answers that were written while it existed back onto the day cards. */

onBeforeMount(async () => {

})
onMounted(async () => {
    await Promise.all([
        useMountDaily(),
        loadEntryReviews(),
        loadDayChatCounts(),
    ])
    await useGetDayFiles()
    await useInitTooltip()
    useCreateAvailableTagsArray()

    tradesModal = new bootstrap.Modal("#tradesModal")
    document.getElementById("tradesModal").addEventListener('shown.bs.modal', async (event) => {
        const caller = event.relatedTarget
        const index = caller.dataset.index
        const index2 = caller.dataset.indextwo
        clickTradesModal(index, index2, index2)
    })

    tagsModal = new bootstrap.Modal("#tagsModal")
    document.getElementById("tagsModal").addEventListener('shown.bs.modal', async (event) => {
        const caller = event.relatedTarget
        const index = caller.dataset.index
        clickTagsModal(index)
    })

    dayNoteModal = new bootstrap.Modal("#dayNoteModal")
    document.getElementById("dayNoteModal").addEventListener('shown.bs.modal', async (event) => {
        const caller = event.relatedTarget
        const index = caller.dataset.index
        const dateUnix = filteredTrades[index].dateUnix
        dayNoteDateUnix.value = dateUnix
        const existing = notes.find((n) => n.tradeId === 'day' && n.dateUnix === dateUnix)
        if (dayNoteEl.value) dayNoteEl.value.value = (existing && existing.note) || ''
    })

    weekNoteModal = new bootstrap.Modal("#weekNoteModal")
    document.getElementById("weekNoteModal").addEventListener('shown.bs.modal', async () => {
        if (weekNoteEl.value) weekNoteEl.value.value = weekNoteExisting.value
    })

    // History had no refresh at all: a trade synced while this page was open stayed
    // invisible until a manual reload. Now it appears as soon as the sync writes.
    unsubscribeJournal = useJournalUpdates(async () => {
        await useRefreshDailyData()
        await loadEntryReviews()
    })
})

let unsubscribeJournal = null
onUnmounted(() => {
    if (unsubscribeJournal) unsubscribeJournal()
})

async function saveDayNote() {
    await useSaveDayNote(dayNoteDateUnix.value, dayNoteEl.value ? dayNoteEl.value.value : '')
    dayNoteModal.hide()
}

async function saveWeekNote() {
    await useSaveWeekNote(weekNoteDateUnix.value, weekNoteEl.value ? weekNoteEl.value.value : '')
    weekNoteModal.hide()
}


/**************
 * MODAL INTERACTION
 ***************/
let loadScreenshots = false
let initCandleChart = true // needed to init or not candlestickCharts in useCandlestickChart

async function clickTradesModal(param1, param2, param3) {
    //param1 : itemTradeIndex : index inside filteredtrades. This is only defined on first click/when we open modal and not on next or previous
    //param2 : also called tradeIndex, is the index inside the trades (= index of itemTrade.trades)
    //param3 : tradeIndex back or next, so with -1 or +1. On modal open, param3 = param2
    //console.log(" param 3 "+JSON.stringify(param3))
    //console.log("param1 " + param1)
    //console.log("param2 " + param2)
    //console.log("param3 " + param3)
    //console.log(" clicking ")

    if (markerAreaOpen.value == true) {
        alert("Please save your screenshot annotation")
        return
    } else {
        await (spinnerSetups.value = true)

        if (tradeNoteChanged.value || tradeReasonChanged.value) {
            await useUpdateNote()
            await useGetNotes()
        }

        if (tradeExcursionChanged.value) {
            await updateExcursions()
        }

        if (tradeTagsChanged.value) {
            await Promise.all([useUpdateAvailableTags(), useUpdateTags()])
            await Promise.all([useGetTags(), useGetAvailableTags()])
            useCreateAvailableTagsArray()
        }

        if (tradeScreenshotChanged.value) {
            await useSaveScreenshot()
        }


        tradeNoteChanged.value = false
        tradeReasonChanged.value = false
        tradeExcursionChanged.value = false
        tradeScreenshotChanged.value = false
        tradeTagsChanged.value = false

        showTagsList.value = false


        if (param1 === undefined && param2 === undefined && param3 === undefined) {
            //console.log(" -> Closing Modal")
            await (spinnerSetups.value = false)

            itemTradeIndex.value = undefined
            tradeIndexPrevious.value = undefined
            tradeIndex.value = undefined

            tradeNoteChanged.value = false
            tradeExcursionChanged.value = false
            tradeScreenshotChanged.value = false
            tradeTagsChanged.value = false

            showTagsList.value = false

            tradesModal.hide()
            await (modalDailyTradeOpen.value = false) //this is important because we use itemTradeIndex on filteredTrades and if change month, this causes problems. So only show modal content when clicked on open modal/v-if
            await useInitTab("daily")
            loadScreenshots = false
            initCandleChart = true
        }
        else {
            //console.log(" -> Opening Modal or clicking next/back")
            itemTradeIndex.value = Number(param1)
            tradeIndexPrevious.value = Number(param2)
            tradeIndex.value = Number(param3)

            apiIndex.value = -1
            let databentoIndex = apis.findIndex(obj => obj.provider === "databento")
            let polygonIndex = apis.findIndex(obj => obj.provider === "polygon")

            if (databentoIndex > -1 && apis[databentoIndex].key != "") {
                apiIndex.value = databentoIndex
                apiSource.value = "databento"
            } else if (polygonIndex > -1 && apis[polygonIndex].key != "") {
                apiIndex.value = polygonIndex
                apiSource.value = "polygon"
            }

            let awaitClick = async () => {

                modalDailyTradeOpen.value = true

                if (loadScreenshots === false) {
                    let screenshotsDate = filteredTrades[param1].dateUnix

                    if (screenshots.length == 0 || (screenshots.length > 0 && screenshots[0].dateUnixDay != screenshotsDate)) {
                        console.log("  --> getting Screenshots")
                        await useGetScreenshots(true, screenshotsDate)
                    } else {
                        console.log("  --> Screenshots already stored")
                    }
                    loadScreenshots = true
                }

                let filteredTradeId = filteredTrades[itemTradeIndex.value].trades[param3].id
                await Promise.all([resetExcursion(), useResetTags()])

                //For setups I have added setups into filteredTrades. For screenshots and excursions I need to find so I create on each modal page a screenshot and excursion object
                let findScreenshot = screenshots.find(obj => obj.name == filteredTradeId)
                for (let key in screenshot) delete screenshot[key]
                candlestickChartFailureMessage.value = null // to avoid message when screenshot is present

                if (findScreenshot) {
                    //console.log(" found screenshot")
                    for (let key in findScreenshot) {
                        screenshot[key] = findScreenshot[key]
                    }
                } else {
                    //console.log(" did not find any screenshot")
                    screenshot.side = null
                    screenshot.type = null

                    /* GET OHLC / CANDLESTICK CHARTS */


                    if (apiIndex.value != -1) {
                        apiKey.value = apis[apiIndex.value].key
                        let filteredTradesObject = filteredTrades[itemTradeIndex.value].trades[param3]
                        if (apiKey.value) {
                            if (filteredTradesObject.type == "future" && (databentoIndex === -1 || apis[databentoIndex].key === "")) {
                                candlestickChartFailureMessage.value = "You need a Databento API for Futures."
                            } else {
                                try {
                                    candlestickChartFailureMessage.value = null
                                    let ohlcTimestamps
                                    let ohlcPrices
                                    let ohlcVolumes
                                    if (ohlcArray.length == 0) {
                                        console.log(" -> No symbol/date in ohlcArray")
                                        await getOHLC(filteredTradesObject.td, filteredTradesObject.symbol, filteredTradesObject.type)
                                        ohlcTimestamps = ohlcArray[0].ohlcTimestamps
                                        ohlcPrices = ohlcArray[0].ohlcPrices
                                        ohlcVolumes = ohlcArray[0].ohlcVolumes

                                    } else {
                                        let index = ohlcArray.findIndex(obj => obj.date == filteredTradesObject.td && obj.symbol == filteredTradesObject.symbol)

                                        if (index != -1) {
                                            console.log(" -> Symbol and/or date exists in ohlcArray")
                                            ohlcTimestamps = ohlcArray[index].ohlcTimestamps
                                            ohlcPrices = ohlcArray[index].ohlcPrices
                                            ohlcVolumes = ohlcArray[index].ohlcVolumes
                                        } else {
                                            console.log(" -> Symbol and/or date does not exist in ohlcArray")
                                            await getOHLC(filteredTradesObject.td, filteredTradesObject.symbol, filteredTradesObject.type)
                                            //console.log("ohlcArray "+JSON.stringify(ohlcArray))
                                            let index = ohlcArray.findIndex(obj => obj.date === filteredTradesObject.td && obj.symbol === filteredTradesObject.symbol)
                                            //console.log("index "+index)
                                            if (index != -1) {
                                                ohlcTimestamps = ohlcArray[index].ohlcTimestamps
                                                ohlcPrices = ohlcArray[index].ohlcPrices
                                                ohlcVolumes = ohlcArray[index].ohlcVolumes
                                            } else {
                                                console.log(" -> there's an issues with OHLC")
                                            }
                                        }
                                    }
                                    await useCandlestickChart(ohlcTimestamps, ohlcPrices, ohlcVolumes, filteredTradesObject, initCandleChart)
                                    initCandleChart = false

                                } catch (error) {
                                    if (error.response && error.response.status === 429) {
                                        candlestickChartFailureMessage.value = "Too many requests, try again later"
                                    }
                                    else if (error.response) {
                                        candlestickChartFailureMessage.value = error.response.statusText
                                    }
                                    else {
                                        candlestickChartFailureMessage.value = error
                                    }
                                    console.error(error)
                                }
                            }
                        } else {
                            candlestickChartFailureMessage.value = "Missing API Key. To see your entry and exist on a chart, insert your API key in settings."
                        }
                    } else {
                        candlestickChartFailureMessage.value = "Missing API Key. To see your entry and exist on a chart, insert your API key in settings."
                    }
                }

                //We differentiate
                //1- tags on daily page : they are a function of available tags
                //2- tags in modal (here): they need to have id and name because if we add a new tag, we need the json with id and name
                let findTags = tags.find(obj => obj.tradeId == filteredTradeId)
                if (findTags) {
                    findTags.tags.forEach(element => {
                        for (let obj of availableTags) {
                            for (let tag of obj.tags) {
                                if (tag.id === element) {
                                    let temp = {}
                                    temp.id = tag.id
                                    temp.name = tag.name
                                    tradeTags.push(temp)
                                }
                            }
                        }
                    });
                }

                let noteIndex = notes.findIndex(obj => obj.tradeId == filteredTradeId)
                tradeNote.value = null
                tradeReason.value = null
                if (noteIndex != -1) {
                    tradeNote.value = notes[noteIndex].note
                    tradeReason.value = notes[noteIndex].reason
                }

                let findExcursion = excursions.filter(obj => obj.tradeId == filteredTradeId)
                if (findExcursion.length) {
                    findExcursion[0].stopLoss != null ? excursion.stopLoss = findExcursion[0].stopLoss : null
                    findExcursion[0].maePrice != null ? excursion.maePrice = findExcursion[0].maePrice : null
                    findExcursion[0].mfePrice != null ? excursion.mfePrice = findExcursion[0].mfePrice : null
                    //console.log(" tradeExcursion "+JSON.stringify(tradeExcursion))
                }

                //let findSatisfaction = excursions.filter(obj => obj.tradeId == filteredTradeId)
                console.log(" satisfactionTradeArray "+JSON.stringify(satisfactionArray))
                if (findExcursion.length) {
                    findExcursion[0].stopLoss != null ? excursion.stopLoss = findExcursion[0].stopLoss : null
                    findExcursion[0].maePrice != null ? excursion.maePrice = findExcursion[0].maePrice : null
                    findExcursion[0].mfePrice != null ? excursion.mfePrice = findExcursion[0].mfePrice : null
                    //console.log(" tradeExcursion "+JSON.stringify(tradeExcursion))
                }

                //if (firstTimeOpen) firstTimeOpen = false
            }
            await awaitClick()
            await (spinnerSetups.value = false)
            tagInput.value = ''
            saveButton.value = false
            await useInitTooltip()
        }

    }

}

const clickTagsModal = (param1) => {
    itemTradeIndex.value = Number(param1)
    tradeTags.length = 0
    let findTags = tags.find(obj => obj.tradeId == filteredTrades[itemTradeIndex.value].dateUnix)
    if (findTags) {
        findTags.tags.forEach(element => {
            for (let obj of availableTags) {
                for (let tag of obj.tags) {
                    if (tag.id === element) {
                        let temp = {}
                        temp.id = tag.id
                        temp.name = tag.name
                        tradeTags.push(temp)
                    }
                }
            }
        });
    }
}

const saveDailyTags = async () => {
    if (tradeTagsChanged.value) {
        await Promise.all([useUpdateAvailableTags(), useUpdateTags()])
        await Promise.all([useGetTags(), useGetAvailableTags()])
    }
    tradeTagsChanged.value = false
    closeTagsModal()
}

const closeTagsModal = async () => {
    tradeTags.length = 0
    tagsModal.hide()
}

const checkDate = ((param1, param2) => {
    //console.log("param 1 "+param1)
    //console.log("param 2 "+param2)
    let tdDateUnix = dayjs(param1 * 1000).tz(timeZoneTrade.value)
    let tradeDateUnix = dayjs(param2 * 1000).tz(timeZoneTrade.value)
    let check = tdDateUnix.isSame(tradeDateUnix, 'day')
    return check
})

/**************
 * SATISFACTION
 ***************/



async function tradeSatisfactionChange(param1, param2) {
    tradeSatisfactionId = param1.id
    tradeSatisfactionDateUnix = param1.td
    tradeSatisfaction = param2
    param1.satisfaction = tradeSatisfaction
    await updateTradeSatisfaction()

}

async function updateTradeSatisfaction() { //param1 : daily unixDate ; param2 : true / false ; param3: dateUnixDay ; param4: tradeId
    console.log("\nUPDATING OR SAVING TRADES SATISFACTION IN PARSE")
    return new Promise(async (resolve, reject) => {
        const parseObject = Parse.Object.extend("satisfactions");
        const query = new Parse.Query(parseObject);
        query.equalTo("tradeId", tradeSatisfactionId)
        const results = await query.first();
        if (results) {
            console.log(" -> Updating satisfaction")
            results.set("satisfaction", tradeSatisfaction)

            results.save()
                .then(async () => {
                    console.log(' -> Updated satisfaction with id ' + results.id + " to " + tradeSatisfaction)
                    //spinnerSetupsText.value = "Updated setup"
                }, (error) => {
                    console.log('Failed to create new object, with error code: ' + error.message);
                })
        } else {
            console.log(" -> Saving satisfaction")

            const object = new parseObject();
            object.set("user", Parse.User.current())
            object.set("dateUnix", tradeSatisfactionDateUnix)
            object.set("tradeId", tradeSatisfactionId)
            object.set("satisfaction", tradeSatisfaction)
            object.setACL(new Parse.ACL(Parse.User.current()));
            object.save()
                .then(async (object) => {
                    console.log(' -> Added new satisfaction with id ' + object.id)
                    //spinnerSetupsText.value = "Added new setup"
                }, (error) => {
                    console.log('Failed to create new object, with error code: ' + error.message);
                })
        }
        resolve()


    })
}

/**************
 * EXCURSIONS
 ***************/

function tradeExcursionClicked() {
    //console.log("click")
    tradeExcursionChanged.value = true
    saveButton.value = true
}
function tradeExcursionChange(param1, param2) {
    console.log("param 1: " + param1 + " param2: " + param2)
    if (param2 == "stopLoss") {
        if (param1) {
            excursion.stopLoss = parseFloat(param1)
        } else {
            excursion.stopLoss = null
        }

    }
    if (param2 == "maePrice") {
        excursion.maePrice = parseFloat(param1)
    }
    if (param2 == "mfePrice") {
        excursion.mfePrice = parseFloat(param1)
    }
    tradeExcursionDateUnix.value = filteredTrades[itemTradeIndex.value].dateUnix
    tradeExcursionId.value = filteredTrades[itemTradeIndex.value].trades[tradeIndex.value].id
    //console.log("Excursion has changed: " + JSON.stringify(excursion))

}

async function updateExcursions() {
    console.log("\nUPDATING OR SAVING EXCURSIONS IN PARSE DB")
    return new Promise(async (resolve, reject) => {

        if (excursion.stopLoss != null || excursion.maePrice != null || excursion.mfePrice != null) {
            spinnerSetups.value = true
            //tradeSetupChanged.value = true
            const parseObject = Parse.Object.extend("excursions");
            const query = new Parse.Query(parseObject);
            query.equalTo("tradeId", tradeExcursionId.value)
            const results = await query.first();
            if (results) {
                console.log(" -> Updating excursions")
                spinnerSetupsText.value = "Updating"
                results.set("stopLoss", excursion.stopLoss == null || excursion.stopLoss == '' ? null : excursion.stopLoss)
                results.set("maePrice", excursion.maePrice == null || excursion.maePrice == '' ? null : excursion.maePrice)
                results.set("mfePrice", excursion.mfePrice == null || excursion.mfePrice == '' ? null : excursion.mfePrice)

                results.save()
                    .then(async () => {
                        console.log(' -> Updated excursions with id ' + results.id)
                        await useGetSelectedRange()
                        await useGetExcursions()
                        //spinnerSetupsText.value = "Updated setup"
                    }, (error) => {
                        console.log('Failed to create new object, with error code: ' + error.message);
                    })
            } else {
                console.log(" -> Saving excursions")
                spinnerSetupsText.value = "Saving"

                const object = new parseObject();
                object.set("user", Parse.User.current())
                object.set("stopLoss", excursion.stopLoss == null || excursion.stopLoss == '' ? null : excursion.stopLoss)
                object.set("maePrice", excursion.maePrice == null || excursion.maePrice == '' ? null : excursion.maePrice)
                object.set("mfePrice", excursion.mfePrice == null || excursion.mfePrice == '' ? null : excursion.mfePrice)

                object.set("dateUnix", tradeExcursionDateUnix.value)
                object.set("tradeId", tradeExcursionId.value)
                object.setACL(new Parse.ACL(Parse.User.current()));
                object.save()
                    .then(async (object) => {
                        console.log(' -> Added new excursion with id ' + object.id)
                        await useGetSelectedRange()
                        await useGetExcursions()
                        //spinnerSetupsText.value = "Added new setup"
                        tradeId.value = tradeExcursionId.value // we need to do this if I want to manipulate the current modal straight away, like for example delete after saving. WHen You push next or back, tradeId is set back to null
                    }, (error) => {
                        console.log('Failed to create new object, with error code: ' + error.message);
                    })
            }

        }
        resolve()


    })
}


/**************
 * MISC
 ***************/

function resetExcursion() {
    //console.log(" -> Resetting excursion")
    //we need to reset the setup variable each time
    for (let key in excursion) delete excursion[key]
    excursion.stopLoss = null
    excursion.maePrice = null
    excursion.mfePrice = null
}

/**************
 * TAGS
 ***************/


/**************
 * NOTES
 ***************/

const tradeNoteChange = (param) => {
    tradeNote.value = param
    //console.log(" -> New note " + tradeNote.value)
    tradeNoteDateUnix.value = filteredTrades[itemTradeIndex.value].dateUnix
    tradeNoteId.value = filteredTrades[itemTradeIndex.value].trades[tradeIndex.value].id
    //console.log(" tradeNoteId.value " + tradeNoteId.value)
    tradeNoteChanged.value = true
    saveButton.value = true

}

const tradeReasonChange = (param) => {
    tradeReason.value = param
    // reason is stored on the same notes row as the note (keyed by tradeId)
    tradeNoteDateUnix.value = filteredTrades[itemTradeIndex.value].dateUnix
    tradeNoteId.value = filteredTrades[itemTradeIndex.value].trades[tradeIndex.value].id
    tradeReasonChanged.value = true
    saveButton.value = true
}

/**************
 * SCREENSHOTS
 ***************/
const filteredScreenshots = (param1, param2) => {
    //console.log(" param1 dateUnix " + JSON.stringify(param1.dateUnix))
    //console.log(" filteredScreenshots")
    /*if (param1) {

        console.log(" param1 ")
    }
    */if (param2) {
        console.log(" param2 ")
    }
    let screenshotArray = []
    //console.log(" screenshotsInfos "+JSON.stringify(screenshotsInfos))
    for (let index = 0; index < param1.trades.length; index++) {
        const el1 = param1.trades[index];
        let screenshotsArray = []
        if (param2) {
            screenshotsArray = screenshots
        } else {
            screenshotsArray = screenshotsInfos

        }
        for (let index2 = 0; index2 < screenshotsArray.length; index2++) {
            const el2 = screenshotsArray[index2]
            if (el2.name == el1.id && (screenshotArray.findIndex(obj => obj == el2) == -1)) {
                screenshotArray.push(el2)
            } else if (useStartOfDay(el2.dateUnix) == param1.dateUnix && (screenshotArray.findIndex(obj => obj == el2) == -1)) {
                screenshotArray.push(el2)
            }
        }

    }
    //console.log(" screenshotArray " + JSON.stringify(screenshotArray))
    return screenshotArray
}

const filterDiary = (param) => {
    //console.log(" filter diary ")
    return diaries.filter(obj => obj.dateUnix == param)
}



function getOHLC(date, symbol, type) {
    if (apiSource.value === "databento") {
        console.log(" -> getting OHLC from " + apiSource.value + " for date " + useDateCalFormat(date))

        return new Promise(async (resolve, reject) => {
            let temp = {}
            temp.symbol = symbol

            let databentoSymbol = temp.symbol
            let stype_in = "raw_symbol"
            let toDate = dayjs(date * 1000).tz(timeZoneTrade.value).endOf('day').unix()
            let dataset
            //console.log("toDate "+toDate)
            temp.ohlcv = []

            if (type === "future") {
                dataset = "GLBX.MDP3"
                databentoSymbol = temp.symbol + ".c.0"
                stype_in = "continuous"

            } else if (type === "stock") {
                dataset = "XNAS.ITCH"

            } else if (tradedSymbols[i].secType === "call" || tradedSymbols[i].secType === "put") {

            } else if (tradedSymbols[i].secType === "forex") {

            }

            let data =
            {
                'dataset': dataset,
                'stype_in': stype_in,
                'symbols': databentoSymbol,
                'schema': 'ohlcv-1m',
                'start': date * 1000000000,
                'end': toDate * 1000000000,
                'encoding': 'csv',
                'pretty_px': 'true',
                'pretty_ts': 'true',
                'map_symbols': 'true',
                'username': apiKey.value
            }

            axios.post('/api/databento', data)
                .then(async (response) => {
                    //console.log(" response "+JSON.stringify(response.data))

                    let res = await useCreateOHLCV(response.data, temp)
                    ohlcv.push(res) // used for MFE calculation (same as in addTrades.js)

                    let tempArray = {}
                    tempArray.date = date
                    tempArray.symbol = symbol
                    tempArray.ohlcTimestamps = []
                    tempArray.ohlcPrices = []
                    tempArray.ohlcVolumes = []

                    for (let index = 0; index < res.ohlcv.length; index++) {
                        const element = res.ohlcv[index];

                        let temp = []

                        tempArray.ohlcTimestamps.push(element.t)
                        temp.push(element.c)
                        temp.push(element.o)
                        temp.push(element.l)
                        temp.push(element.h)
                        tempArray.ohlcPrices.push(temp)
                        tempArray.ohlcVolumes.push(element.v)
                    }

                    ohlcArray.push(tempArray)
                    //console.log("ohlcArray "+JSON.stringify(ohlcArray))
                    resolve()
                })
                .catch((error) => {
                    console.log(" -> Error in databento response " + error)
                    reject(error)
                });
        })

    }
    else if (apiSource.value === "polygon") {

        let ticker
        if (type === "put" || type === "call" || type === "option") {
            ticker = "O:" + symbol
        } else if (type === "future") {
            ticker = "I:" + symbol
        } else if (type === "forex") {
            ticker = "C:" + symbol
        } else if (type === "crypto") {
            ticker = "X:" + symbol
        } else {
            ticker = symbol
        }
        console.log("  --> Getting OHLC for ticker " + ticker + " on " + date)

        return new Promise(async (resolve, reject) => {
            await axios.get("https://api.polygon.io/v2/aggs/ticker/" + ticker + "/range/1/minute/" + useDateCalFormat(date) + "/" + useDateCalFormat(date) + "?adjusted=true&sort=asc&limit=50000&apiKey=" + apiKey.value)

                .then((response) => {
                    let tempArray = {}
                    tempArray.date = date
                    tempArray.symbol = symbol
                    tempArray.ohlcTimestamps = []
                    tempArray.ohlcPrices = []
                    tempArray.ohlcVolumes = []

                    let temp = {}
                    temp.symbol = symbol
                    temp.ohlcv = response.data.results
                    ohlcv.push(temp) // used for MFE calculation (same as in addTrades.js)

                    for (let index = 0; index < response.data.results.length; index++) {
                        const element = response.data.results[index];

                        let temp = []

                        tempArray.ohlcTimestamps.push(element.t)
                        temp.push(element.c)
                        temp.push(element.o)
                        temp.push(element.l)
                        temp.push(element.h)
                        tempArray.ohlcPrices.push(temp)
                        tempArray.ohlcVolumes.push(element.v)
                    }

                    ohlcArray.push(tempArray)
                })
                .catch((error) => {
                    reject(error)
                })
                .finally(function () {
                    // always executed
                })

            resolve()

        })
    }

}

</script>

<template>
    <SpinnerLoadingPage />
    <div v-if="!spinnerLoadingPage && filteredTrades" class="row mt-2 mb-2">
        <Filters />
        <!-- Zero state, same as Dashboard: an empty period reads as $0.00 / 0 trades
             in the History header's own style rather than an "add data" prompt. -->
        <div v-if="!hasData" class="row">
            <div class="col-12 col-xl-9">
                <div class="histGroupHead mt-2">
                    <div class="histGroupLabel">
                        <i class="uil uil-calendar-alt me-2"></i>No trades in this period
                    </div>
                    <div class="histGroupStats">
                        <span class="histGroupPnl">{{ useTwoDecCurrencyFormat(0) }}</span>
                        <span class="histGroupTrades">0 trades</span>
                    </div>
                </div>
            </div>
        </div>
        <div v-show="hasData">
            <!-- added v-if instead v-show because need to wait for patterns to load -->
            <div class="row">
                <!-- ============ CARD ============ -->
                <div class="col-12 col-xl-9">
                    <!-- History view filter: keep daily cards, group by week/month -->
                    <div class="histToolbar mt-2 mb-3">
                        <span class="histToolbarLabel">View by</span>
                        <div class="histSeg ms-auto" role="group">
                            <button
                                v-for="g in [{ id: 'daily', label: 'Daily' }, { id: 'weekly', label: 'Weekly' }, { id: 'monthly', label: 'Monthly' }]"
                                :key="g.id" type="button"
                                v-bind:class="['histSegBtn', historyGroup === g.id ? 'active' : '']"
                                v-on:click="historyGroup = g.id">{{ g.label }}</button>
                        </div>
                    </div>
                    <!-- v-show insead of v-if or else init tab does not work cause div is not created until spinner is false-->
                    <div v-for="(itemTrade, index) in filteredTrades" class="row mt-3">
                        <div v-if="isGroupStart(index)" class="col-12 mb-2">
                            <div class="histGroupHead"
                                v-bind:class="historyGroupSubtotal(itemTrade.dateUnix).net >= 0 ? 'histPos' : 'histNeg'">
                                <div class="histGroupLabel">
                                    <i class="uil uil-calendar-alt me-2"></i>{{ historyGroupLabel(itemTrade.dateUnix) }}
                                </div>
                                <div class="histGroupStats">
                                    <span class="histGroupPnl">{{
                                        useTwoDecCurrencyFormat(historyGroupSubtotal(itemTrade.dateUnix).net) }}</span>
                                    <span class="histGroupTrades">{{ historyGroupSubtotal(itemTrade.dateUnix).trades }}
                                        trades</span>
                                </div>
                            </div>
                        </div>
                        <div class="col-12">
                            <div class="dailyCard">
                                <div class="row">
                                    <!-- ============ PART 1 ============ -->
                                    <!-- Line 1 : Date and P&L -->
                                    <!--<input id="providers" type="text" class="form-control" placeholder="Fournisseur*" autocomplete="off"/>-->


                                    <div class="col-12 cardFirstLine mb-2">
                                        <div class="row">
                                            <div class="col-12 col-lg-auto">{{ useCreatedDateFormat(itemTrade.dateUnix)
                                                }}
                                                <i v-on:click="useDailySatisfactionChange(itemTrade.dateUnix, true, itemTrade)"
                                                    v-bind:class="[itemTrade.satisfaction == true ? 'greenTrade' : '', 'uil', 'uil-thumbs-up', 'ms-2', 'me-1', 'pointerClass']"></i>
                                                <i v-on:click="useDailySatisfactionChange(itemTrade.dateUnix, false, itemTrade)"
                                                    v-bind:class="[itemTrade.satisfaction == false ? 'redTrade' : '', , 'uil', 'uil-thumbs-down', 'pointerClass']"></i>

                                                <i v-show="tags.filter(obj => obj.tradeId == itemTrade.dateUnix.toString()).length == 0 || (tags.filter(obj => obj.tradeId == itemTrade.dateUnix.toString()).length > 0 && tags.filter(obj => obj.tradeId == itemTrade.dateUnix.toString())[0].tags.length === 0)"
                                                    data-bs-toggle="modal" data-bs-target="#tagsModal"
                                                    :data-index="index" class="ms-2 uil uil-tag-alt pointerClass"></i>

                                                <!-- Whole-day note/alarm: manually set, not automatic. Bold/filled bell
                                                     when a note exists so it stands out at a glance; faint outline
                                                     when empty. Click either way to open the editor. -->
                                                <i data-bs-toggle="modal" data-bs-target="#dayNoteModal"
                                                    :data-index="index" title="Day note"
                                                    v-bind:class="[notes.some(n => n.tradeId == 'day' && n.dateUnix == itemTrade.dateUnix && n.note && n.note.trim()) ? 'dayNoteBell dayNoteBellSet' : 'dayNoteBell', 'ms-2', 'uil', 'uil-bell', 'pointerClass']"></i>
                                            </div>
                                            <div class="col-12 col-lg-auto ms-auto">P&L({{ selectedGrossNet.charAt(0)
                                                }}):
                                                <span
                                                    v-bind:class="[itemTrade.pAndL[amountCase + 'Proceeds'] > 0 ? 'greenTrade' : 'redTrade']">{{
                                                        useTwoDecCurrencyFormat(itemTrade.pAndL[amountCase + 'Proceeds'])
                                                    }}</span>
                                            </div>

                                        </div>
                                        <!-- Whole-day summary files (PDFs/images across all orders); many per day.
                                             Its own line so a long file list wraps freely without ever pushing
                                             P&L(g) above off the date row. -->
                                        <div class="txt-small dayFilesLine">
                                            <span v-for="f in useDayFilesFor(itemTrade.dateUnix)" :key="f.objectId"
                                                class="me-2">
                                                <a :href="f.url || f.base64" target="_blank" rel="noopener"
                                                    class="pointerClass" title="Open day summary"><i
                                                        class="uil uil-file-alt me-1"></i>{{ f.filename }}</a>
                                                <i class="uil uil-trash-alt ms-1 pointerClass" title="Delete this file"
                                                    v-on:click="useDeleteDayFile(f.objectId)"></i>
                                            </span>
                                            <label class="pointerClass mb-0" title="Upload one or more files summarising the whole day">
                                                <i class="uil uil-file-upload-alt me-1"></i>Add day summary
                                                <input type="file" multiple accept="application/pdf,.pdf,image/*"
                                                    class="d-none"
                                                    @change="onDayFileChange($event, itemTrade.dateUnix)" />
                                            </label>
                                            <!-- Journal chat for this day (full page), right end of the row. -->
                                            <a :href="`/journal-chat?day=${itemTrade.dateUnix}`"
                                                :class="['ms-auto', 'dayChatPill', { has: dayChatCounts[itemTrade.dateUnix] }]"
                                                title="AI Trade Talk: post your charts, the AI coach reads them and asks back"><i
                                                    class="uil uil-comments-alt" style="margin-right: 0.2rem"></i>AI Trade Talk<span v-if="dayChatCounts[itemTrade.dateUnix]"
                                                    class="dayChatCount">{{ dayChatCounts[itemTrade.dateUnix] }}</span></a>
                                        </div>
                                        <div>
                                            <span
                                                v-for="tags in tags.filter(obj => obj.tradeId == itemTrade.dateUnix.toString())">
                                                <span v-for="tag in tags.tags.slice(0, 7)"
                                                    class="tag txt-small pointerClass"
                                                    :style="{ 'background-color': useGetTagInfo(tag).groupColor }"
                                                    data-bs-toggle="modal" data-bs-target="#tagsModal"
                                                    :data-index="index">{{
                                                        useGetTagInfo(tag).tagName
                                                    }}
                                                </span>
                                                <span v-show="tags.tags.length > 7">+{{
                                                    tags.tags.length
                                                    - 7 }}</span>
                                            </span>
                                        </div>
                                    </div>

                                    <!-- Line 2 : Charts and total data -->
                                    <div class="col-12 d-flex align-items-center text-center">
                                        <div class="row">

                                            <!--  -> Win Loss Chart -->
                                            <div class="col-12 col-lg-6">
                                                <div class="row">
                                                    <div class="col-4">
                                                        <div v-bind:id="'pieChart' + itemTrade.dateUnix"
                                                            class="chartIdDailyClass">
                                                        </div>
                                                    </div>
                                                    <!--  -> Win Loss evolution Chart -->
                                                    <div class="col-8 chartCard">
                                                        <div v-bind:id="'doubleLineChart' + itemTrade.dateUnix"
                                                            class="chartIdDailyClass"></div>
                                                    </div>
                                                </div>
                                            </div>

                                            <!--  -> Tot trades and total executions -->
                                            <div class="col-12 col-lg-6">
                                                <div class="row">
                                                    <div class="col row">
                                                        <div>
                                                            <label>Executions</label>
                                                            <p>{{ itemTrade.pAndL.executions }}</p>
                                                        </div>
                                                        <div>
                                                            <label>Trades</label>
                                                            <p>{{ itemTrade.pAndL.trades }}</p>
                                                        </div>
                                                    </div>

                                                    <!--  -> Tot Wins and losses -->
                                                    <div class="col row">
                                                        <div>
                                                            <label>Wins</label>
                                                            <p>{{ itemTrade.pAndL.grossWinsCount }}</p>
                                                        </div>
                                                        <div>
                                                            <label>Losses</label>
                                                            <p>{{ itemTrade.pAndL.grossLossCount }}</p>
                                                        </div>
                                                    </div>

                                                    <!--  -> Tot commission and gross p&l -->
                                                    <div class="col row">
                                                        <div>
                                                            <label>Tot Fees</label>
                                                            <p>{{ useTwoDecCurrencyFormat(itemTrade.pAndL.fees) }}</p>
                                                        </div>
                                                        <div>
                                                            <label>P&L(g)</label>
                                                            <p>{{ useTwoDecCurrencyFormat(itemTrade.pAndL.grossProceeds)
                                                                }}
                                                            </p>
                                                        </div>
                                                    </div>
                                                </div>
                                            </div>
                                        </div>
                                    </div>
                                    <!-- end PART 1 -->

                                    <!-- ============ PART 2 ============ -->
                                    <div v-if="!modalDailyTradeOpen" class="col-12 table-responsive">
                                        <nav>
                                            <!--------------------
                                            TABS
                                            --------------------->

                                            <!--Trades-->
                                            <div class="nav nav-tabs mb-2" id="nav-tab" role="tablist">
                                                <button class="nav-link" v-bind:id="'trades-' + index"
                                                    data-bs-toggle="tab" v-bind:data-bs-target="'#tradesNav-' + index"
                                                    type="button" role="tab" aria-controls="nav-overview"
                                                    aria-selected="true">Trades
                                                </button>

                                                <!--Blotter-->
                                                <button class="nav-link" v-bind:id="'blotter-' + index"
                                                    data-bs-toggle="tab" v-bind:data-bs-target="'#blotterNav-' + index"
                                                    type="button" role="tab" aria-controls="nav-overview"
                                                    aria-selected="true">Blotter
                                                </button>

                                                <!--Screenshots-->
                                                <button v-bind:id="'screenshots-' + index" data-bs-toggle="tab"
                                                    v-bind:data-bs-target="'#screenshotsNav-' + index" type="button"
                                                    role="tab" aria-controls="nav-overview" aria-selected="true"
                                                    v-bind:class="[filteredScreenshots(itemTrade).length > 0 ? '' : 'noDataTab', 'nav-link']">Screenshots<span
                                                        v-if="filteredScreenshots(itemTrade).length > 0"
                                                        class="txt-small">
                                                        ({{ filteredScreenshots(itemTrade).length }})</span>
                                                </button>

                                                <!--Diary-->
                                                <button v-bind:id="'diaries-' + index" data-bs-toggle="tab"
                                                    v-bind:data-bs-target="'#diariesNav-' + index" type="button"
                                                    role="tab" aria-controls="nav-overview" aria-selected="true"
                                                    v-bind:class="[filterDiary(itemTrade.dateUnix).length > 0 ? '' : 'noDataTab', 'nav-link']">Diary
                                                </button>
                                            </div>
                                        </nav>
                                        <div class="tab-content" id="nav-tabContent">

                                            <!-- TRADES TAB -->
                                            <div class="tab-pane fade txt-small" v-bind:id="'tradesNav-' + index"
                                                role="tabpanel" aria-labelledby="nav-overview-tab">
                                                <table class="table">
                                                    <thead>
                                                        <tr>
                                                            <th scope="col">Symbol</th>
                                                            <th scope="col">Vol<i class="ps-1 uil uil-info-circle"
                                                                    data-bs-toggle="tooltip"
                                                                    data-bs-title="Total number of securities during the trade (bought + sold or shorted + covered)"></i>
                                                            </th>
                                                            <th scope="col">Position</th>
                                                            <th scope="col">Entry</th>
                                                            <th scope="col">P&L(n)</th>
                                                            <th scope="col">Plan</th>
                                                            <th scope="col">Tags</th>
                                                            <th scope="col">Note</th>
                                                            <th scope="col"></th>
                                                            <th scope="col"></th>
                                                        </tr>
                                                    </thead>
                                                    <tbody>

                                                        <!-- the page loads faster than the video blob => check if blob, that is after slash, is not null, and then load -->
                                                        <!--<tr v-if="/[^/]*$/.exec(videoBlob)[0]!='null'&&trade.videoStart&&trade.videoEnd">-->

                                                        <tr v-for="(trade, index2) in itemTrade.trades"
                                                            data-bs-toggle="modal" data-bs-target="#tradesModal"
                                                            class="pointerClass" :data-index="index"
                                                            :data-indextwo="index2">

                                                            <!--Symbol-->


                                                            <td>{{ trade.symbol }}</td>

                                                            <!--Vol (position/lot size, not buy+sell round-turn)-->
                                                            <td>{{ Math.max(trade.buyQuantity, trade.sellQuantity) }}</td>

                                                            <!--Position-->
                                                            <td>
                                                                {{
                                                                    trade.strategy.charAt(0).toUpperCase() +
                                                                    trade.strategy.slice(1)
                                                                }}
                                                            </td>

                                                            <!--Entry-->
                                                            <td>
                                                                <span v-if="trade.tradesCount == 0"><span
                                                                        v-if="trade.openPosition">Open<i
                                                                            class="ps-1 uil uil-info-circle"
                                                                            data-bs-toggle="tooltip" data-bs-html="true"
                                                                            v-bind:data-bs-title="'Swing trade opened on ' + useDateCalFormat(trade.entryTime)"></i></span><span
                                                                        v-else>Closed<i class="ps-1 uil uil-info-circle"
                                                                            data-bs-toggle="tooltip" data-bs-html="true"
                                                                            v-bind:data-bs-title="'Swing trade closed on ' + useDateCalFormat(trade.exitTime)"></i></span></span><span
                                                                    v-else>{{ useTimeFormat(trade.entryTime) }}<span
                                                                        v-if="checkDate(trade.td, trade.entryTime) == false"><i
                                                                            class="ps-1 uil uil-info-circle"
                                                                            data-bs-toggle="tooltip" data-bs-html="true"
                                                                            v-bind:data-bs-title="'Swing trade from ' + useDateCalFormat(trade.entryTime)"></i></span></span>
                                                            </td>

                                                            <!--P&L/Vol-->
                                                            <!--P&L-->
                                                            <td>
                                                                <span v-if="trade.tradesCount == 0"></span><span v-else
                                                                    v-bind:class="[trade.netProceeds > 0 ? 'greenTrade' : 'redTrade']">
                                                                    {{ useTwoDecCurrencyFormat(trade.netProceeds)
                                                                    }}</span>
                                                            </td>

                                                            <!-- Trading Plan step / merge / skip toggle -->
                                                            <td @click.stop>
                                                                <template v-if="planEntryForTrade(trade)">
                                                                    <span v-if="planEntryForTrade(trade).status === 'tracked'" class="planBadgeWrap">
                                                                        <input type="checkbox" class="form-check-input planMergeCheck"
                                                                            :checked="isPlanTradeSelected(trade.id)"
                                                                            @click.stop
                                                                            @change="togglePlanTradeSelected(trade.id)"
                                                                            title="Select 2+ positions to merge into 1 plan trade" />
                                                                        <a href="/plan" class="planStepBadge"
                                                                            :class="(planEntryForTrade(trade).isGroup ? planEntryForTrade(trade).groupNet : planEntryForTrade(trade).net) >= 0 ? 'planStepPos' : 'planStepNeg'"
                                                                            :title="planEntryForTrade(trade).plannedBalance != null
                                                                                ? `Plan #${planEntryForTrade(trade).n}${planEntryForTrade(trade).isGroup ? ` (merged ${planEntryForTrade(trade).groupCount} pos, net ${fmt(planEntryForTrade(trade).groupNet)})` : ''} · Bal ${fmt(planEntryForTrade(trade).actualBalance)} (Plan ${fmt(planEntryForTrade(trade).plannedBalance)}, ${planEntryForTrade(trade).diffFromPlan >= 0 ? '+' : ''}${fmt(planEntryForTrade(trade).diffFromPlan)})`
                                                                                : `Plan #${planEntryForTrade(trade).n}${planEntryForTrade(trade).isGroup ? ` (merged ${planEntryForTrade(trade).groupCount} pos, net ${fmt(planEntryForTrade(trade).groupNet)})` : ''} · Bal ${fmt(planEntryForTrade(trade).actualBalance)}`"
                                                                            @click.stop>
                                                                            #{{ planEntryForTrade(trade).n }}<span v-if="planEntryForTrade(trade).isGroup" class="ms-1 opacity-75">×{{ planEntryForTrade(trade).groupCount }}</span>
                                                                        </a>
                                                                        <button v-if="planEntryForTrade(trade).isGroup" type="button" class="planSplitBtn"
                                                                            title="Split merged positions"
                                                                            @click.stop.prevent="unmergePlanTrades(planEntryForTrade(trade).memberIds)">
                                                                            <i class="uil uil-code-branch"></i>
                                                                        </button>
                                                                        <button type="button" class="planSkipBtn"
                                                                            title="Skip this position from Trading Plan"
                                                                            @click.stop.prevent="toggleSkipTrade(trade.id)">
                                                                            <i class="uil uil-times"></i>
                                                                        </button>
                                                                    </span>
                                                                    <span v-else-if="planEntryForTrade(trade).status === 'excluded'" class="planBadgeWrap">
                                                                        <span class="planSkippedBadge" title="Skipped from Trading Plan">Skipped</span>
                                                                        <button type="button" class="planSkipBtn restore"
                                                                            title="Include this trade back in Trading Plan"
                                                                            @click.stop.prevent="toggleSkipTrade(trade.id)">
                                                                            <i class="uil uil-redo"></i>
                                                                        </button>
                                                                    </span>
                                                                </template>
                                                                <span v-else class="text-muted opacity-50">—</span>
                                                            </td>

                                                            <!--TAGS -->
                                                            <td>
                                                                <span
                                                                    v-for="tags in tags.filter(obj => obj.tradeId == trade.id)">
                                                                    <span v-for="tag in tags.tags.slice(0, 2)"
                                                                        class="tag txt-small"
                                                                        :style="{ 'background-color': useGetTagInfo(tag).groupColor }">{{
                                                                            useGetTagInfo(tag).tagName }}
                                                                    </span>
                                                                    <span v-show="tags.tags.length > 2">+{{
                                                                        tags.tags.length
                                                                        - 2 }}</span>
                                                                </span>
                                                            </td>
                                                            <td>
                                                                <span
                                                                    v-for="note in notes.filter(obj => obj.tradeId == trade.id)">
                                                                    <span v-if="note.note.length > 12">{{
                                                                        note.note.substring(0, 12) }}...</span><span
                                                                        v-else>{{ note.note }}</span>
                                                                </span>
                                                            </td>
                                                            <td>
                                                                <span v-if="trade.satisfaction == true">
                                                                    <i class="greenTrade uil uil-thumbs-up"></i>
                                                                </span>
                                                                <span v-if="trade.satisfaction == false">
                                                                    <i class="redTrade uil uil-thumbs-down"></i>
                                                                </span>
                                                            </td>

                                                            <td>
                                                                <span
                                                                    v-if="screenshotsInfos.findIndex(f => f.name == trade.id) != -1">
                                                                    <i class="uil uil-image-v"></i>
                                                                </span>
                                                            </td>

                                                        </tr>
                                                    </tbody>
                                                </table>
                                            </div>

                                            <!-- BLOTTER TAB -->
                                            <div class="tab-pane fade txt-small" v-bind:id="'blotterNav-' + index"
                                                role="tabpanel" aria-labelledby="nav-overview-tab">
                                                <table v-bind:id="'table' + index" class="table">
                                                    <thead>
                                                        <tr>
                                                            <th scope="col">Symbol</th>
                                                            <th scope="col">Vol</th>
                                                            <th scope="col">P&L(g)</th>
                                                            <th scope="col">Tot Fees</th>
                                                            <th scope="col">P&L(n)</th>
                                                            <th scope="col">Wins</th>
                                                            <th scope="col">Losses</th>
                                                            <th scope="col">Trades</th>
                                                            <th scope="col">Executions</th>
                                                        </tr>
                                                    </thead>
                                                    <tbody>
                                                        <tr v-for="blot in itemTrade.blotter">

                                                            <td>{{ blot.symbol }}</td>
                                                            <td>{{ useDecimalsArithmetic(blot.buyQuantity,
                                                                blot.sellQuantity) }}</td>
                                                            <td
                                                                v-bind:class="[blot.grossProceeds > 0 ? 'greenTrade' : 'redTrade']">
                                                                {{ useTwoDecCurrencyFormat(blot.grossProceeds) }}</td>
                                                            <td>{{ useTwoDecCurrencyFormat(blot.fees) }}</td>
                                                            <td
                                                                v-bind:class="[blot[amountCase + 'Proceeds'] > 0 ? 'greenTrade' : 'redTrade']">
                                                                {{ useTwoDecCurrencyFormat(blot.netProceeds) }}</td>
                                                            <td>{{ blot.grossWinsCount }}</td>
                                                            <td>{{ blot.grossLossCount }}</td>
                                                            <td>{{ blot.trades }}</td>
                                                            <td>{{ blot.executions }}</td>
                                                        </tr>
                                                    </tbody>
                                                </table>
                                            </div>

                                            <!-- SCREENSHOTS TAB -->
                                            <div class="tab-pane fade txt-small" v-bind:id="'screenshotsNav-' + index"
                                                role="tabpanel" aria-labelledby="nav-overview-tab">
                                                <div v-show="idCurrentType == 'screenshots' && idCurrentNumber == index && tabGettingScreenshots"
                                                    class="text-center spinnerHeigth">
                                                    <div class="spinner-border text-blue" role="status"></div>
                                                </div>
                                                <div v-if="filteredScreenshots(itemTrade).length > 0 && idCurrentType == 'screenshots' && idCurrentNumber == index"
                                                    v-for="itemScreenshot in filteredScreenshots(itemTrade, itemTrade.dateUnix)">
                                                    <span class="mb-2">
                                                        <Screenshot :screenshot-data="itemScreenshot" show-title
                                                            source="dailyTab" />
                                                    </span>
                                                </div>
                                            </div>

                                            <!-- DIARY TAB -->
                                            <div class="tab-pane fade" v-bind:id="'diariesNav-' + index" role="tabpanel"
                                                aria-labelledby="nav-overview-tab">
                                                <div
                                                    v-for="itemDiary in diaries.filter(obj => obj.dateUnix == itemTrade.dateUnix)">
                                                    <p v-html="itemDiary.diary"></p>
                                                </div>

                                                <!-- What was answered at each entry that day. Here rather than in the
                                                     Trades tab because this is writing, not a figure: three lines per
                                                     order turned that table into something you scroll past instead of
                                                     read. The tab is already the day's written record. -->
                                                <div v-if="reviewsForDay(itemTrade).length" class="dayReviews">
                                                    <label class="dayReviewsLabel">
                                                        <i class="uil uil-clipboard-notes me-1"></i>Entry reviews
                                                        <span class="dayReviewsCount">{{ reviewsForDay(itemTrade).length }}</span>
                                                    </label>

                                                    <div v-for="r in reviewsForDay(itemTrade)" :key="r.objectId"
                                                        class="dayReview">
                                                        <div class="dayReviewHead">
                                                            <span class="sideTag" :class="(r.side === 'sell' || r.side === 'short') ? 'sell' : 'buy'">
                                                                {{ (r.side === 'sell' || r.side === 'short') ? 'SELL' : 'BUY' }}
                                                            </span>
                                                            <span class="dayReviewTime">{{ useTimeFormat(r.dateUnix) }}</span>
                                                            <span class="dayReviewLot">{{ r.lot }} lot</span>
                                                            <span class="reviewChip" :class="r.hasSl ? 'ok' : 'bad'">
                                                                SL {{ r.hasSl ? r.slPrice : 'none' }}
                                                            </span>
                                                            <span class="reviewChip" :class="r.hasTp ? 'ok' : 'bad'">
                                                                TP {{ r.hasTp ? r.tpPrice : 'none' }}
                                                            </span>
                                                            <span class="reviewChip" :class="r.positionQuality === 'good' ? 'ok' : 'bad'">
                                                                {{ r.positionQuality === 'good' ? 'Good position' : 'Bad position' }}
                                                            </span>
                                                            <span class="reviewChip" :class="r.oversized ? 'bad' : 'ok'">
                                                                {{ r.oversized ? 'Oversized' : 'Size ok' }}
                                                            </span>
                                                            <span class="reviewChip" :class="r.logicValid ? 'ok' : 'bad'">
                                                                Logic {{ r.logicValid ? 'valid' : 'broken' }}
                                                            </span>
                                                            <span v-if="r.entryEmotion" class="reviewChip emotion"
                                                                :style="{ borderColor: REVIEW_EMOTION_COLORS[r.entryEmotion], color: REVIEW_EMOTION_COLORS[r.entryEmotion] }">
                                                                {{ r.entryEmotion }}
                                                            </span>
                                                            <span class="reviewChip" :class="r.revengeScore >= 6 ? 'bad' : 'ok'">
                                                                Revenge {{ r.revengeScore }}/10
                                                            </span>
                                                        </div>
                                                        <div v-if="r.entryReasoning" class="dayReviewText">{{ r.entryReasoning }}</div>
                                                    </div>
                                                </div>
                                            </div>

                                        </div>
                                    </div>
                                    <!-- end PART 2 -->

                                </div>
                            </div>
                        </div>
                    </div>
                </div>
                <!-- end card-->
                <!-- ============ CALENDAR ============ -->
                <div v-show="calendarData && !spinnerLoadingPage"
                    class="col-12 col-xl-3 text-center mt-2 align-self-start">
                    <div class="dailyCard calCard">
                        <div class="row">
                            <Calendar />
                        </div>
                    </div>
                    <!-- Week note: single note for the current ISO week (Mon-Sun), independent of day notes. -->
                    <div class="dailyCard weekNoteCard mt-2 text-start" data-bs-toggle="modal"
                        data-bs-target="#weekNoteModal" title="Week note">
                        <div class="d-flex align-items-center justify-content-between">
                            <label class="dashInfoTitle mb-0 pointerClass"><i class="uil uil-bell me-1"></i>Week
                                note</label>
                            <i v-bind:class="[weekNoteHasContent ? 'dayNoteBell dayNoteBellSet' : 'dayNoteBell', 'uil', 'uil-edit-alt', 'pointerClass']"></i>
                        </div>
                        <p class="txt-small mb-0 mt-2 weekNoteText" v-if="weekNoteHasContent" v-html="weekNoteHighlighted"></p>
                        <p class="txt-small mb-0 mt-2 text-secondary" v-else>No note yet for this week.</p>
                    </div>

                    <!-- Trading Plan Tracker: live progress from History against the active plan -->
                    <div class="dailyCard planTrackerCard mt-2 text-start">
                        <div class="d-flex align-items-center justify-content-between gap-2">
                            <label class="dashInfoTitle mb-0">
                                <i class="uil uil-chart-growth me-1"></i>{{ activePlan.name || 'Trading Plan' }}
                            </label>
                            <a href="/plan" class="txt-small text-decoration-none">Open Plan <i class="uil uil-arrow-right"></i></a>
                        </div>

                        <div class="txt-small text-secondary mt-1">
                            From {{ activePlan.startDate || 'all dates' }} ·
                            <strong>{{ planTracker.tradesTaken }}</strong><span v-if="planTracker.plannedTotalTrades">/{{ planTracker.plannedTotalTrades }}</span> trade(s)
                            <span v-if="planTracker.excludedCount"> · {{ planTracker.excludedCount }} skipped</span>
                        </div>

                        <div v-if="activeSelectedPlanIds.length > 0" class="planSideMerge mt-2">
                            <span class="txt-small">{{ activeSelectedPlanIds.length }} pos selected</span>
                            <div class="d-flex align-items-center gap-1">
                                <button type="button" class="btn btn-sm btn-primary py-0 px-2"
                                    :disabled="activeSelectedPlanIds.length < 2"
                                    @click="mergeSelectedPlanTrades">
                                    <i class="uil uil-link-h me-1"></i>Merge
                                </button>
                                <button type="button" class="btn btn-sm btn-outline-secondary py-0 px-2"
                                    @click="clearPlanTradeSelection">
                                    Clear
                                </button>
                            </div>
                        </div>

                        <template v-if="planTracker.currentBalance != null">
                            <div class="planSideRow mt-2">
                                <span>Balance</span>
                                <span class="fw-bold" v-bind:class="pnlClass(planTracker.actualNet)">
                                    {{ fmt(planTracker.currentBalance) }}
                                </span>
                            </div>

                            <div v-if="planTracker.progressToGoalPct != null" class="planSideProgress mt-1">
                                <div class="planSideTrack">
                                    <div class="planSideFill" :style="{ width: planProgressBarPct + '%' }"></div>
                                </div>
                                <span class="planSidePct">
                                    {{ fmt(Math.max(0, planTracker.progressToGoalPct), 0) }}%
                                    <span v-if="planGoalAmount">of {{ fmtCompact(planGoalAmount, 0) }}</span>
                                </span>
                            </div>

                            <div class="planSideRow mt-2" v-if="planProjection">
                                <span>Ladder step</span>
                                <span class="fw-semibold">
                                    #{{ planTracker.milestoneStep }}
                                    <span v-if="planTracker.varianceAtStep != null" class="ms-1"
                                        v-bind:class="pnlClass(planTracker.varianceAtStep)">
                                        ({{ planTracker.varianceAtStep >= 0 ? '+' : '' }}{{ fmtCompact(planTracker.varianceAtStep) }})
                                    </span>
                                </span>
                            </div>

                            <div class="planSideNext mt-2" v-if="planTracker.nextTrade?.targetDollars != null">
                                <div class="d-flex justify-content-between align-items-center">
                                    <span class="txt-small text-secondary">Next (#{{ planTracker.nextTrade.n }})</span>
                                    <span class="fw-bold text-blue">+{{ fmt(planTracker.nextTrade.targetDollars) }}</span>
                                </div>
                                <div class="txt-small text-secondary d-flex justify-content-between" v-if="nextPlanLotHint?.lot">
                                    <span>Lot @ {{ fmt(nextPlanLotHint.pips, 0) }}p ({{ nextPlanLotHint.symbol }})</span>
                                    <span class="fw-semibold text-white">{{ fmt(nextPlanLotHint.lot, 2) }} lot</span>
                                </div>
                            </div>

                            <div class="txt-small mt-2" v-if="planGoalAmount">
                                <span v-if="planTracker.goalReached" class="greenTrade fw-semibold">
                                    <i class="uil uil-check-circle me-1"></i>Goal reached!
                                </span>
                                <span v-else class="text-secondary">
                                    Remaining: <strong>{{ fmt(planTracker.remainingToGoalDollars) }}</strong>
                                    <span v-if="planTracker.tradesLeftAtPlanRate != null">
                                        (~{{ planTracker.tradesLeftAtPlanRate }} trades)
                                    </span>
                                </span>
                            </div>
                        </template>

                        <p v-else class="txt-small text-secondary mb-0 mt-2">
                            Set Starting Balance &amp; Target in <a href="/plan">Trading Plan</a> to track each trade.
                        </p>
                    </div>
                </div>
            </div>

            <!-- Load more spinner -->
            <div v-if="spinnerLoadMore" class="d-flex justify-content-center mt-3">
                <div class="spinner-border text-blue" role="status"></div>
            </div>

        </div>
    </div>

    <!-- ============ TRADES MODAL ============ -->
    <div class="modal fade" id="tradesModal" data-bs-backdrop="static" data-bs-keyboard="false" tabindex="-1"
        aria-labelledby="exampleModalLabel" aria-hidden="true">
        <div class="modal-dialog modal-xl">
            <div class="modal-content">
                <div v-if="modalDailyTradeOpen">
                    <div v-if="screenshot.originalBase64">
                        <Screenshot :screenshot-data="screenshot" source="dailyModal" />
                    </div>
                    <div v-show="!candlestickChartFailureMessage && !screenshot.originalBase64" id="candlestickChart"
                        class="candlestickClass">
                    </div>
                    <div class="container mt-2 text-center" v-show="candlestickChartFailureMessage">{{
                        candlestickChartFailureMessage }}</div>

                    <!-- *** Table *** -->
                    <div class="mt-3 table-responsive">
                        <table class="table">
                            <thead>
                                <tr>
                                    <th scope="col">Symbol</th>
                                    <th scope="col">Vol</th>
                                    <th scope="col">Position</th>
                                    <th scope="col">Entry</th>
                                    <th scope="col">Price</th>
                                    <th scope="col">Exit</th>
                                    <th scope="col">Price</th>
                                    <th scope="col">Duration</th>
                                    <th scope="col">P&L/Vol</th>
                                    <th scope="col">P/L(n)</th>
                                </tr>
                            </thead>
                            <tbody>
                                <!-- the page loads faster than the video blob => check if blob, that is after slash, is not null, and then load -->
                                <tr>
                                    <td>{{ filteredTrades[itemTradeIndex].trades[tradeIndex].symbol }}</td>
                                    <td>{{ Math.max(filteredTrades[itemTradeIndex].trades[tradeIndex].buyQuantity,
                                        filteredTrades[itemTradeIndex].trades[tradeIndex].sellQuantity) }}
                                    </td>
                                    <td>{{ filteredTrades[itemTradeIndex].trades[tradeIndex].side == 'B' ? 'Long' :
                                        'Short'
                                        }}</td>

                                    <td>
                                        <span
                                            v-if="filteredTrades[itemTradeIndex].trades[tradeIndex].tradesCount == 0"><span
                                                v-if="filteredTrades[itemTradeIndex].trades[tradeIndex].openPosition">Open<i
                                                    class="ps-1 uil uil-info-circle" data-bs-toggle="tooltip"
                                                    data-bs-html="true"
                                                    v-bind:data-bs-title="'Swing trade opened on ' + useDateCalFormat(filteredTrades[itemTradeIndex].trades[tradeIndex].entryTime)"></i></span><span
                                                v-else>Closed<i class="ps-1 uil uil-info-circle"
                                                    data-bs-toggle="tooltip" data-bs-html="true"
                                                    v-bind:data-bs-title="'Swing trade closed on ' + useDateCalFormat(filteredTrades[itemTradeIndex].trades[tradeIndex].exitTime)"></i></span></span><span
                                            v-else>{{
                                                useTimeFormat(filteredTrades[itemTradeIndex].trades[tradeIndex].entryTime)
                                            }}<span
                                                v-if="checkDate(filteredTrades[itemTradeIndex].trades[tradeIndex].td, filteredTrades[itemTradeIndex].trades[tradeIndex].entryTime) == false"><i
                                                    class="ps-1 uil uil-info-circle" data-bs-toggle="tooltip"
                                                    data-bs-html="true"
                                                    v-bind:data-bs-title="'Swing trade from ' + useDateCalFormat(filteredTrades[itemTradeIndex].trades[tradeIndex].entryTime)"></i></span></span>
                                    </td>

                                    <!--Entry Price-->
                                    <td><span
                                            v-if="filteredTrades[itemTradeIndex].trades[tradeIndex].tradesCount == 0"></span><span
                                            v-else-if="filteredTrades[itemTradeIndex].trades[tradeIndex].type == 'forex'">{{
                                                (filteredTrades[itemTradeIndex].trades[tradeIndex].entryPrice).toFixed(5)
                                            }}</span><span v-else>{{
                                                useTwoDecCurrencyFormat(filteredTrades[itemTradeIndex].trades[tradeIndex].entryPrice)
                                            }}<span
                                                v-if="checkDate(filteredTrades[itemTradeIndex].trades[tradeIndex].td, filteredTrades[itemTradeIndex].trades[tradeIndex].entryTime) == false"><i
                                                    class="ps-1 uil uil-info-circle" data-bs-toggle="tooltip"
                                                    data-bs-html="true"
                                                    v-bind:data-bs-title="'Swing trade from ' + useDateCalFormat(filteredTrades[itemTradeIndex].trades[tradeIndex].entryTime)"></i></span></span>
                                    </td>

                                    <!--Exit-->
                                    <td><span
                                            v-if="filteredTrades[itemTradeIndex].trades[tradeIndex].tradesCount == 0"></span><span
                                            v-else>{{
                                                useTimeFormat(filteredTrades[itemTradeIndex].trades[tradeIndex].exitTime)
                                            }}</span></td>


                                    <!--Exit Price-->
                                    <td><span
                                            v-if="filteredTrades[itemTradeIndex].trades[tradeIndex].tradesCount == 0"></span><span
                                            v-else-if="filteredTrades[itemTradeIndex].trades[tradeIndex].type == 'forex'">{{
                                                (filteredTrades[itemTradeIndex].trades[tradeIndex].exitPrice).toFixed(5)
                                            }}</span><span v-else>{{
                                                useTwoDecCurrencyFormat(filteredTrades[itemTradeIndex].trades[tradeIndex].exitPrice)
                                            }}</span></td>

                                    <!--Duration-->
                                    <td><span
                                            v-if="filteredTrades[itemTradeIndex].trades[tradeIndex].tradesCount == 0"></span><span
                                            v-else><span
                                                v-if="checkDate(filteredTrades[itemTradeIndex].trades[tradeIndex].td, filteredTrades[itemTradeIndex].trades[tradeIndex].entryTime) == false">{{
                                                    useSwingDuration(filteredTrades[itemTradeIndex].trades[tradeIndex].exitTime
                                                        -
                                                        filteredTrades[itemTradeIndex].trades[tradeIndex].entryTime)
                                                }}</span><span v-else>{{
                                                    useTimeDuration(filteredTrades[itemTradeIndex].trades[tradeIndex].exitTime
                                                        -
                                                        filteredTrades[itemTradeIndex].trades[tradeIndex].entryTime)
                                                }}</span></span>
                                    </td>

                                    <!--P&L/Vol-->
                                    <td>
                                        <span
                                            v-if="filteredTrades[itemTradeIndex].trades[tradeIndex].tradesCount == 0"></span><span
                                            v-else-if="filteredTrades[itemTradeIndex].trades[tradeIndex].type == 'forex'"></span><span
                                            v-else
                                            v-bind:class="[(filteredTrades[itemTradeIndex].trades[tradeIndex].grossSharePL) > 0 ? 'greenTrade' : 'redTrade']">{{
                                                useTwoDecCurrencyFormat(filteredTrades[itemTradeIndex].trades[tradeIndex].grossSharePL)
                                            }}</span>
                                    </td>

                                    <!--P&L-->
                                    <td><span
                                            v-if="filteredTrades[itemTradeIndex].trades[tradeIndex].tradesCount == 0"></span><span
                                            v-else
                                            v-bind:class="[filteredTrades[itemTradeIndex].trades[tradeIndex].netProceeds > 0 ? 'greenTrade' : 'redTrade']">
                                            {{
                                                useTwoDecCurrencyFormat(filteredTrades[itemTradeIndex].trades[tradeIndex].netProceeds)
                                            }}</span>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                    </div>

                    <!-- *** VARIABLES *** -->
                    <div class="mt-1 mb-2 row align-items-center ms-1 me-1 tradeSetup">
                        <div class="col-12">
                            <div class="row">
                                <!-- First line -->
                                <div class="col-12" v-show="!spinnerSetups">
                                    <div class="row align-items-center">

                                        <!-- Satisfaction -->
                                        <div class="col-1">
                                            <i v-on:click="tradeSatisfactionChange(filteredTrades[itemTradeIndex].trades[tradeIndex], true)"
                                                v-bind:class="[filteredTrades[itemTradeIndex].trades[tradeIndex].satisfaction == true ? 'greenTrade' : '', 'uil', 'uil-thumbs-up', 'pointerClass', 'me-1']"></i>

                                            <i v-on:click="tradeSatisfactionChange(filteredTrades[itemTradeIndex].trades[tradeIndex], false)"
                                                v-bind:class="[filteredTrades[itemTradeIndex].trades[tradeIndex].satisfaction == false ? 'redTrade' : '', 'uil', 'uil-thumbs-down', 'pointerClass']"></i>
                                        </div>


                                        <!-- Tags -->
                                        <div class="container-tags col-8">
                                            <div class="form-control dropdown form-select" style="height: auto;">
                                                <div style="display: flex; align-items: center; flex-wrap: wrap;">
                                                    <span v-for="(tag, index) in tradeTags" :key="index"
                                                        class="tag txt-small"
                                                        :style="{ 'background-color': useGetTagInfo(tag.id).groupColor }"
                                                        @click="useTradeTagsChange('remove', index)">
                                                        {{ tag.name }}<span class="remove-tag">×</span>
                                                    </span>

                                                    <input type="text" v-model="tagInput" @input="useFilterTags"
                                                        @keydown.enter.prevent="useTradeTagsChange('add', tagInput)"
                                                        @keydown.tab.prevent="useTradeTagsChange('add', tagInput)"
                                                        class="form-control tag-input" placeholder="Add a tag">
                                                    <div class="clickable-area" v-on:click="useToggleTagsDropdown">
                                                    </div>
                                                </div>
                                            </div>

                                            <ul id="dropdown-menu-tags" class="dropdown-menu-tags"
                                                :style="[!showTagsList ? 'border: none;' : '']">
                                                <span v-show="showTagsList" v-for="group in availableTags">
                                                    <h6 class="p-1 mb-0"
                                                        :style="'background-color: ' + group.color + ';'"
                                                        v-show="useFilterSuggestions(group.id).filter(obj => obj.id == group.id)[0].tags.length > 0">
                                                        {{ group.name }}</h6>
                                                    <li v-for="(suggestion, index) in useFilterSuggestions(group.id).filter(obj => obj.id == group.id)[0].tags"
                                                        :key="index" :class="{ active: index === selectedTagIndex }"
                                                        @click="useTradeTagsChange('addFromDropdownMenu', suggestion)"
                                                        class="dropdown-item dropdown-item-tags">
                                                        <span class="ms-2">{{ suggestion.name }}</span>
                                                    </li>
                                                </span>
                                            </ul>
                                        </div>
                                        <!-- MFE -->
                                        <div class="col-3">
                                            <input type="number" class="form-control" placeholder="MFE Price"
                                                        style="font-size: small;" v-bind:value="excursion.mfePrice"
                                                        v-on:click="tradeExcursionClicked"
                                                        v-on:change="tradeExcursionChange($event.target.value, 'mfePrice')">
                                        </div>
                                        <!-- Delete
                                        <div class="col-1">
                                            <i v-on:click="useDeleteSetup(filteredTrades[itemTradeIndex].dateUnix, filteredTrades[itemTradeIndex].trades[tradeIndex])"
                                                class="ps-2 uil uil-trash-alt pointerClass"></i>
                                        </div> -->
                                    </div>
                                </div>

                                <!-- Reason line -->
                                <div class="col-12 mt-2" v-show="!spinnerSetups">
                                    <label class="dashInfoTitle mb-1"><i class="uil uil-lightbulb-alt me-1"></i>Reason
                                        for this order</label>
                                    <textarea class="form-control" placeholder="Why did you take this trade? (setup, signal, plan...)"
                                        id="floatingReason" rows="2" v-bind:value="tradeReason"
                                        @input="tradeReasonChange($event.target.value)"></textarea>
                                </div>

                                <!-- Second line -->
                                <div class="col-12 mt-2" v-show="!spinnerSetups">
                                    <label class="dashInfoTitle mb-1"><i class="uil uil-notes me-1"></i>Notes</label>
                                    <textarea class="form-control" placeholder="note" id="floatingTextarea"
                                        v-bind:value="tradeNote"
                                        @input="tradeNoteChange($event.target.value)"></textarea>
                                </div>

                                <!-- Forth line -->
                                <div class="col-12 mt-3" v-show="!spinnerSetups">
                                    <input class="screenshotFile" type="file"
                                        @change="useSetupImageUpload($event, filteredTrades[itemTradeIndex].trades[tradeIndex].entryTime, filteredTrades[itemTradeIndex].trades[tradeIndex].symbol, filteredTrades[itemTradeIndex].trades[tradeIndex].side)" />
                                </div>


                                <!-- Fifth line -->
                                <div class="col-12 mt-3" v-show="!spinnerSetups">
                                    <div class="row">
                                        <div class="col-4 text-start">
                                            <button
                                                v-show="filteredTrades[itemTradeIndex].trades.hasOwnProperty(tradeIndex - 1)"
                                                class="btn btn-outline-primary btn-sm ms-3 mb-2"
                                                v-on:click="clickTradesModal(itemTradeIndex, tradeIndex, tradeIndex - 1)"
                                                v-bind:disabled="spinnerSetups == true">
                                                <i class="fa fa-chevron-left me-2"></i></button>
                                        </div>
                                        <div class="col-4 text-center">
                                            <button v-if="saveButton" class="btn btn-outline-success btn-sm"
                                                v-on:click="clickTradesModal()">Close
                                                & Save</button>
                                            <button v-else class="btn btn-outline-primary btn-sm"
                                                v-on:click="clickTradesModal()">Close</button>
                                        </div>
                                        <div v-show="filteredTrades[itemTradeIndex].trades.hasOwnProperty(tradeIndex + 1)"
                                            class="ms-auto col-4 text-end">
                                            <button class="btn btn-outline-primary btn-sm me-3 mb-2"
                                                v-on:click="clickTradesModal(itemTradeIndex, tradeIndex, tradeIndex + 1)"
                                                v-bind:disabled="spinnerSetups == true">
                                                <i class="fa fa-chevron-right ms-2"></i></button>
                                        </div>
                                    </div>
                                </div>

                                <!-- Spinner -->
                                <div v-show="spinnerSetups" class="col-12">
                                    <div class="d-flex justify-content-center">
                                        <div class="spinner-border spinner-border-sm text-blue" role="status"></div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                    <hr>
                </div>
            </div>
        </div>
    </div>

    <!-- ============ TAGS MODAL ============ -->
    <div class="modal fade" id="tagsModal" data-bs-backdrop="static" data-bs-keyboard="false" tabindex="-1"
        aria-labelledby="exampleModalLabel" aria-hidden="true">
        <div class="modal-dialog modal-xl">
            <div class="modal-content">
                <!-- Tags -->
                <div class="container col mt-4">
                    <div class="form-control dropdown form-select" style="height: auto;">
                        <div style="display: flex; align-items: center; flex-wrap: wrap;">
                            <span v-for="(tag, index) in tradeTags" :key="index" class="tag txt-small"
                                :style="{ 'background-color': useGetTagInfo(tag.id).groupColor }"
                                @click="useTradeTagsChange('remove', index)">
                                {{ tag.name }}<span class="remove-tag">×</span>
                            </span>

                            <input type="text" v-model="tagInput" @input="useFilterTags"
                                @keydown.enter.prevent="useTradeTagsChange('add', tagInput)"
                                @keydown.tab.prevent="useTradeTagsChange('add', tagInput)"
                                class="form-control tag-input" placeholder="Add a tag">
                            <div class="clickable-area" v-on:click="useToggleTagsDropdown">
                            </div>
                        </div>
                    </div>

                    <ul id="dropdown-menu-tags" class="dropdown-menu-tags"
                        :style="[!showTagsList ? 'border: none;' : '']">
                        <span v-show="showTagsList" v-for="group in availableTags">
                            <h6 class="p-1 mb-0" :style="'background-color: ' + group.color + ';'"
                                v-show="useFilterSuggestions(group.id).filter(obj => obj.id == group.id)[0].tags.length > 0">
                                {{ group.name }}</h6>
                            <li v-for="(suggestion, index) in useFilterSuggestions(group.id).filter(obj => obj.id == group.id)[0].tags"
                                :key="index" :class="{ active: index === selectedTagIndex }"
                                @click="useTradeTagsChange('addFromDropdownMenu', suggestion)"
                                class="dropdown-item dropdown-item-tags">
                                <span class="ms-2">{{ suggestion.name }}</span>
                            </li>
                        </span>
                    </ul>
                </div>
                <div class="col text-center mt-4 mb-4">
                    <button class="btn btn-outline-primary btn-sm" v-on:click="closeTagsModal">Close</button>
                    <button class="btn btn-outline-success btn-sm ms-4" v-on:click="saveDailyTags()">Save</button>
                </div>
            </div>
        </div>
    </div>

    <!-- Whole-day note: user-entered, not automatic (see the bell icon above). -->
    <div class="modal fade" id="dayNoteModal" data-bs-backdrop="static" data-bs-keyboard="false" tabindex="-1"
        aria-labelledby="dayNoteModalLabel" aria-hidden="true">
        <div class="modal-dialog">
            <div class="modal-content">
                <div class="container col mt-4">
                    <label class="dashInfoTitle mb-1"><i class="uil uil-bell me-1"></i>Day note</label>
                    <!-- Uncontrolled on purpose -- see dayNoteEl. -->
                    <textarea ref="dayNoteEl" class="form-control" rows="5"
                        placeholder="Anything worth flagging about this whole day..."></textarea>
                </div>
                <div class="col text-center mt-4 mb-4">
                    <button class="btn btn-outline-primary btn-sm" data-bs-dismiss="modal">Close</button>
                    <button class="btn btn-outline-success btn-sm ms-4" v-on:click="saveDayNote()">Save</button>
                </div>
            </div>
        </div>
    </div>

    <!-- Whole-week note: user-entered summary/callout for the current ISO week. -->
    <div class="modal fade" id="weekNoteModal" data-bs-backdrop="static" data-bs-keyboard="false" tabindex="-1"
        aria-labelledby="weekNoteModalLabel" aria-hidden="true">
        <div class="modal-dialog">
            <div class="modal-content">
                <div class="container col mt-4">
                    <label class="dashInfoTitle mb-1"><i class="uil uil-bell me-1"></i>Week note</label>
                    <!-- Uncontrolled on purpose -- see weekNoteEl. -->
                    <textarea ref="weekNoteEl" class="form-control" rows="16"
                        placeholder="Anything worth flagging about this whole week..."></textarea>
                </div>
                <div class="col text-center mt-4 mb-4">
                    <button class="btn btn-outline-primary btn-sm" data-bs-dismiss="modal">Close</button>
                    <button class="btn btn-outline-success btn-sm ms-4" v-on:click="saveWeekNote()">Save</button>
                </div>
            </div>
        </div>
    </div>

</template>

<style scoped>
.dayChatPill {
    display: inline-flex; align-items: center; vertical-align: middle; gap: 0.1rem;
    font-size: 0.7rem; font-weight: 600; line-height: 1; padding: 0.18rem 0.45rem; border-radius: 999px;
    color: #2f9bff; background: rgba(47, 155, 255, 0.12); border: 1px solid rgba(47, 155, 255, 0.35); text-decoration: none;
}
.dayChatPill:hover { background: rgba(47, 155, 255, 0.22); color: #2f9bff; }
.dayChatPill.has { background: #2f9bff; color: #fff; border-color: #2f9bff; }
.dayChatCount { margin-left: 0.3rem; padding: 0.05rem 0.3rem; border-radius: 999px; background: rgba(255, 255, 255, 0.25); font-size: 0.65rem; }

/* Entry reviews inside the day's Diary tab. */
.dayReviews {
    margin-top: 1rem;
    padding-top: 0.8rem;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
}

.dayReviewsLabel {
    display: block;
    font-size: 0.7rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--white-60);
    margin-bottom: 0.6rem;
}

.dayReviewsCount {
    margin-left: 0.35rem;
    padding: 0.05rem 0.35rem;
    border-radius: 0.25rem;
    background: rgba(255, 255, 255, 0.06);
}

.dayReview {
    padding-left: 0.65rem;
    border-left: 2px solid rgba(47, 155, 255, 0.5);
    margin-bottom: 0.9rem;
}

.dayReviewHead {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.3rem;
}

.sideTag {
    font-size: 0.68rem;
    font-weight: 700;
    padding: 0.05rem 0.4rem;
    border-radius: 0.25rem;
}

.sideTag.buy { color: #00CA73; background: rgba(0, 202, 115, 0.12); }
.sideTag.sell { color: #F6465D; background: rgba(246, 70, 93, 0.12); }

.dayReviewTime, .dayReviewLot {
    font-size: 0.75rem;
    color: var(--white-60);
    margin-right: 0.15rem;
}

.reviewChip {
    font-size: 0.7rem;
    padding: 0.05rem 0.4rem;
    border-radius: 0.25rem;
    border: 1px solid transparent;
    white-space: nowrap;
}

.reviewChip.ok { color: #00CA73; background: rgba(0, 202, 115, 0.1); border-color: rgba(0, 202, 115, 0.3); }
.reviewChip.bad { color: #F6465D; background: rgba(246, 70, 93, 0.1); border-color: rgba(246, 70, 93, 0.3); }
.reviewChip.emotion { background: transparent; text-transform: capitalize; }

.dayReviewText {
    margin-top: 0.35rem;
    font-size: 0.82rem;
    line-height: 1.55;
    color: var(--white-60);
    white-space: pre-wrap;
}



.weekNoteCard {
    padding: 0.75rem 1rem;
    cursor: pointer;
}

.weekNoteText {
    white-space: pre-wrap;
    max-height: 28rem;
    overflow-y: auto;
}

:deep(.wnHi) {
    font-weight: 700;
}

:deep(.wnHiLoss) {
    color: #ef4444;
}

:deep(.wnHiGain) {
    color: #22c55e;
}

:deep(.wnHiWarn) {
    color: #f59e0b;
}

.dayFilesLine {
    margin-top: 0.35rem;
    display: flex; flex-wrap: wrap; align-items: center; row-gap: 0.3rem;
}

/* Day note bell: faint/outline-weight when empty, bold + amber when a note is
   set, so a flagged day is obvious scanning down the list. */
.dayNoteBell {
    opacity: 0.35;
}

.dayNoteBellSet {
    opacity: 1;
    color: #f59e0b;
    font-weight: 700;
    text-shadow: 0 0 6px rgba(245, 158, 11, 0.5);
}

/* History view-by toolbar */
.histToolbar {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.25rem 0.5rem;
    border-radius: 0.5rem;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
}

.histToolbarLabel {
    font-size: 0.65rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    opacity: 0.5;
    font-weight: 600;
}

/* Segmented control (Daily / Weekly / Monthly) — matches the dark theme accent */
.histSeg {
    display: inline-flex;
    gap: 2px;
    padding: 2px;
    border-radius: 0.45rem;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.08);
}

.histSegBtn {
    border: 0;
    background: transparent;
    color: rgba(255, 255, 255, 0.6);
    font-size: 0.72rem;
    font-weight: 600;
    padding: 0.2rem 0.7rem;
    border-radius: 0.35rem;
    cursor: pointer;
    transition: background-color 0.15s ease, color 0.15s ease;
}

.histSegBtn:hover {
    color: rgba(255, 255, 255, 0.92);
}

.histSegBtn.active {
    background: var(--accent, #2f9bff);
    color: #fff;
}

/* Week/Month group header in the History view */
.histGroupHead {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    flex-wrap: wrap;
    padding: 0.65rem 1rem;
    border-radius: 0.6rem;
    background: linear-gradient(90deg, rgba(255, 255, 255, 0.055), rgba(255, 255, 255, 0.02));
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-left-width: 4px;
}

.histGroupHead.histPos {
    border-left-color: #16a34a;
}

.histGroupHead.histNeg {
    border-left-color: #dc2626;
}

.histGroupLabel {
    display: flex;
    align-items: center;
    font-weight: 700;
    font-size: 1.02rem;
    color: var(--white-87, rgba(255, 255, 255, 0.87));
}

.histGroupLabel i {
    opacity: 0.55;
}

.histGroupStats {
    display: flex;
    align-items: center;
    gap: 0.6rem;
}

.histGroupPnl {
    font-weight: 800;
    font-size: 1.05rem;
}

.histGroupHead.histPos .histGroupPnl {
    color: #16a34a;
}

.histGroupHead.histNeg .histGroupPnl {
    color: #dc2626;
}

.histGroupTrades {
    font-size: 0.72rem;
    font-weight: 600;
    padding: 0.15rem 0.6rem;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.08);
    color: rgba(255, 255, 255, 0.65);
    white-space: nowrap;
}

/* Trading Plan step badge + skip/restore control in Trades table */
.planBadgeWrap {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    white-space: nowrap;
}

.planStepBadge {
    display: inline-block;
    font-size: 0.72rem;
    font-weight: 700;
    padding: 0.08rem 0.42rem;
    border-radius: 999px;
    text-decoration: none;
    border: 1px solid transparent;
}

.planStepPos {
    color: #00CA73;
    background: rgba(0, 202, 115, 0.12);
    border-color: rgba(0, 202, 115, 0.35);
}

.planStepNeg {
    color: #f59e0b;
    background: rgba(245, 158, 11, 0.12);
    border-color: rgba(245, 158, 11, 0.35);
}

.planSkippedBadge {
    font-size: 0.7rem;
    padding: 0.06rem 0.38rem;
    border-radius: 999px;
    color: rgba(255, 255, 255, 0.55);
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.12);
}

.planMergeCheck {
    margin: 0;
    cursor: pointer;
    flex-shrink: 0;
}

.planSplitBtn,
.planSkipBtn {
    border: 0;
    background: transparent;
    color: rgba(255, 255, 255, 0.5);
    padding: 0 0.15rem;
    line-height: 1;
    cursor: pointer;
    font-size: 0.85rem;
}

.planSplitBtn:hover {
    color: #38bdf8;
}

.planSkipBtn:hover {
    color: #ef4444;
}

.planSkipBtn.restore:hover {
    color: #2f9bff;
}

/* Sidebar Trading Plan Tracker card */
.planTrackerCard {
    padding: 0.75rem 1rem;
}

.planSideMerge {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.4rem;
    padding: 0.35rem 0.5rem;
    border-radius: 0.4rem;
    background: rgba(47, 155, 255, 0.1);
    border: 1px solid rgba(47, 155, 255, 0.28);
}

.planSideRow {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    font-size: 0.84rem;
}

.planSideProgress {
    display: flex;
    align-items: center;
    gap: 0.5rem;
}

.planSideTrack {
    flex: 1;
    height: 6px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.08);
    overflow: hidden;
}

.planSideFill {
    height: 100%;
    border-radius: 999px;
    background: linear-gradient(90deg, #2f9bff, #00CA73);
    transition: width 0.25s ease;
}

.planSidePct {
    font-size: 0.74rem;
    color: rgba(255, 255, 255, 0.75);
    white-space: nowrap;
}

.planSideNext {
    padding: 0.4rem 0.55rem;
    border-radius: 0.4rem;
    background: rgba(47, 155, 255, 0.08);
    border: 1px solid rgba(47, 155, 255, 0.22);
}
</style>