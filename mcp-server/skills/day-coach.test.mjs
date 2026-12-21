// node mcp-server/skills/day-coach.test.mjs
import { buildDayCoachPrompt, shapeDayTrades, toGeminiContents, toOpenAIMessages, stripThinking, MAX_IMAGES_TO_MODEL } from './day-coach.mjs'

let failures = 0
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) failures++ }

const trades = shapeDayTrades([{ symbol: 'XAUUSD', direction: 'long', entryTime: 1766368800, exitTime: 1766370600, entryPrice: 1, exitPrice: 2, size: 0.1, net: 12.345 }], 'Asia/Bangkok')
check('times in trade tz', trades[0].open === '09:00' && trades[0].close === '09:30')
check('pnl rounded', trades[0].pnl === 12.35)

const reply = buildDayCoachPrompt({ day: '2025-12-22', trades, mode: 'reply' })
const summary = buildDayCoachPrompt({ day: '2025-12-22', trades, mode: 'summary' })
check('reply prompt asks one question', /ONE short question/.test(reply) && !/One rule for tomorrow/.test(reply))
check('summary prompt has its headings', /One rule for tomorrow/.test(summary))
check('prompt carries the trades', reply.includes('XAUUSD'))
check('no trades says so', buildDayCoachPrompt({ day: 'd', trades: [] }).includes('none recorded'))

const img = (n) => ({ url: `u${n}` })
const msgs = [
  { role: 'user', text: 'a', images: [img(1), img(2), img(3)] },
  { role: 'ai', text: 'b' },
  { role: 'user', text: 'c', images: [img(4), img(5)] },
  { role: 'user', text: 'd' },
]
const fetched = []
const contents = await toGeminiContents(msgs, async (url) => { fetched.push(url); return { mimeType: 'image/png', data: url } })
check(`only newest ${MAX_IMAGES_TO_MODEL} images sent as pixels`, fetched.join() === 'u2,u3,u4,u5')
check('older image becomes text', contents[0].parts[0].text === '[earlier chart screenshot]')
check('roles alternate (consecutive user merged)', contents.map((c) => c.role).join() === 'user,model,user')
check('merged turn keeps both texts', contents[2].parts.filter((p) => p.text).map((p) => p.text).join() === 'c,d')
const startsAi = await toGeminiContents([{ role: 'ai', text: 'x' }], async () => null)
check('history starting with the model gets a user turn first', startsAi[0].role === 'user')

const oa = await toOpenAIMessages('SYS', msgs, async (url) => ({ mimeType: 'image/png', data: url }))
check('openai: system first', oa[0].role === 'system' && oa[0].content === 'SYS')
check('openai: roles kept', oa.slice(1).map((m) => m.role).join() === 'user,assistant,user,user')
check('openai: newest images as data URLs', oa[1].content.filter((p) => p.type === 'image_url').length === 2 && oa[3].content[0].image_url.url === 'data:image/png;base64,u4')
check('strip think block', stripThinking('<think>x\ny</think>\nanswer') === 'answer')
check('strip unopened think', stripThinking('reasoning</think> answer') === 'answer')
check('plain text untouched', stripThinking('hello') === 'hello')

if (failures) { console.log(`\n${failures} FAILED`); process.exit(1) }
console.log('\nALL PASSED')
