import { lotForSl, minSlFor, pipValuePerLot } from './planMath.js'
let fail = 0
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) fail++ }
const near = (a, b) => Math.abs(a - b) < 1e-9

const pv = pipValuePerLot('XAUUSD')
// Target 45 at RR 1.5 = risk 30, min SL 1000 pips: lot floored, then the SL widens to spend all 30.
const a = lotForSl(45, 1000, 1.5, 'XAUUSD')
check('lot = floor(risk / (min SL x $/pip))', near(a.lot, Math.floor(30 / (1000 * pv) / 0.01 + 1e-9) * 0.01))
check('loss at the SL = the planned risk exactly', near(a.lot * a.slPips * pv, 30))
check('SL never shorter than the minimum', a.slPips >= 1000 - 1e-9 && !a.shortSl)
check('TP = SL x RR, so a win = the target', near(a.tpPips, a.slPips * 1.5) && near(a.lot * a.tpPips * pv, 45))
// Account too small for the minimum SL even at 0.01: 0.01 lot, shorter SL, flagged.
const b = lotForSl(0.3, 1000, 1, 'XAUUSD')
check('too small: 0.01 lot, SL shrinks to fit the risk, flagged', b.lot === 0.01 && b.slPips < 1000 && b.shortSl && near(b.lot * b.slPips * pv, 0.3))
check('blank RR = 1:1', near(lotForSl(20, 500, '', 'XAUUSD').tpPips, lotForSl(20, 500, '', 'XAUUSD').slPips))
check('no SL: null', lotForSl(20, 0, 1, 'XAUUSD') === null)
// Min SL overrides per $1,000 step: the highest step reached wins, blank keeps the base.
const steps = { 2000: 1200, 3000: 1500, 4000: '' }
check('min SL below any step = base', minSlFor(1500, 1000, steps) === 1000)
check('min SL from a step', minSlFor(2500, 1000, steps) === 1200)
check('min SL highest step wins', minSlFor(4500, 1000, steps) === 1500)
check('min SL no steps', minSlFor(9000, 800, undefined) === 800)
console.log(fail ? `\n${fail} FAILED` : '\nALL PASSED'); process.exit(fail ? 1 : 0)
