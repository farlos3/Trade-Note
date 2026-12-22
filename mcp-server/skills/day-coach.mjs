// Day journal chat (History page): the trader posts chart screenshots and their
// reasoning for one trading day; the model answers as a coach. Pure helpers, so the
// prompt and the turn layout can be tested without a model or a database.

export const MAX_IMAGES_TO_MODEL = 4   // newest chart images sent as pixels; older ones as a text stand-in

/** System prompt: coach role plus that day's own trades, so every reply is grounded in them. */
export function buildDayCoachPrompt({ day, trades, mode = 'reply', plan = null }) {
  const lines = [
    'You are a trading coach reading ONE day of a trader\'s journal, written as a chat.',
    'The trader sends chart screenshots and explains why they entered, managed or skipped trades.',
    'Below is what their account actually did that day. Ground every claim in it or in the charts;',
    'never invent prices, trades or results.',
    'Charts: describe only what is visibly in the image (symbol, timeframe, drawn levels and labels, candles).',
    'If an image is not a price chart, or is too unclear to read, say so plainly.',
    'Keep two sources apart: say "the chart shows" only for what you see in the image, and "your trades show"',
    'for what comes from the trade list. Never claim the chart shows something you only know from the trades.',
    'Do not accept the trader\'s reading of the chart (support, reversal, key level) unless the image supports it; if it does not, say so.',
    '',
    'Reply in the language the trader writes in (Thai if they write Thai).',
    'Plain text only: no Markdown, no asterisks, no hash marks.',
    'P&L is in the account currency: write the number only, never name a currency.',
    'Never repeat a sentence.',
    'Write dates exactly as given (YYYY-MM-DD); do not convert the year.',
  ]
  if (mode === 'summary') {
    lines.push(
      '',
      'Write the END-OF-DAY SUMMARY of this conversation, using exactly these headings, each on its own line:',
      'What happened',
      'What was done well',
      'What to fix',
      ...(plan ? ['Against the plan'] : []),
      'One rule for tomorrow',
      'Each section 1-3 short lines. Point to specific trades by time and result where it helps.',
      'Keep the headings in English; write every line under them in the trader\'s language.',
    )
  } else {
    lines.push(
      '',
      'Act as a coach who asks back, not a cheerleader. In each reply:',
      '- say briefly what you see in the chart or reasoning, tied to the actual trades;',
      '- point out where the reasoning contradicts the result, the plan or itself (FOMO, chasing, moving SL, revenge);',
      '- your LAST line must be ONE short question that makes the trader think further.',
      'Keep it under about 120 words, at most 3 short paragraphs plus the question.',
    )
  }
  lines.push('', `Trading day: ${day}`, `Trades that day (times in the trade timezone, P&L in account currency):`,
    trades.length ? JSON.stringify(trades) : 'none recorded')
  if (plan) {
    lines.push('',
      'The trader\'s Per-Trade Plan, progress on it, and its Monte Carlo (what the plan\'s edge predicts):',
      JSON.stringify(plan),
      'Judge the day against it: each trade\'s P&L vs the plan\'s target and risk per trade (a loss bigger than the',
      'planned risk means the stop was not kept), the win rate vs the one assumed, and whether progress is on pace',
      'for the Monte Carlo (expected trades to goal, chance to reach it). Use only these numbers; never invent others.',
      'Turn percentages into amounts with the balance (e.g. 10% risk of 158.40 = 15.84) so the trader sees the gap.',
      ...(mode === 'summary' ? ['Under "Against the plan" say how closely the day kept to the plan, with numbers.'] : []))
  }
  return lines.join('\n')
}

/** Trades trimmed to what a coach needs; times as HH:MM in the trade timezone. */
export function shapeDayTrades(trades, tz) {
  const hm = (unix) => {
    if (!unix) return null
    try { return new Date(unix * 1000).toLocaleTimeString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' }) } catch { return null }
  }
  return trades.map((t) => ({
    symbol: t.symbol, side: t.direction, open: hm(t.entryTime), close: hm(t.exitTime),
    entry: t.entryPrice, exit: t.exitPrice, lots: t.size, pnl: Math.round(t.net * 100) / 100,
  }))
}

/**
 * Chat history to Gemini `contents`. Only the newest MAX_IMAGES_TO_MODEL images carry
 * pixels (`imageData(url)` -> { mimeType, data } or null); older ones become a text note,
 * so a long day does not resend every screenshot on every turn. Consecutive turns of
 * one role are merged (the API wants user/model to alternate).
 */
export async function toGeminiContents(messages, imageData) {
  const allImgs = []
  messages.forEach((m, i) => (m.images || []).forEach((img) => allImgs.push({ i, img })))
  const withPixels = new Set(allImgs.slice(-MAX_IMAGES_TO_MODEL).map((x) => x.img))

  const out = []
  for (const m of messages) {
    const role = m.role === 'ai' ? 'model' : 'user'
    const parts = []
    for (const img of m.images || []) {
      const d = withPixels.has(img) ? await imageData(img.url) : null
      parts.push(d ? { inline_data: { mime_type: d.mimeType, data: d.data } } : { text: '[earlier chart screenshot]' })
    }
    if (m.text) parts.push({ text: m.text })
    if (!parts.length) continue
    const last = out[out.length - 1]
    if (last && last.role === role) last.parts.push(...parts)
    else out.push({ role, parts })
  }
  if (out.length && out[0].role !== 'user') out.unshift({ role: 'user', parts: [{ text: '(journal start)' }] })
  return out
}

/**
 * Chat history to OpenAI-style `messages` (Groq). Same image rule as toGeminiContents:
 * only the newest MAX_IMAGES_TO_MODEL images go as pixels (Groq caps images per request).
 */
export async function toOpenAIMessages(system, messages, imageData) {
  const allImgs = []
  messages.forEach((m) => (m.images || []).forEach((img) => allImgs.push(img)))
  const withPixels = new Set(allImgs.slice(-MAX_IMAGES_TO_MODEL))
  const out = [{ role: 'system', content: system }]
  for (const m of messages) {
    if (m.role === 'ai') {
      if (m.text) out.push({ role: 'assistant', content: m.text })
      continue
    }
    const parts = []
    for (const img of m.images || []) {
      const d = withPixels.has(img) ? await imageData(img.url) : null
      parts.push(d ? { type: 'image_url', image_url: { url: `data:${d.mimeType};base64,${d.data}` } } : { type: 'text', text: '[earlier chart screenshot]' })
    }
    if (m.text) parts.push({ type: 'text', text: m.text })
    if (parts.length) out.push({ role: 'user', content: parts })
  }
  return out
}

/** Reasoning models may still leak a <think> block; the trader only sees the answer. */
export const stripThinking = (text) => (text || '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^[\s\S]*<\/think>/, '').trim()
