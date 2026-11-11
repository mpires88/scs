// Projections — pure math for the "what if the shop grows" page.
//
// The baseline is the last twelve complete months of the P&L. Each projected
// month takes the same calendar month's net revenue, grown x% in the first
// projected year and y% a year after that, so the shop's seasonality (the
// December spike) carries forward. Cost of goods is a flat share of net
// revenue. Operating expenses are the baseline's monthly average, rising a%
// a year. The owner's pay is pulled out of the baseline expenses and modeled
// on its own — gross pay plus the employer's payroll tax on it — so the page
// can ask how much of it the shop can carry.
//
// Owner draws (Equity — the car, its insurance, gas) are not an expense and
// carry no payroll tax, but they leave the bank all the same, so they come out
// of the cash line and out of what is left for pay.
//
// "Capacity" is the most gross owner pay a month could carry: what is left of
// gross profit after operating expenses, owner draws and the term loan's
// payment (times the coverage target), divided by 1 + the employer's
// payroll-tax rate. It uses the draws he'd take after the step-up, since that
// is the pay level it tests.
// Single months swing with the season, so the test for "sustainable from here"
// is the average capacity over the twelve months starting at that month.

import { isPLSection } from './sections'
import { addMonths } from './termLoan'

const round2 = n => Math.round(n * 100) / 100
const pad2 = n => String(n).padStart(2, '0')
const num = v => Number(v) || 0
const nextYm = (ym, k = 1) => addMonths(`${ym}-01`, k).slice(0, 7)
const alnum = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' })

// The owner's and the staff's lines in the projected statement. The ledger's
// payroll account holds net paychecks and its payroll-tax account holds
// withholding as well as the employer's share, so the two can't be split
// between the owner and the staff account by account; together they can.
export const OWNER_PAY_LINE = 'Owner pay (gross)'
export const OWNER_TAX_LINE = 'Employer payroll tax on owner pay'
export const STAFF_LINE = 'Part-time staff — pay and payroll taxes'

// The Projections page's starting assumptions, before anything is saved.
// Shared so the Term Loan Planner reads the same scenario the same way.
export const projectionDefaults = base => ({
  growthFirstPct:   10,
  growthAfterPct:   5,
  cogsPct:          base?.cogsPct ?? 80,
  expenseGrowthPct: 3,
  years:            3,
  // Start on a January, so every projected year is a calendar year.
  startYm:          base ? (m => (+m.slice(5, 7) === 1 ? m : `${+m.slice(0, 4) + 1}-01`))(nextYm(base.endYm)) : null,
  includeLoan:      true,
  // No shipping cost going forward (Matthew, Nov 2026).
  zeroCogs:         (base?.cogsLines ?? []).filter(l => /shipping/i.test(l.name)).map(l => l.name),
  // Owner draws (car payment, its insurance, gas) — the ledger's average.
  drawsNow:         Math.round(base?.drawsAvg ?? 0),
  drawsAfter:       Math.round(base?.drawsAvg ?? 0),
})

// The last twelve complete months of the ledger's P&L, by section.
//   netRev — Revenue plus Deductions to Income (sales tax collected comes off)
//   cogs, opex — positive dollars spent
// `cogsPct` is measured only over months whose cost of goods has been booked;
// the newest month's estimate is often still missing.
export function buildProjectionBase({ txns, accounts, now = new Date() }) {
  const sectionOf = new Map(accounts.map(a => [a.name, a.pl_section]))
  const nowYm = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}`
  const byYm = new Map()
  txns.forEach(t => {
    const cat = (t.category || '').trim()
    const ym = (t.transaction_date || '').slice(0, 7)
    if (!cat || !ym || ym >= nowYm) return
    const sec = sectionOf.get(cat) ?? 'Operating Expenses'
    if (!isPLSection(sec)) return
    if (!byYm.has(ym)) byYm.set(ym, { ym, netRev: 0, cogs: 0, opex: 0, lines: {} })
    const m = byYm.get(ym), amt = num(t.amount)
    if (sec === 'Revenue' || sec === 'Deductions to Income') m.netRev += amt
    else if (sec === 'Cost of Goods Sold') m.cogs -= amt
    else if (sec === 'Operating Expenses') m.opex -= amt
    m.lines[cat] = (m.lines[cat] ?? 0) + amt // every P&L account, signed
  })
  const draws = new Map()
  txns.forEach(t => {
    const cat = (t.category || '').trim()
    const ym = (t.transaction_date || '').slice(0, 7)
    if (!ym || ym >= nowYm || sectionOf.get(cat) !== 'Equity' || !/\bdraws?\b/i.test(cat)) return
    draws.set(ym, (draws.get(ym) ?? 0) - num(t.amount))
  })
  const months = [...byYm.keys()].sort().slice(-12).map(ym => {
    const m = byYm.get(ym)
    return { ym, netRev: round2(m.netRev), cogs: round2(m.cogs), opex: round2(m.opex) }
  })
  if (!months.length) return null

  const withCogs = months.filter(m => m.cogs > 0 && m.netRev > 0)
  const cogsPct = withCogs.length
    ? round2(withCogs.reduce((s, m) => s + m.cogs, 0) / withCogs.reduce((s, m) => s + m.netRev, 0) * 100)
    : null
  const netRevByCal = {}
  months.forEach(m => { netRevByCal[+m.ym.slice(5, 7)] = m.netRev })
  const opexAvg = round2(months.reduce((s, m) => s + m.opex, 0) / months.length)
  const drawsAvg = round2(months.reduce((s, m) => s + (draws.get(m.ym) ?? 0), 0) / months.length)

  // The same months account by account, so the projection can be laid out
  // like the P&L statement. Sorted by name, as the statement sorts.
  //   revLines   — Revenue and Deductions accounts, signed, by calendar month
  //   cogsLines  — cost-of-goods accounts, total spent (for each one's share)
  //   opexLines  — operating-expense accounts, average spent a month
  //   otherLines — non-operating accounts, signed monthly average
  const acct = new Map(accounts.map(a => [a.name, a]))
  const secOf = name => sectionOf.get(name) ?? 'Operating Expenses'
  const lineSum = new Map(), lineCal = {}
  months.forEach(m => Object.entries(byYm.get(m.ym).lines).forEach(([name, v]) => {
    lineSum.set(name, (lineSum.get(name) ?? 0) + v)
    ;(lineCal[name] ??= {})[+m.ym.slice(5, 7)] = round2(v)
  }))
  const linesOf = (...secs) => [...lineSum].filter(([name]) => secs.includes(secOf(name)))
    .map(([name, total]) => ({
      name, section: secOf(name), parent: acct.get(name)?.parent || null,
      total: round2(total), avg: round2(total / months.length), byCal: lineCal[name],
    }))
    .filter(l => Math.abs(l.total) >= 0.005)
    .sort((a, b) => alnum(a.name, b.name))
  const revLines = linesOf('Revenue', 'Deductions to Income')
  const cogsLines = linesOf('Cost of Goods Sold').map(l => ({ name: l.name, total: -l.total }))
  const opexLines = linesOf('Operating Expenses').map(l => ({ name: l.name, parent: l.parent, avg: -l.avg }))
  const otherLines = linesOf('Non-Operating Income', 'Non-Operating Expenses')
    .map(l => ({ name: l.name, section: l.section, avg: l.avg }))
  // Net non-operating cost a month (expenses less income), positive = a cost.
  const nonOpAvg = round2(-otherLines.reduce((s, l) => s + l.avg, 0))

  return {
    months, cogsPct, netRevByCal, opexAvg, drawsAvg, opexLines, revLines, cogsLines, otherLines, nonOpAvg,
    netRevTotal: round2(months.reduce((s, m) => s + m.netRev, 0)),
    startYm: months[0].ym,
    endYm: months[months.length - 1].ym,
  }
}

// The projection itself. `loan` is buildTermLoan's result (or null for none);
// its schedule supplies each month's payment, interest and any balloon.
//
// Owner pay is `ownerPayNow` until the step-up month, `ownerPayTarget` from
// then on. The step-up month is `stepYm` when given; otherwise the earliest
// month the target is sustainable (null when it never is inside the horizon).
export function buildProjection(base, {
  growthFirstPct = 0,
  growthAfterPct = 0,
  cogsPct = 0,
  expenseGrowthPct = 0,
  years = 3,
  ownerPayCurrent = 0,   // what the baseline's payroll already carries
  ownerPayNow = ownerPayCurrent,
  ownerPayTarget = 0,
  drawsNow = 0,
  drawsAfter = drawsNow,
  ssdiBenefit = 0,       // his monthly check, paid until the step-up; 0 = not counted
  payrollTaxPct = 0,
  dscrTarget = 1,
  stepYm = null,
  startYm = null,        // first month shown; null = the month after the books end
  loan = null,
  revFloors = null,      // { 'YYYY-MM': least net revenue that month }
  zeroCogs = [],       // cost-of-goods accounts assumed to be zero from here on
  openingCash = 0,     // the bank balance as the first projected month begins
} = {}) {
  if (!base) return null
  const horizon = Math.max(1, Math.min(10, Math.round(num(years)))) * 12
  const gross = 1 + Math.max(0, num(payrollTaxPct)) / 100
  const cogsShare = Math.max(0, num(cogsPct)) / 100
  const cover = Math.max(0, num(dscrTarget))
  // The baseline's expenses already include the owner's current payroll and
  // the employer's tax on it; take that out so it is modeled on its own.
  const opexExOwner = Math.max(0, base.opexAvg - num(ownerPayCurrent) * gross)

  const loanByYm = new Map((loan?.schedule ?? []).map(r => [r.date.slice(0, 7), r]))
  const maturityYm = loan?.maturityDate?.slice(0, 7)

  // Twelve extra months past the horizon so the last months still get a full
  // forward-looking average.
  //
  // The projection can start later than the month after the books end
  // (`startYm`, e.g. January, so each year is a calendar year). The months in
  // between — the lead-in — are worked out at year-one rates and kept out of
  // the shown rows and yearly totals, but their cash still reaches the bank.
  const rows = []
  // Cost-of-goods accounts assumed to stop (`zeroCogs`) get no line; cost of
  // goods stays the same share of revenue, spread over the accounts left.
  const stopped = new Set(zeroCogs ?? [])
  const cogsLines = (base.cogsLines ?? []).filter(l => !stopped.has(l.name))
  const cogsTotal = cogsLines.reduce((s, l) => s + l.total, 0)
  const first = nextYm(base.endYm)
  const anchors = {} // calendar month → the floored month later years grow from
  let offset = 0
  while (startYm && offset < 36 && nextYm(first, offset) < startYm) offset++
  for (let i = 0; i < offset + horizon + 12; i++) {
    const ym = nextYm(first, i)
    const yr = Math.max(0, Math.floor((i - offset) / 12)) // projection year, 0-based
    const revFactor = (1 + num(growthFirstPct) / 100) * Math.pow(1 + num(growthAfterPct) / 100, yr)
    const cal = +ym.slice(5, 7)
    const plainRev = round2((base.netRevByCal[cal] ?? 0) * revFactor)
    // A floor on a month's net revenue (`revFloors`, { 'YYYY-MM': amount }),
    // for a month known to be running ahead of last year. Once a floor lifts
    // a month, that month becomes the base for the same calendar month in the
    // years after it, which grow from it at the usual rates.
    const t = i < offset ? -1 : yr
    const growthTo = k => (k < 0 ? 1 : (1 + num(growthFirstPct) / 100) * Math.pow(1 + num(growthAfterPct) / 100, k))
    const anchor = anchors[cal]
    let netRev = anchor ? round2(anchor.netRev * growthTo(t) / growthTo(anchor.t)) : plainRev
    const floor = num(revFloors?.[ym])
    if (floor > netRev) { netRev = round2(floor); anchors[cal] = { netRev, t } }
    const lift = plainRev > 0 ? netRev / plainRev : 1
    const cogs = round2(netRev * cogsShare)
    const grossProfit = round2(netRev - cogs)
    const expFactor = Math.pow(1 + num(expenseGrowthPct) / 100, yr + 1)
    const opex = round2(opexExOwner * expFactor)
    // Non-operating items (card interest, donations) carry on at their
    // average, rising with expenses; they come out before the owner is paid.
    const nonOp = round2(num(base.nonOpAvg) * expFactor)
    const beforeOwner = round2(grossProfit - opex - nonOp)
    // The statement's account lines, each shown as a positive figure in its
    // section: revenue and sales tax by last year's same month, cost of goods
    // by each account's share, non-operating by its average.
    const lines = {}
    ;(base.revLines ?? []).forEach(l => {
      lines[l.name] = round2((l.byCal[cal] ?? 0) * revFactor * lift * (l.section === 'Revenue' ? 1 : -1))
    })
    cogsLines.forEach(l => { lines[l.name] = round2(cogs * (cogsTotal > 0 ? l.total / cogsTotal : 0)) })
    ;(base.otherLines ?? []).forEach(l => {
      lines[l.name] = round2(l.avg * expFactor * (l.section === 'Non-Operating Income' ? 1 : -1))
    })
    const lr = loanByYm.get(ym)
    const payment = lr?.payment ?? 0
    const interest = lr?.interest ?? 0
    const balloon = lr && ym === maturityYm ? num(loan.balloon) : 0
    const capacity = round2((beforeOwner - num(drawsAfter) - cover * payment) / gross)
    rows.push({ ym, yr, netRev, cogs, grossProfit, opex, nonOp, beforeOwner, payment, interest, balloon, capacity, lines })
  }
  rows.forEach((r, i) => {
    const win = rows.slice(i, i + 12)
    r.capacity12 = round2(win.reduce((s, x) => s + x.capacity, 0) / win.length)
  })

  const target = num(ownerPayTarget)
  const lead = rows.slice(0, offset)
  const shown = rows.slice(offset, offset + horizon)
  const earliest = target > 0 ? shown.find(r => r.capacity12 >= target)?.ym ?? null : null
  const step = stepYm || earliest

  // Operating expenses, line by line. The ledger's payroll and payroll-tax
  // accounts are replaced by three lines: the owner's gross pay, the
  // employer's tax on it, and the rest of the two accounts — the part-time
  // staff, who carry on and rise with expenses. Every other account keeps its
  // average. The pieces are scaled to foot to `opexExOwner`.
  const taxRate = gross - 1
  const baseLines = base.opexLines ?? []
  const wage = baseLines.find(l => /payroll|wages|salar/i.test(l.name) && !/tax/i.test(l.name)) ?? null
  const tax = baseLines.find(l => /payroll\s*tax/i.test(l.name)) ?? null
  const laborParent = wage?.parent ?? tax?.parent ?? null
  const staffAvg = Math.max(0, num(wage?.avg) + num(tax?.avg) - num(ownerPayCurrent) * gross)
  const others = [
    ...(staffAvg >= 0.005 ? [{ name: STAFF_LINE, parent: laborParent, role: 'staff', other: staffAvg }] : []),
    ...baseLines.filter(l => l !== wage && l !== tax).map(l => ({ name: l.name, parent: l.parent, role: null, other: Math.max(0, l.avg) })),
  ]
  const otherSum = others.reduce((s, l) => s + l.other, 0)
  const scale = otherSum > 0 ? opexExOwner / otherSum : 0
  const lineDefs = [
    { name: OWNER_PAY_LINE, parent: laborParent, role: 'wages', other: 0 },
    { name: OWNER_TAX_LINE, parent: laborParent, role: 'tax', other: 0 },
    ...others.map(l => ({ ...l, other: l.other * scale })),
  ]
  // The statement's layout: sections in P&L order, operating expenses grouped
  // under their parent with the group sitting at the parent's place by name.
  const namesIn = (list, section) => (list ?? []).filter(l => l.section === section).map(l => l.name)
  const opexEntries = []
  lineDefs.forEach(l => {
    if (!l.parent) { opexEntries.push({ kind: 'row', name: l.name, role: l.role }); return }
    let g = opexEntries.find(e => e.kind === 'group' && e.name === l.parent)
    if (!g) opexEntries.push(g = { kind: 'group', name: l.parent, children: [] })
    g.children.push({ name: l.name, role: l.role })
  })
  opexEntries.sort((a, b) => alnum(a.name, b.name))
  const statement = {
    revenue: namesIn(base.revLines, 'Revenue'),
    deductions: namesIn(base.revLines, 'Deductions to Income'),
    cogs: cogsLines.map(l => l.name),
    opex: opexEntries,
    otherIncome: namesIn(base.otherLines, 'Non-Operating Income'),
    otherExpense: namesIn(base.otherLines, 'Non-Operating Expenses'),
  }

  // The bank: `openingCash` as the first month begins, plus what each month
  // leaves. The loan's proceeds land in its closing month — unless it closed
  // before the projection starts, when the opening balance already has them.
  const closeYm = loan?.series?.[0]?.date?.slice(0, 7) ?? null
  const proceedsYm = closeYm && closeYm >= rows[0].ym ? closeYm : null

  let cash = 0
  let bank = round2(num(openingCash))
  ;[...lead, ...shown].forEach((r, i) => {
    const stepped = !!(step && r.ym >= step && target > 0)
    r.stepped = stepped
    r.ownerPay = stepped ? target : num(ownerPayNow)
    r.draws = round2(stepped ? num(drawsAfter) : num(drawsNow))
    // Everything that reaches him: payroll (what SSDI looks at), draws, and
    // the SSDI check itself while it lasts.
    r.ssdi = stepped ? 0 : Math.max(0, num(ssdiBenefit))
    r.toOwner = round2(r.ownerPay + r.draws + r.ssdi)
    r.payrollTax = round2(r.ownerPay * (gross - 1))
    r.ownerCost = round2(r.ownerPay + r.payrollTax)
    r.netIncome = round2(r.beforeOwner - r.ownerCost - r.interest)
    r.cashLeft = round2(r.beforeOwner - r.ownerCost - r.draws - r.payment - r.balloon)
    if (i >= offset) cash = round2(cash + r.cashLeft)
    r.cumCash = cash

    const grow = Math.pow(1 + num(expenseGrowthPct) / 100, r.yr + 1)
    lineDefs.forEach(l => {
      r.lines[l.name] = round2(l.other * grow + (l.role === 'wages' ? r.ownerPay : l.role === 'tax' ? r.payrollTax : 0))
    })
    r.opexTotal = round2(r.opex + r.ownerCost)
    r.opIncome = round2(r.grossProfit - r.opexTotal)
    r.principal = round2(r.payment - r.interest)
    r.cashBeforeDraws = round2(r.netIncome - r.principal - r.balloon)
    r.proceeds = r.ym === proceedsYm ? round2(num(loan.toBank)) : 0
    bank = round2(bank + r.cashLeft + r.proceeds)
    r.bank = bank
    // Coverage: the cash the month leaves for the loan — net income with the
    // loan's interest added back, after the owner's draws — over the payment.
    r.debtCash = round2(r.netIncome + r.interest - r.draws)
    r.dscr = r.payment > 0 ? r.debtCash / r.payment : null
  })

  const lowest = list => list.reduce((lo, r) => (!lo || r.bank < lo.amount ? { amount: r.bank, ym: r.ym } : lo), null)

  // What the step-up changes in a month, and coverage over the twelve months
  // from the step (those with a loan payment) at the old pay and at the new.
  let stepEffect = null
  if (step && target > 0 && shown.some(r => r.stepped)) {
    const dPay = round2(target - num(ownerPayNow))
    const dDraws = round2(num(drawsAfter) - num(drawsNow))
    const win = shown.filter(r => r.stepped).slice(0, 12).filter(r => r.payment > 0)
    const pay = win.reduce((s, r) => s + r.payment, 0)
    const after = win.reduce((s, r) => s + r.debtCash, 0)
    stepEffect = {
      pay: dPay, tax: round2(dPay * taxRate), cost: round2(dPay * gross), draws: dDraws,
      dscrBefore: pay > 0 ? (after + win.length * (dPay * gross + dDraws)) / pay : null,
      dscrAfter: pay > 0 ? after / pay : null,
    }
  }

  const sum = (list, k) => round2(list.reduce((s, r) => s + r[k], 0))
  const yearsOut = []
  for (let y = 0; y < horizon / 12; y++) {
    const list = shown.filter(r => r.yr === y)
    yearsOut.push({
      yr: y, from: list[0].ym, to: list[list.length - 1].ym,
      netRev: sum(list, 'netRev'), cogs: sum(list, 'cogs'), grossProfit: sum(list, 'grossProfit'),
      opex: sum(list, 'opex'), beforeOwner: sum(list, 'beforeOwner'),
      ownerPay: sum(list, 'ownerPay'), draws: sum(list, 'draws'), ssdi: sum(list, 'ssdi'), toOwner: sum(list, 'toOwner'), payrollTax: sum(list, 'payrollTax'), ownerCost: sum(list, 'ownerCost'),
      payment: sum(list, 'payment'), balloon: sum(list, 'balloon'), interest: sum(list, 'interest'),
      netIncome: sum(list, 'netIncome'), cashLeft: sum(list, 'cashLeft'),
      capacity: round2(sum(list, 'capacity') / list.length),
      lines: Object.fromEntries(Object.keys(list[0].lines).map(name => [name, round2(list.reduce((s, r) => s + r.lines[name], 0))])),
      nonOp: sum(list, 'nonOp'),
      opexTotal: sum(list, 'opexTotal'), opIncome: sum(list, 'opIncome'), principal: sum(list, 'principal'),
      cashBeforeDraws: sum(list, 'cashBeforeDraws'), proceeds: sum(list, 'proceeds'),
      bank: list[list.length - 1].bank, bankMin: lowest(list),
      dscr: sum(list, 'payment') > 0 ? sum(list.filter(r => r.payment > 0), 'debtCash') / sum(list, 'payment') : null,
      stepped: list.some(r => r.stepped),
    })
  }

  // Revenue the first projected year would need for the target to be
  // sustainable at these margins, with the draws and year-one loan payments.
  let revenueNeeded = null
  if (target > 0 && yearsOut.length) {
    const y1 = yearsOut[0]
    const margin = 1 - cogsShare
    if (margin > 0) {
      revenueNeeded = round2((target * 12 * gross + num(drawsAfter) * 12 + y1.opex + y1.nonOp + cover * y1.payment) / margin)
    }
  }

  return {
    rows: shown, years: yearsOut, opexExOwner: round2(opexExOwner),
    earliest, stepYm: step, target, revenueNeeded,
    baselineRev: base.netRevTotal,
    statement,
    // What the ledger's payroll accounts average, and how that splits.
    labor: {
      wagesAvg: round2(num(wage?.avg)), taxesAvg: round2(num(tax?.avg)),
      ownerCost: round2(num(ownerPayCurrent) * gross), staffAvg: round2(staffAvg),
    },
    openingCash: round2(num(openingCash)), bankMin: lowest(shown), stepEffect,
    // The lead-in months, and the bank balance as the first shown month begins.
    lead, startBank: lead.length ? lead[lead.length - 1].bank : round2(num(openingCash)),
  }
}

// The Term Loan Planner's free cash, month by month, from a projection: what
// the bank gains before the loan payment, at the owner's CURRENT pay (the loan
// page adds any raise or step-up itself). That is the month's profit before
// owner pay, less the current pay and its payroll tax, less draws — the
// after-step-up draws from `stepYm` on.
//
// It runs ten years out so any loan term is covered, and `avg` is the
// average of the twelve months from `fromYm` — the figure the loan page's
// coverage and pay-ceiling tests use.
export function projectedFreeCash(base, scenario, {
  ownerPayCurrent = 0, payrollTaxPct = 0, stepYm = null, fromYm = null,
} = {}) {
  const p = buildProjection(base, { ...scenario, years: 10, ownerPayTarget: 0, loan: null, ownerPayCurrent, payrollTaxPct })
  if (!p) return null
  const gross = 1 + Math.max(0, num(payrollTaxPct)) / 100
  const byYm = {}
  ;[...p.lead, ...p.rows].forEach(r => {
    const draws = stepYm && r.ym >= stepYm ? num(scenario.drawsAfter ?? scenario.drawsNow) : num(scenario.drawsNow)
    byYm[r.ym] = round2(r.beforeOwner - num(ownerPayCurrent) * gross - draws)
  })
  const start = fromYm && byYm[fromYm] != null ? fromYm : (p.lead[0] ?? p.rows[0]).ym
  const win = Array.from({ length: 12 }, (_, k) => byYm[nextYm(start, k)]).filter(v => v != null)
  return { byYm, avg: round2(win.reduce((s, v) => s + v, 0) / win.length), fromYm: start }
}

// The projected balance sheet, month end by month end.
//
// It opens with the ledger's balances as the books end (`ledger`: rows of
// { section, name, balance, kind } where kind is 'cash', 'card', 'salesTax' or
// null) and rolls forward with the projection:
//   • cash is the projection's bank balance (so it opens at `openingCash`)
//   • other assets and liabilities the projection doesn't model stay flat —
//     the P&L assumes inventory is replaced as it sells and sales tax is
//     remitted as it is collected
//   • what the term loan pays off at closing — the back taxes, the credit
//     card, the accountant — is carried at the payoff figure until closing
//     and at zero after it
//   • the term loan is split by when it falls due: the principal payable in
//     the next twelve months is current, the rest long-term
//   • equity is what is left: it moves with net income less owner draws (and
//     the loan fee at closing)
// `columns` are the month ends to show; the first column is always the opening
// position, as the books end.
export function buildProjectedBalanceSheet(proj, base, { ledger = [], loan = null, columns = null } = {}) {
  if (!proj || !base) return null
  const all = [...proj.lead, ...proj.rows]
  const bankAt = new Map(all.map(r => [r.ym, r.bank]))
  const yms = [base.endYm, ...(columns ?? proj.rows.map(r => r.ym))]

  const closeYm = loan?.series?.[0]?.date?.slice(0, 7) ?? null
  const principal = num(loan?.series?.[0]?.loanBalance)
  const maturityYm = loan?.maturityDate?.slice(0, 7) ?? null
  // What is still owed on the loan at the end of a month.
  // Asked from month end `asOf`: before closing nothing is owed at any date.
  const loanAt = (ym, asOf = ym) => {
    if (!loan || asOf < closeYm || ym >= maturityYm) return 0
    const paid = loan.schedule.filter(r => r.date.slice(0, 7) <= ym)
    return paid.length ? paid[paid.length - 1].balance : principal
  }
  const paidOff = ym => !!loan && closeYm <= ym
  const payoff = (amount, ledgerBalance, ym) => (loan && num(amount) > 0 ? (paidOff(ym) ? 0 : round2(num(amount))) : ledgerBalance)

  const of = (section, kind) => ledger.filter(l => l.section === section && (kind === undefined || (l.kind ?? null) === kind))
  const total = list => round2(list.reduce((s, l) => s + num(l.balance), 0))
  const flat = l => ({ name: l.name, at: () => round2(num(l.balance)) })
  const cards = of('Current Liabilities', 'card'), salesTax = of('Current Liabilities', 'salesTax')

  const layout = [
    { key: 'currentAssets', title: 'Current Assets', rows: [
      { name: 'Cash', at: ym => (ym === base.endYm ? proj.openingCash : bankAt.get(ym) ?? 0), note: 'cash' },
      ...of('Current Assets', null).map(flat),
    ] },
    { key: 'nonCurrentAssets', title: 'Non-Current Assets', rows: of('Non-Current Assets').map(flat) },
    { key: 'currentLiabilities', title: 'Current Liabilities', rows: [
      ...(cards.length || num(loan?.cards) > 0 ? [{ name: cards.length === 1 ? cards[0].name : 'Credit cards', at: ym => payoff(loan?.cards, total(cards), ym), note: 'card' }] : []),
      ...(salesTax.length || num(loan?.taxes) > 0 ? [{ name: salesTax[0]?.name ?? 'Sales Tax Payable', at: ym => payoff(loan?.taxes, total(salesTax), ym), note: 'salesTax' }] : []),
      ...(num(loan?.accountant) > 0 ? [{ name: 'Accounts payable — accountant', at: ym => payoff(loan.accountant, 0, ym), note: 'accountant' }] : []),
      ...of('Current Liabilities', null).map(flat),
      ...(loan ? [{ name: 'Term loan — due within 12 months', at: ym => round2(loanAt(ym) - loanAt(nextYm(ym, 12), ym)), note: 'loanCurrent' }] : []),
    ] },
    { key: 'longTermLiabilities', title: 'Long-Term Liabilities', rows: [
      ...of('Non-Current Liabilities').map(flat),
      ...(loan ? [{ name: 'Term loan — due beyond 12 months', at: ym => round2(loanAt(nextYm(ym, 12), ym)), note: 'loanLong' }] : []),
    ] },
  ]
  const sections = layout.map(s => {
    const rows = s.rows.map(r => ({ name: r.name, note: r.note ?? null, values: yms.map(ym => r.at(ym)) }))
      .filter(r => r.values.some(v => Math.abs(v) >= 0.005))
    return { key: s.key, title: s.title, rows, totals: yms.map((_, i) => round2(rows.reduce((t, r) => t + r.values[i], 0))) }
  })
  const tot = key => sections.find(s => s.key === key).totals
  const totalAssets = yms.map((_, i) => round2(tot('currentAssets')[i] + tot('nonCurrentAssets')[i]))
  const totalLiabilities = yms.map((_, i) => round2(tot('currentLiabilities')[i] + tot('longTermLiabilities')[i]))
  const equity = yms.map((_, i) => round2(totalAssets[i] - totalLiabilities[i]))
  return {
    columns: yms, sections, totalAssets, totalLiabilities, equity,
    // Working capital and the current ratio, for the lender's read.
    workingCapital: yms.map((_, i) => round2(tot('currentAssets')[i] - tot('currentLiabilities')[i])),
    currentRatio: yms.map((_, i) => (tot('currentLiabilities')[i] > 0 ? tot('currentAssets')[i] / tot('currentLiabilities')[i] : null)),
  }
}
