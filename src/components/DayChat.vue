<script setup>
// One trading day's journal as a chat: the trader posts chart screenshots and their
// reasoning, an AI coach answers (and asks back), and "Summarize day" closes it out.
// Stored server-side per day (`dayChats`, see /api/daychat in index.mjs).
import { ref, computed, nextTick } from 'vue'
import axios from 'axios'
import { useAuthHeaders } from '../utils/apiAuth'
import { activeAccount } from '../utils/mt5Accounts'
import { timeZoneTrade } from '../stores/globals'

const props = defineProps({ dateUnix: { type: Number, required: true } })

const MAX_IMAGES = 4
const open = ref(false)
const loaded = ref(false)
const messages = ref([])
const draft = ref('')
const pending = ref([])        // data URLs waiting to be sent
const busy = ref(false)
const error = ref('')
const listEl = ref(null)
const fileEl = ref(null)
const count = computed(() => messages.value.length)

const scrollDown = () => nextTick(() => { if (listEl.value) listEl.value.scrollTop = listEl.value.scrollHeight })

async function toggle() {
    open.value = !open.value
    if (open.value && !loaded.value) {
        try {
            const { data } = await axios.get('/api/daychat', { params: { dateUnix: props.dateUnix }, headers: useAuthHeaders() })
            messages.value = data.messages || []
            if (data.aiEnabled === false) error.value = 'AI is off: set GEMINI_API_KEY on the server. Messages are still saved.'
            loaded.value = true
            scrollDown()
        } catch (e) {
            error.value = e?.response?.data?.error || e.message
        }
    }
}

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
    if (action === 'send') {
        body.text = draft.value
        body.images = pending.value
        // show it at once; the server's copy replaces it
        messages.value = [...messages.value, { role: 'user', text: draft.value, images: pending.value.map((url) => ({ url })), at: new Date().toISOString(), sending: true }]
        draft.value = ''
        pending.value = []
        scrollDown()
    }
    try {
        const { data } = await axios.post('/api/daychat', body, { headers: useAuthHeaders() })
        messages.value = data.messages || []
        if (data.aiError) error.value = data.aiError
    } catch (e) {
        error.value = e?.response?.data?.error || e.message
        messages.value = messages.value.filter((m) => !m.sending)
        if (action === 'send') { draft.value = body.text; pending.value = body.images }
    } finally {
        busy.value = false
        scrollDown()
    }
}
const onKey = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); post('send') } }
const timeOf = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '')
</script>

<template>
    <div class="dcWrap">
        <span class="pointerClass txt-small" v-on:click="toggle">
            <i class="uil uil-comment-alt-image me-1"></i>Journal chat<span v-if="loaded && count"> ({{ count }})</span>
            <i :class="['uil ms-1', open ? 'uil-angle-up' : 'uil-angle-down']"></i>
        </span>

        <div v-if="open" class="dcBox mt-2" @dragover.prevent @drop.prevent="onDrop">
            <div ref="listEl" class="dcList">
                <div v-if="loaded && !messages.length" class="text-muted txt-small dcEmpty">
                    Post a chart and say why you took (or skipped) the trade. The coach answers and asks back.
                </div>
                <div v-for="(m, i) in messages" :key="i" :class="['dcMsg', m.role === 'ai' ? 'ai' : 'me', { summary: m.kind === 'summary', sending: m.sending }]">
                    <div v-if="m.kind === 'summary'" class="dcTag">Day summary</div>
                    <div v-if="m.images && m.images.length" class="dcImgs">
                        <a v-for="(img, j) in m.images" :key="j" :href="img.url" target="_blank" rel="noopener"><img :src="img.url" alt="chart" /></a>
                    </div>
                    <div v-if="m.text" class="dcText">{{ m.text }}</div>
                    <div class="dcTime">{{ m.role === 'ai' ? 'Coach' : 'You' }} · {{ timeOf(m.at) }}<span v-if="m.model"> · {{ m.model }}</span></div>
                </div>
                <div v-if="busy" class="dcMsg ai sending"><div class="dcText">Coach is reading…</div></div>
            </div>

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
                <textarea v-model="draft" rows="2" class="form-control form-control-sm"
                    placeholder="Why this entry? What did you see on the chart? (Enter to send, Shift+Enter new line, paste a screenshot)"
                    @keydown="onKey" @paste="onPaste" :disabled="busy"></textarea>
                <button type="button" class="dcSend" v-on:click="post('send')" :disabled="busy">Send</button>
            </div>
            <div class="mt-1 text-end">
                <button type="button" class="dcLink txt-small" v-on:click="post('summary')" :disabled="busy || !messages.length">
                    <i class="uil uil-clipboard-notes me-1"></i>Summarize day
                </button>
            </div>
        </div>
    </div>
</template>

<style scoped>
.dcBox { border: 1px solid rgba(255, 255, 255, 0.08); border-radius: 0.5rem; padding: 0.6rem; background: rgba(255, 255, 255, 0.02); }
.dcList { max-height: 460px; overflow-y: auto; display: flex; flex-direction: column; gap: 0.5rem; padding: 0.2rem; }
.dcEmpty { padding: 0.5rem; }
.dcMsg { max-width: 85%; padding: 0.5rem 0.7rem; border-radius: 0.7rem; font-size: 0.88rem; }
.dcMsg.me { align-self: flex-end; background: rgba(47, 155, 255, 0.16); border-bottom-right-radius: 0.2rem; }
.dcMsg.ai { align-self: flex-start; background: rgba(255, 255, 255, 0.06); border-bottom-left-radius: 0.2rem; }
.dcMsg.summary { max-width: 100%; align-self: stretch; border: 1px solid rgba(245, 197, 66, 0.45); background: rgba(245, 197, 66, 0.07); }
.dcMsg.sending { opacity: 0.6; }
.dcTag { font-size: 0.7rem; font-weight: 700; color: #f5c542; text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 0.2rem; }
.dcText { white-space: pre-wrap; word-break: break-word; }
.dcTime { font-size: 0.68rem; opacity: 0.5; margin-top: 0.25rem; }
.dcImgs { display: flex; flex-wrap: wrap; gap: 0.35rem; margin-bottom: 0.35rem; }
.dcImgs img { max-width: 260px; max-height: 180px; border-radius: 0.4rem; display: block; }
.dcError { color: #F6465D; margin-top: 0.4rem; }
.dcPending { display: flex; gap: 0.4rem; margin-top: 0.5rem; flex-wrap: wrap; }
.dcThumb { position: relative; }
.dcThumb img { height: 56px; border-radius: 0.3rem; display: block; }
.dcThumb i { position: absolute; top: -6px; right: -6px; background: #222; border-radius: 50%; padding: 0 3px; font-size: 0.8rem; }
.dcInput { display: flex; gap: 0.4rem; align-items: flex-end; margin-top: 0.5rem; }
.dcInput textarea { resize: vertical; }
.dcIcon, .dcSend, .dcLink { border: 0; border-radius: 0.4rem; color: inherit; }
.dcIcon { background: rgba(255, 255, 255, 0.06); padding: 0.35rem 0.55rem; font-size: 1.05rem; }
.dcSend { background: rgba(47, 155, 255, 0.25); color: #2f9bff; font-weight: 600; padding: 0.4rem 0.8rem; }
.dcLink { background: transparent; color: #f5c542; }
button:disabled { opacity: 0.5; }
</style>
