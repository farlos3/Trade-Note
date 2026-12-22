<script setup>
// One trading day's journal as a chat: the trader posts chart screenshots and their
// reasoning, an AI coach answers (and asks back), and "Summarize day" closes it out.
// Stored server-side per day (`dayChats`, see /api/daychat in index.mjs). Fills its
// parent's height: the Journal chat page gives it the whole content area.
import { ref, watch, nextTick } from 'vue'
import axios from 'axios'
import { useAuthHeaders } from '../utils/apiAuth'
import { activeAccount } from '../utils/mt5Accounts'
import { timeZoneTrade } from '../stores/globals'
import { activePlan } from '../utils/planStore'
import { usePlanTracker } from '../utils/usePlanTracker'
import { buildPlanContext } from '../utils/planContext'

const props = defineProps({ dateUnix: { type: Number, required: true } })
const emit = defineEmits(['changed'])

const MAX_IMAGES = 4
const loading = ref(false)
const messages = ref([])
const draft = ref('')
const pending = ref([])        // data URLs waiting to be sent
const busy = ref(false)
const error = ref('')
const listEl = ref(null)
const fileEl = ref(null)
const inputEl = ref(null)

// "Read my plan": send the Per-Trade Plan, progress and its Monte Carlo with each message,
// so the coach can say how far the day kept to the plan.
const PLAN_KEY = 'tradenote_daychat_plan'
const usePlan = ref(localStorage.getItem(PLAN_KEY) === '1')
watch(usePlan, (v) => localStorage.setItem(PLAN_KEY, v ? '1' : '0'))
const { tracker } = usePlanTracker()
function planContext() {
    let sim = {}
    try { sim = JSON.parse(localStorage.getItem(`tradenote_risk_sim_v1:${activePlan.value.id}`)) || {} } catch { /* none saved */ }
    return buildPlanContext({ plan: activePlan.value, tracker: tracker.value, sim })
}

const scrollDown = () => nextTick(() => { if (listEl.value) listEl.value.scrollTop = listEl.value.scrollHeight })

async function load() {
    loading.value = true
    error.value = ''
    messages.value = []
    try {
        const { data } = await axios.get('/api/daychat', { params: { dateUnix: props.dateUnix }, headers: useAuthHeaders() })
        messages.value = data.messages || []
        if (data.aiEnabled === false) error.value = 'AI is off: set GROQ_API_KEY or GEMINI_API_KEY on the server. Messages are still saved.'
        scrollDown()
    } catch (e) {
        error.value = e?.response?.data?.error || e.message
    } finally {
        loading.value = false
        nextTick(() => inputEl.value && inputEl.value.focus())
    }
}
watch(() => props.dateUnix, () => { draft.value = ''; pending.value = []; load() }, { immediate: true })

// Screenshots are shrunk before upload: a 4K chart is ~5 MB and the model needs far less.
function shrink(file, maxSide = 1600) {
    return new Promise((resolve, reject) => {
        const img = new Image()
        img.onload = () => {
            const k = Math.min(1, maxSide / Math.max(img.width, img.height))
            const c = document.createElement('canvas')
            c.width = Math.round(img.width * k); c.height = Math.round(img.height * k)
            c.getContext('2d').drawImage(img, 0, 0, c.width, c.height)
            URL.revokeObjectURL(img.src)
            resolve(c.toDataURL('image/jpeg', 0.85))
        }
        img.onerror = reject
        img.src = URL.createObjectURL(file)
    })
}
async function addFiles(files) {
    for (const f of files) {
        if (!f.type.startsWith('image/')) continue
        if (pending.value.length >= MAX_IMAGES) { error.value = `At most ${MAX_IMAGES} charts per message`; break }
        pending.value.push(await shrink(f))
    }
}
const onPick = (e) => { addFiles([...e.target.files]); e.target.value = '' }
const onPaste = (e) => {
    const files = [...(e.clipboardData?.items || [])].filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean)
    if (files.length) { e.preventDefault(); addFiles(files) }
}
const onDrop = (e) => addFiles([...(e.dataTransfer?.files || [])])

async function post(action) {
    if (busy.value) return
    if (action === 'send' && !draft.value.trim() && !pending.value.length) return
    busy.value = true
    error.value = ''
    const body = { dateUnix: props.dateUnix, tz: timeZoneTrade.value, account: activeAccount.value, action }
    if (usePlan.value) body.plan = planContext()
    if (action === 'send') {
        body.text = draft.value
        body.images = pending.value
        // show it at once; the server's copy replaces it
        messages.value = [...messages.value, { role: 'user', text: draft.value, images: pending.value.map((url) => ({ url })), at: new Date().toISOString(), sending: true }]
        draft.value = ''
        pending.value = []
    }
    scrollDown()
    try {
        const { data } = await axios.post('/api/daychat', body, { headers: useAuthHeaders() })
        messages.value = data.messages || []
        if (data.aiError) error.value = data.aiError
        emit('changed')
    } catch (e) {
        error.value = e?.response?.data?.error || e.message
        messages.value = messages.value.filter((m) => !m.sending)
        if (action === 'send') { draft.value = body.text; pending.value = body.images }
    } finally {
        busy.value = false
        scrollDown()
    }
}
// One line that grows with the text (up to the CSS max-height), like a chat app.
function grow() {
    const el = inputEl.value
    if (!el) return
    el.style.height = 'auto'
    el.style.height = el.scrollHeight + 'px'
}
watch(draft, () => nextTick(grow))
const onKey = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); post('send') } }
async function deleteMessage(m) {
    if (busy.value || !window.confirm('Delete this message?' + ((m.images || []).length ? ' Its charts are removed too.' : ''))) return
    try {
        const { data } = await axios.delete('/api/daychat', { params: { dateUnix: props.dateUnix, at: m.at }, headers: useAuthHeaders() })
        messages.value = data.messages || []
        emit('changed')
    } catch (e) {
        error.value = e?.response?.data?.error || e.message
    }
}
const timeOf = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '')
</script>

<template>
    <div class="dcBox" @dragover.prevent @drop.prevent="onDrop">
        <div ref="listEl" class="dcList">
            <div class="dcInner">
                <div v-if="loading" class="text-muted dcEmpty">Loading…</div>
                <div v-else-if="!messages.length" class="dcEmpty">
                    <div class="dcEmptyTitle">How did this day go?</div>
                    <div class="text-muted">Post a chart (attach, paste or drop it) and say why you took or skipped the trade.
                        The coach reads it against this day's trades and asks back.</div>
                </div>
                <div v-for="(m, i) in messages" :key="i" :class="['dcMsg', m.role === 'ai' ? 'ai' : 'me', { summary: m.kind === 'summary', sending: m.sending }]">
                    <div v-if="m.kind === 'summary'" class="dcTag">Day summary</div>
                    <div v-if="m.images && m.images.length" class="dcImgs">
                        <a v-for="(img, j) in m.images" :key="j" :href="img.url" target="_blank" rel="noopener"><img :src="img.url" alt="chart" /></a>
                    </div>
                    <div v-if="m.text" class="dcText">{{ m.text }}</div>
                    <div class="dcTime">{{ m.role === 'ai' ? 'Coach' : 'You' }} · {{ timeOf(m.at) }}<span v-if="m.model"> · {{ m.model }}</span>
                        <i v-if="!m.sending && m.at" class="uil uil-trash-alt dcDel" title="Delete this message"
                            v-on:click="deleteMessage(m)"></i></div>
                </div>
                <div v-if="busy" class="dcMsg ai sending"><div class="dcText">Coach is reading…</div></div>
            </div>
        </div>

        <div class="dcComposer">
            <div v-if="error" class="dcError txt-small">{{ error }}</div>
            <div v-if="pending.length" class="dcPending">
                <span v-for="(src, i) in pending" :key="i" class="dcThumb">
                    <img :src="src" alt="chart to send" />
                    <i class="uil uil-times pointerClass" title="Remove" v-on:click="pending.splice(i, 1)"></i>
                </span>
            </div>
            <div class="dcInput">
                <button type="button" class="dcIcon" title="Attach chart screenshots (or paste / drop them)" v-on:click="fileEl.click()" :disabled="busy">
                    <i class="uil uil-image-plus"></i>
                </button>
                <input ref="fileEl" type="file" accept="image/*" multiple class="d-none" @change="onPick" />
                <textarea ref="inputEl" v-model="draft" rows="1" placeholder="Why this entry? What did you see?"
                    @keydown="onKey" @paste="onPaste" @input="grow" :disabled="busy"></textarea>
                <button type="button" class="dcSend" v-on:click="post('send')" :disabled="busy" title="Send">
                    <i class="uil uil-message"></i>
                </button>
            </div>
            <div class="dcFoot">
                <span class="text-muted">Enter send · Shift+Enter new line · paste or drop up to {{ MAX_IMAGES }} charts</span>
                <label class="dcPlanOpt" :title="`Send ${activePlan.name}: targets, progress and its Monte Carlo, so the coach checks the day against the plan`">
                    <input type="checkbox" v-model="usePlan" /> Read my plan + Monte Carlo
                </label>
                <button type="button" class="dcLink" v-on:click="post('summary')" :disabled="busy || !messages.length">
                    <i class="uil uil-clipboard-notes me-1"></i>Summarize day
                </button>
            </div>
        </div>
    </div>
</template>

<style scoped>
.dcBox { display: flex; flex-direction: column; height: 100%; min-height: 0; }
.dcList { flex: 1; overflow-y: auto; min-height: 0; }
.dcInner { max-width: 860px; margin: 0 auto; padding: 1rem 1rem 0.5rem; display: flex; flex-direction: column; gap: 0.9rem; }
.dcEmpty { margin: 18vh auto 0; text-align: center; max-width: 480px; }
.dcEmptyTitle { font-size: 1.4rem; font-weight: 600; margin-bottom: 0.5rem; }
.dcMsg { max-width: 80%; padding: 0.65rem 0.9rem; border-radius: 1rem; font-size: 0.95rem; line-height: 1.55; }
.dcMsg.me { align-self: flex-end; background: rgba(47, 155, 255, 0.16); border-bottom-right-radius: 0.25rem; }
.dcMsg.ai { align-self: flex-start; background: rgba(255, 255, 255, 0.05); border-bottom-left-radius: 0.25rem; }
.dcMsg.summary { max-width: 100%; align-self: stretch; border: 1px solid rgba(245, 197, 66, 0.45); background: rgba(245, 197, 66, 0.07); }
.dcMsg.sending { opacity: 0.6; }
.dcTag { font-size: 0.72rem; font-weight: 700; color: #f5c542; text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 0.25rem; }
.dcText { white-space: pre-wrap; word-break: break-word; }
.dcTime { font-size: 0.7rem; opacity: 0.5; margin-top: 0.3rem; }
.dcDel { margin-left: 0.4rem; cursor: pointer; opacity: 0; transition: opacity 0.15s; }
.dcMsg:hover .dcDel { opacity: 1; }
.dcDel:hover { color: #F6465D; }
.dcImgs { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-bottom: 0.4rem; }
.dcImgs img { max-width: min(520px, 100%); max-height: 340px; border-radius: 0.5rem; display: block; }
.dcComposer { max-width: 860px; width: 100%; margin: 0 auto; padding: 0.5rem 1rem 0.9rem; }
.dcError { color: #F6465D; margin-bottom: 0.4rem; }
.dcPending { display: flex; gap: 0.5rem; margin-bottom: 0.5rem; flex-wrap: wrap; }
.dcThumb { position: relative; }
.dcThumb img { height: 64px; border-radius: 0.35rem; display: block; }
.dcThumb i { position: absolute; top: -6px; right: -6px; background: #222; border-radius: 50%; padding: 0 3px; font-size: 0.8rem; }
.dcInput {
    display: flex; gap: 0.35rem; align-items: center;
    border: 1px solid rgba(255, 255, 255, 0.12); border-radius: 1.5rem; padding: 0.3rem 0.35rem 0.3rem 0.5rem;
    background: rgba(255, 255, 255, 0.04);
}
.dcInput:focus-within { border-color: rgba(47, 155, 255, 0.5); }
.dcInput textarea {
    flex: 1; resize: none; border: 0; outline: 0; background: transparent; color: inherit;
    font-size: 0.92rem; line-height: 1.45; max-height: 30vh; padding: 0.35rem 0.25rem; overflow-y: auto;
}
.dcInput textarea::placeholder { color: rgba(237, 240, 247, 0.4); }
.dcIcon, .dcSend, .dcLink { border: 0; color: inherit; }
.dcIcon, .dcSend {
    width: 34px; height: 34px; flex-shrink: 0; border-radius: 50%;
    display: inline-flex; align-items: center; justify-content: center; font-size: 1.1rem; padding: 0;
}
.dcIcon { background: transparent; opacity: 0.75; }
.dcIcon:hover { background: rgba(255, 255, 255, 0.08); opacity: 1; }
.dcSend { background: #2f9bff; color: #fff; }
.dcPlanOpt { display: inline-flex; align-items: center; gap: 0.3rem; margin: 0 0 0 auto; cursor: pointer; color: var(--white-60); }
.dcFoot { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; font-size: 0.72rem; margin-top: 0.35rem; padding: 0 0.6rem; }
.dcLink { background: transparent; color: #f5c542; }
button:disabled { opacity: 0.45; }
</style>
