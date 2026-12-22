<script setup>
// Journal chat page: chat history (one conversation per trading day) on the left,
// the selected day's chat full height on the right. ?day=<dateUnix> opens a day,
// which is how the History cards link here.
import { ref, computed, onBeforeMount, watch } from 'vue'
import axios from 'axios'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc.js'; dayjs.extend(utc)
import timezone from 'dayjs/plugin/timezone.js'; dayjs.extend(timezone)
import DayChat from '../components/DayChat.vue'
import FpDate from '../components/FpDate.vue'
import { useAuthHeaders } from '../utils/apiAuth'
import { timeZoneTrade } from '../stores/globals'

const chats = ref([])
const listError = ref('')
const tz = () => timeZoneTrade.value || 'UTC'
// Same key as the History day cards: start of the day in the trade timezone.
const dayStart = (ymd) => dayjs.tz(ymd, tz()).startOf('day').unix()
const ymdOf = (unix) => dayjs.unix(unix).tz(tz()).format('YYYY-MM-DD')

const fromUrl = Number(new URLSearchParams(window.location.search).get('day'))
const selected = ref(Number.isFinite(fromUrl) && fromUrl > 0 ? fromUrl : dayStart(dayjs().tz(tz()).format('YYYY-MM-DD')))
const pickDate = ref(ymdOf(selected.value))
const showList = ref(false)   // mobile: history drawer

watch(selected, (v) => {
    pickDate.value = ymdOf(v)
    const url = new URL(window.location.href)
    url.searchParams.set('day', String(v))
    window.history.replaceState(null, '', url)
    showList.value = false
})
watch(pickDate, (d) => { if (d && ymdOf(selected.value) !== d) selected.value = dayStart(d) })

async function loadList() {
    try {
        const { data } = await axios.get('/api/daychat/list', { headers: useAuthHeaders() })
        chats.value = data.chats || []
        listError.value = ''
    } catch (e) {
        listError.value = e?.response?.data?.error || e.message
    }
}
onBeforeMount(loadList)

// Remounts the open chat after its day is deleted from the list.
const chatKey = ref(0)
async function deleteChat(dateUnix) {
    if (!window.confirm(`Delete the whole chat of ${label(dateUnix)}? Messages and attached charts are removed for good.`)) return
    try {
        await axios.delete('/api/daychat', { params: { dateUnix }, headers: useAuthHeaders() })
        if (dateUnix === selected.value) chatKey.value++
        await loadList()
    } catch (e) {
        listError.value = e?.response?.data?.error || e.message
    }
}

// Today is offered at the top even before it has a message.
const rows = computed(() => {
    const today = dayStart(dayjs().tz(tz()).format('YYYY-MM-DD'))
    const list = [...chats.value]
    for (const d of [today, selected.value]) {
        if (!list.some((c) => c.dateUnix === d)) list.push({ dateUnix: d, count: 0, title: '' })
    }
    return list.sort((a, b) => b.dateUnix - a.dateUnix)
})
const label = (unix) => dayjs.unix(unix).tz(tz()).format('ddd D MMM YYYY')
const selectedLabel = computed(() => dayjs.unix(selected.value).tz(tz()).format('dddd D MMMM YYYY'))
</script>

<template>
    <div class="jcPage">
        <aside :class="['jcSide', { open: showList }]">
            <div class="jcSideHead">
                <div class="jcSideTitle">Chats</div>
                <label class="jcNewLabel"><i class="uil uil-plus me-1"></i>New chat for a day</label>
                <FpDate mode="date" v-model="pickDate" class="jcPick" />
            </div>
            <div v-if="listError" class="txt-small redTrade px-2">{{ listError }}</div>
            <div class="jcRows">
                <button v-for="c in rows" :key="c.dateUnix" type="button"
                    :class="['jcRow', { active: c.dateUnix === selected }]" v-on:click="selected = c.dateUnix">
                    <div class="jcRowTop">
                        <span>{{ label(c.dateUnix) }}</span>
                        <span>
                            <i v-if="c.hasSummary" class="uil uil-clipboard-notes jcSum" title="Has a day summary"></i>
                            <i v-if="c.count" class="uil uil-trash-alt jcDel" title="Delete this chat"
                                v-on:click.stop="deleteChat(c.dateUnix)"></i>
                        </span>
                    </div>
                    <div class="jcRowSub">{{ c.count ? (c.title || 'Chart') : 'New chat' }}</div>
                </button>
            </div>
        </aside>

        <section class="jcMain">
            <div class="jcHead">
                <button type="button" class="jcBurger" v-on:click="showList = !showList" title="Chats"><i class="uil uil-bars"></i></button>
                <div>
                    <div class="jcTitle">{{ selectedLabel }}</div>
                    <div class="txt-small text-muted">AI Trade Talk · the coach reads your charts against this day's trades</div>
                </div>
                <a class="ms-auto txt-small" href="/daily">Back to History</a>
            </div>
            <DayChat :key="chatKey" :date-unix="selected" class="jcChat" @changed="loadList" />
        </section>
    </div>
</template>

<style scoped>
/* Full content height: the page scrolls inside the chat, not the window. */
.jcPage { display: flex; height: calc(100vh - 110px); min-height: 420px; gap: 0.75rem; }
.jcSide {
    width: 270px; flex-shrink: 0; display: flex; flex-direction: column; min-height: 0;
    border: 1px solid rgba(255, 255, 255, 0.07); border-radius: 0.75rem; background: rgba(255, 255, 255, 0.02);
}
.jcSideHead { padding: 0.75rem; border-bottom: 1px solid rgba(255, 255, 255, 0.06); }
.jcSideTitle { font-weight: 600; margin-bottom: 0.5rem; }
.jcRows { overflow-y: auto; flex: 1; padding: 0.4rem; }
.jcRow {
    display: block; width: 100%; text-align: left; border: 0; color: inherit; background: transparent;
    border-radius: 0.5rem; padding: 0.5rem 0.6rem; margin-bottom: 2px;
}
.jcRow:hover { background: rgba(255, 255, 255, 0.05); }
.jcRow.active { background: rgba(47, 155, 255, 0.16); }
.jcRowTop { display: flex; justify-content: space-between; font-size: 0.86rem; font-weight: 500; }
.jcRowSub { font-size: 0.76rem; opacity: 0.55; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.jcSum { color: #f5c542; }
.jcDel { margin-left: 0.4rem; opacity: 0; transition: opacity 0.15s; }
.jcRow:hover .jcDel, .jcRow.active .jcDel { opacity: 0.55; }
.jcDel:hover { opacity: 1 !important; color: #F6465D; }
.jcNewLabel { display: block; font-size: 0.75rem; opacity: 0.65; margin-bottom: 0.25rem; }
.jcMain {
    flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0;
    border: 1px solid rgba(255, 255, 255, 0.07); border-radius: 0.75rem; background: rgba(255, 255, 255, 0.015);
}
.jcHead { display: flex; align-items: center; gap: 0.6rem; padding: 0.7rem 1rem; border-bottom: 1px solid rgba(255, 255, 255, 0.06); }
.jcTitle { font-weight: 600; font-size: 1.05rem; }
.jcChat { flex: 1; min-height: 0; }
.jcBurger { display: none; border: 0; background: transparent; color: inherit; font-size: 1.3rem; }
@media (max-width: 860px) {
    .jcBurger { display: inline-block; }
    .jcSide { display: none; position: absolute; z-index: 20; height: calc(100vh - 130px); background: #1b1d24; }
    .jcSide.open { display: flex; }
    .jcPage { position: relative; }
}
</style>
