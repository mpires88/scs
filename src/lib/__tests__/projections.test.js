import { describe, it, expect } from 'vitest'
import { buildProjectionBase, buildProjection, buildProjectedBalanceSheet, projectedFreeCash,projectionDefaults,OWNER_PAY_LINE, OWNER_TAX_LINE, STAFF_LINE } from '../projections'
import { buildTermLoan, addMonths } from '../termLoan'

const accounts = [
  { name: 'Sales', pl_section: 'Revenue' },
  { name: 'Sales Tax', pl_section: 'Deductions to Income' },
  { name: 'Product', pl_section: 'Cost of Goods Sold' },
  { name: 'Rent', pl_section: 'Operating Expenses' },
  { name: 'Payroll & Wages', pl_section: 'Operating Expenses' },
  { name: 'Owner Draw', pl_section: 'Equity' },
]

// Twelve months, Nov 2025 – Oct 2026: $10k net revenue ($20k in December),
// 80% cost of goods except October (not booked yet), $2,000 of expenses that
// include $700 of owner payroll, and $900 of draws.
const txns = []
for (let i = 0; i < 12; i++) {
  const y = i < 2 ? 2025 : 2026, m = ((10 + i) % 12) + 1
  const ym = `${y}-${String(m).padStart(2, '0')}`
  const rev = m === 12 ? 20000 : 10000
  txns.push({ transaction_date: `${ym}-05`, category: 'Sales', amount: rev + 600 })
  txns.push({ transaction_date: `${ym}-05`, category: 'Sales Tax', amount: -600 })
  if (m !== 10) txns.push({ transaction_date: `${ym}-28`, category: 'Product', amount: -rev * 0.8 })
  txns.push({ transaction_date: `${ym}-01`, category: 'Rent', amount: -1300 })
  txns.push({ transaction_date: `${ym}-15`, category: 'Payroll & Wages', amount: -700 })
  txns.push({ transaction_date: `${ym}-20`, category: 'Owner Draw', amount: -900 })
}
txns.push({ transaction_date: '2026-11-02', category: 'Sales', amount: 99999 }) // in-progress month
const NOW = new Date(2026, 10, 5)

describe('buildProjectionBase', () => {
  it('reads the last twelve complete months', () => {
    const b = buildProjectionBase({ txns, accounts, now: NOW })
    expect(b.months).toHaveLength(12)
    expect(b.startYm).toBe('2025-11')
    expect(b.endYm).toBe('2026-10')
    expect(b.netRevByCal[12]).toBe(20000)
    expect(b.netRevByCal[11]).toBe(10000)
    expect(b.cogsPct).toBe(80) // October's missing COGS doesn't drag it down
    expect(b.opexAvg).toBe(2000)
    expect(b.drawsAvg).toBe(900)
  })
})

describe('buildProjection', () => {
  const base = buildProjectionBase({ txns, accounts, now: NOW })
  const opts = {
    growthFirstPct: 10, growthAfterPct: 5, cogsPct: 80, expenseGrowthPct: 3, years: 2,
    ownerPayCurrent: 700, ownerPayNow: 1210, ownerPayTarget: 4000, payrollTaxPct: 10,
    drawsNow: 900, drawsAfter: 900, dscrTarget: 1.25,
  }

  it('grows revenue by year and keeps the seasonality', () => {
    const p = buildProjection(base, opts)
    expect(p.rows).toHaveLength(24)
    expect(p.rows[0].ym).toBe('2026-11')
    expect(p.rows[0].netRev).toBe(11000)
    expect(p.rows[1].netRev).toBe(22000)          // December
    expect(p.rows[12].netRev).toBeCloseTo(11550, 2) // year two: +10% then +5%
    expect(p.rows[0].cogs).toBe(8800)
  })

  it('pulls the owner out of expenses and charges pay plus payroll tax', () => {
    const p = buildProjection(base, opts)
    expect(p.opexExOwner).toBe(2000 - 770)
    const r = p.rows[0]
    expect(r.opex).toBeCloseTo(1230 * 1.03, 2)
    expect(r.ownerPay).toBe(1210)
    expect(r.payrollTax).toBe(121)
    expect(r.ownerCost).toBe(1331)
    expect(r.netIncome).toBeCloseTo(r.grossProfit - r.opex - 1331, 2)
    // Draws come out of cash, not net income.
    expect(r.cashLeft).toBeCloseTo(r.netIncome - 900, 2)
  })

  it('finds no sustainable month when the margin is too thin, and the revenue it would take', () => {
    const p = buildProjection(base, opts)
    expect(p.earliest).toBeNull()
    expect(p.rows.every(r => r.ownerPay === 1210)).toBe(true)
    const y1 = p.years[0]
    expect(p.revenueNeeded).toBeCloseTo((4000 * 12 * 1.1 + 900 * 12 + y1.opex) / 0.2, 2)
  })

  it('steps up at the earliest month the next twelve average enough', () => {
    const p = buildProjection(base, { ...opts, growthFirstPct: 100, growthAfterPct: 50, years: 3 })
    expect(p.earliest).not.toBeNull()
    const i = p.rows.findIndex(r => r.ym === p.earliest)
    expect(p.rows[i].capacity12).toBeGreaterThanOrEqual(4000)
    if (i > 0) expect(p.rows[i - 1].capacity12).toBeLessThan(4000)
    expect(p.rows[i].ownerPay).toBe(4000)
    if (i > 0) expect(p.rows[i - 1].ownerPay).toBe(1210)
  })

  it('honors a scheduled step-up and lower draws after it', () => {
    const p = buildProjection(base, { ...opts, stepYm: '2027-03', drawsAfter: 200 })
    const mar = p.rows.find(r => r.ym === '2027-03'), feb = p.rows.find(r => r.ym === '2027-02')
    expect(feb.ownerPay).toBe(1210)
    expect(feb.draws).toBe(900)
    expect(mar.ownerPay).toBe(4000)
    expect(mar.draws).toBe(200)
  })

  it('takes the loan payment out of cash and sets capacity against coverage', () => {
    const loan = buildTermLoan({ amount: 30000, aprPct: 9, termMonths: 36, amortMonths: 36, closingDate: '2026-11-03' })
    const p = buildProjection(base, { ...opts, loan })
    const dec = p.rows.find(r => r.ym === '2026-12')
    expect(dec.payment).toBe(loan.schedule[0].payment)
    expect(dec.capacity).toBeCloseTo((dec.beforeOwner - 900 - 1.25 * dec.payment) / 1.1, 2)
    expect(dec.cashLeft).toBeCloseTo(dec.beforeOwner - dec.ownerCost - 900 - dec.payment, 2)
  })
})

describe('the full P&L, coverage and the bank', () => {
  const base = buildProjectionBase({ txns, accounts, now: NOW })
  const opts = {
    growthFirstPct: 10, growthAfterPct: 5, cogsPct: 80, expenseGrowthPct: 3, years: 2,
    ownerPayCurrent: 700, ownerPayNow: 1210, ownerPayTarget: 4000, payrollTaxPct: 10,
    drawsNow: 900, drawsAfter: 900, dscrTarget: 1.25, stepYm: '2027-03',
  }

  it('reads each expense account’s monthly average', () => {
    expect(base.opexLines.map(l => [l.name, l.avg])).toEqual([['Payroll & Wages', 700], ['Rent', 1300]])
  })

  it('puts the owner’s pay in payroll and foots the lines to total expenses', () => {
    const p = buildProjection(base, opts)
    const feb = p.rows.find(r => r.ym === '2027-02'), mar = p.rows.find(r => r.ym === '2027-03')
    // The payroll account is all the owner's here, so there is no staff line.
    const opexNames = p.statement.opex.map(e => e.name)
    expect(opexNames).toEqual([OWNER_TAX_LINE, OWNER_PAY_LINE, 'Rent'])
    expect(feb.lines[OWNER_TAX_LINE]).toBe(121)
    expect(mar.lines[OWNER_TAX_LINE]).toBe(400)
    expect(feb.lines[OWNER_PAY_LINE]).toBe(1210)
    expect(mar.lines[OWNER_PAY_LINE]).toBe(4000)
    expect(mar.lines['Rent']).toBe(feb.lines['Rent'])
    for (const r of [feb, mar]) {
      expect(opexNames.reduce((s, n) => s + r.lines[n], 0)).toBeCloseTo(r.opexTotal, 1)
      expect(r.opIncome).toBeCloseTo(r.grossProfit - r.opexTotal, 2)
      expect(r.cashLeft).toBeCloseTo(r.cashBeforeDraws - r.draws, 2)
    }
    expect(mar.opexTotal - feb.opexTotal).toBeCloseTo(p.stepEffect.cost, 2)
    expect(p.stepEffect).toMatchObject({ pay: 2790, tax: 279, cost: 3069, draws: 0 })
    expect(feb.stepped).toBe(false)
    expect(mar.stepped).toBe(true)
  })

  it('lays the statement out by account, keeps the staff and carries non-operating items', () => {
    const accts = [
      ...accounts.map(a => /Payroll|Rent/.test(a.name) ? { ...a, parent: a.name === 'Rent' ? '4100 Occupancy' : '4200 Labor' } : a),
      { name: 'Payroll Taxes', pl_section: 'Operating Expenses', parent: '4200 Labor' },
      { name: 'Donation', pl_section: 'Non-Operating Expenses' },
    ]
    const more = [...txns]
    base.months.forEach(m => {
      more.push({ transaction_date: `${m.ym}-15`, category: 'Payroll & Wages', amount: -300 }) // part-timers
      more.push({ transaction_date: `${m.ym}-15`, category: 'Payroll Taxes', amount: -170 })
      more.push({ transaction_date: `${m.ym}-09`, category: 'Donation', amount: -50 })
    })
    const b = buildProjectionBase({ txns: more, accounts: accts, now: NOW })
    expect(b.nonOpAvg).toBe(50)
    const p = buildProjection(b, { ...opts, expenseGrowthPct: 0 })
    const r = p.rows[0]
    expect(p.statement.revenue).toEqual(['Sales'])
    expect(p.statement.deductions).toEqual(['Sales Tax'])
    expect(p.statement.cogs).toEqual(['Product'])
    expect(p.statement.otherExpense).toEqual(['Donation'])
    expect(p.statement.opex.map(e => e.name)).toEqual(['4100 Occupancy', '4200 Labor'])
    expect(p.statement.opex[1].children.map(c => c.name)).toEqual([OWNER_PAY_LINE, OWNER_TAX_LINE, STAFF_LINE])
    // Revenue and sales tax by account foot to net revenue.
    expect(r.lines['Sales'] - r.lines['Sales Tax']).toBeCloseTo(r.netRev, 2)
    expect(r.lines['Sales Tax']).toBeCloseTo(660, 2)
    expect(r.lines['Product']).toBe(r.cogs)
    // Payroll 1,000 + taxes 170, less the owner's 700 × 1.1, is the staff.
    expect(p.labor.staffAvg).toBe(400)
    expect(r.lines[STAFF_LINE]).toBe(400)
    expect(r.lines[OWNER_PAY_LINE] + r.lines[OWNER_TAX_LINE] + r.lines[STAFF_LINE] + r.lines['Rent']).toBeCloseTo(r.opexTotal, 2)
    // The donation comes out of net income and of what is left for pay.
    expect(r.lines['Donation']).toBe(50)
    expect(r.netIncome).toBeCloseTo(r.opIncome - 50, 2)
    expect(r.capacity).toBeCloseTo((r.grossProfit - r.opex - 50 - 900) / 1.1, 2)
  })

  it('drops a cost-of-goods account assumed to stop, keeping the total', () => {
    const accts = [...accounts, { name: 'Shipping', pl_section: 'Cost of Goods Sold' }]
    const b = buildProjectionBase({ txns: [...txns, { transaction_date: '2026-03-03', category: 'Shipping', amount: -40 }], accounts: accts, now: NOW })
    expect(projectionDefaults(b).zeroCogs).toEqual(['Shipping'])
    const kept = buildProjection(b, opts), p = buildProjection(b, { ...opts, zeroCogs: ['Shipping'] })
    expect(kept.statement.cogs).toEqual(['Product', 'Shipping'])
    expect(p.statement.cogs).toEqual(['Product'])
    expect(p.rows[0].lines['Shipping']).toBeUndefined()
    expect(p.rows[0].lines['Product']).toBe(p.rows[0].cogs)
    expect(p.rows[0].cogs).toBe(kept.rows[0].cogs)
  })

  it('floors a month’s revenue and grows later years from it', () => {
    const o = { ...opts, years: 2, startYm: '2027-01', revFloors: { '2026-11': 15000, '2026-12': 1000 } }
    const p = buildProjection(base, o)
    const at = ym => [...p.lead, ...p.rows].find(r => r.ym === ym)
    expect(at('2026-11').netRev).toBe(15000)                 // lifted from 11,000
    expect(at('2026-11').cogs).toBe(12000)
    expect(at('2026-11').lines['Sales'] - at('2026-11').lines['Sales Tax']).toBeCloseTo(15000, 1)
    expect(at('2027-11').netRev).toBe(16500)                 // +10% on the floored month
    expect(at('2028-11').netRev).toBeCloseTo(16500 * 1.05, 2)
    expect(at('2026-12').netRev).toBe(22000)                 // a floor below the projection does nothing
    expect(at('2027-12').netRev).toBe(22000)
    expect(at('2027-10').netRev).toBe(11000)
  })

  it('runs the bank from the opening balance, with the loan’s proceeds at closing', () => {
    const loan = buildTermLoan({ amount: 30000, aprPct: 9, termMonths: 36, amortMonths: 36, closingDate: '2026-11-30', backTaxes: 10000 })
    const p = buildProjection(base, { ...opts, loan, openingCash: 5000 })
    const [nov, dec, jan] = p.rows
    expect(nov.proceeds).toBe(20000)
    expect(nov.bank).toBeCloseTo(5000 + nov.cashLeft + 20000, 2)
    expect(dec.bank).toBeCloseTo(nov.bank + dec.cashLeft, 2)
    expect(p.years[0].bank).toBe(p.rows[11].bank)
    expect(p.bankMin.amount).toBe(Math.min(...p.rows.map(r => r.bank)))
    // Coverage: net income plus interest, less draws, over the payment.
    expect(nov.dscr).toBeNull()
    expect(jan.payment).toBe(loan.schedule[0].payment)
    expect(jan.principal).toBeCloseTo(jan.payment - jan.interest, 2)
    expect(jan.dscr).toBeCloseTo((jan.netIncome + jan.interest - 900) / jan.payment, 6)
    expect(p.stepEffect.dscrBefore - p.stepEffect.dscrAfter).toBeCloseTo(12 * 3069 / (12 * loan.payment), 2)
  })

  it('starts in a later month, carrying the lead-in months’ cash into the bank', () => {
    const loan = buildTermLoan({ amount: 30000, aprPct: 9, termMonths: 36, amortMonths: 36, closingDate: '2026-11-30', backTaxes: 10000 })
    const from = buildProjection(base, { ...opts, loan, openingCash: 5000 })
    const p = buildProjection(base, { ...opts, loan, openingCash: 5000, startYm: '2027-01' })
    expect(p.rows).toHaveLength(24)
    expect(p.rows[0].ym).toBe('2027-01')
    expect(p.years[0]).toMatchObject({ from: '2027-01', to: '2027-12' })
    expect(p.lead.map(r => r.ym)).toEqual(['2026-11', '2026-12'])
    // Year one is all of 2027 at the first-year rate; the lead-in uses it too.
    expect(p.rows[10].netRev).toBe(11000)
    expect(p.rows[12].netRev).toBeCloseTo(11550, 2)
    expect(p.lead[1].netRev).toBe(22000)
    // November, December and the proceeds are in the opening balance.
    expect(p.startBank).toBe(from.rows[1].bank)
    expect(p.rows[0].bank).toBeCloseTo(p.startBank + p.rows[0].cashLeft, 2)
    expect(p.years[0].proceeds).toBe(0)
    expect(projectedFreeCash(base, { ...opts, startYm: '2027-01' }, { ownerPayCurrent: 700, payrollTaxPct: 10 }).byYm['2026-12']).toBeDefined()
  })

  it('leaves the proceeds out when the loan closed before the projection starts', () => {
    const loan = buildTermLoan({ amount: 30000, aprPct: 9, termMonths: 36, amortMonths: 36, closingDate: '2026-10-05' })
    const p = buildProjection(base, { ...opts, loan, openingCash: 5000 })
    expect(p.rows.every(r => r.proceeds === 0)).toBe(true)
  })
})

describe('buildProjectedBalanceSheet', () => {
  const base = buildProjectionBase({ txns, accounts, now: NOW })
  const loan = buildTermLoan({ amount: 30000, aprPct: 9, termMonths: 36, amortMonths: 36, closingDate: '2026-11-30',
    originationPct: 2, backTaxes: 6000, cardPayoff: 2000, accountantPayable: 4000 })
  const p = buildProjection(base, {
    growthFirstPct: 10, cogsPct: 80, years: 2, ownerPayCurrent: 700, ownerPayNow: 700, payrollTaxPct: 10,
    drawsNow: 900, drawsAfter: 900, loan, openingCash: 5000, startYm: '2027-01',
  })
  const ledger = [
    { section: 'Current Assets', name: 'Cash — Checking', balance: 4800, kind: 'cash' },
    { section: 'Current Assets', name: 'Inventory', balance: 20000, kind: null },
    { section: 'Current Liabilities', name: 'Capital One', balance: 61, kind: 'card' },
    { section: 'Current Liabilities', name: 'Sales Tax Payable', balance: 6300, kind: 'salesTax' },
  ]
  const bs = buildProjectedBalanceSheet(p, base, { ledger, loan })
  const row = (key, name) => bs.sections.find(s => s.key === key).rows.find(r => r.name === name).values

  it('opens as the books end, at the payoff figures, and clears them at closing', () => {
    expect(bs.columns[0]).toBe('2026-10')
    expect(bs.columns[1]).toBe('2027-01')
    expect(row('currentAssets', 'Cash')[0]).toBe(5000)
    expect(row('currentAssets', 'Cash')[1]).toBe(p.rows[0].bank)
    expect(row('currentAssets', 'Inventory')).toEqual(bs.columns.map(() => 20000))
    expect(row('currentLiabilities', 'Capital One').slice(0, 2)).toEqual([2000, 0])
    expect(row('currentLiabilities', 'Sales Tax Payable').slice(0, 2)).toEqual([6000, 0])
    expect(row('currentLiabilities', 'Accounts payable — accountant').slice(0, 2)).toEqual([4000, 0])
  })

  it('splits the loan into what is due within twelve months and beyond', () => {
    const cur = row('currentLiabilities', 'Term loan — due within 12 months')
    const long = row('longTermLiabilities', 'Term loan — due beyond 12 months')
    expect(cur[0]).toBe(0) // not closed yet
    const jan = loan.schedule[0], janNext = loan.schedule[12]
    expect(cur[1] + long[1]).toBeCloseTo(jan.balance, 2)
    expect(long[1]).toBe(janNext.balance)
    expect(cur[1]).toBeCloseTo(loan.schedule.slice(1, 13).reduce((s, r) => s + r.principal, 0), 1)
    // Two years on, less than a year of the loan is left: all of it current.
    const last = bs.columns.length - 1
    expect(long[last]).toBe(0)
    expect(cur[last]).toBe(loan.schedule[23].balance)
  })

  it('moves equity by net income less draws, and by the fee at closing', () => {
    const lead = p.lead.reduce((s, r) => s + r.netIncome - r.draws, 0)
    expect(bs.equity[1] - bs.equity[0]).toBeCloseTo(lead + p.rows[0].netIncome - 900 - loan.fee, 1)
    expect(bs.equity[2] - bs.equity[1]).toBeCloseTo(p.rows[1].netIncome - 900, 1)
    expect(bs.workingCapital[1]).toBeCloseTo(bs.sections[0].totals[1] - bs.sections[2].totals[1], 2)
  })

  it('leaves the ledger’s liabilities alone when there is no loan', () => {
    const plain = buildProjection(base, { cogsPct: 80, years: 1, openingCash: 5000 })
    const b = buildProjectedBalanceSheet(plain, base, { ledger })
    const cl = b.sections.find(s => s.key === 'currentLiabilities')
    expect(cl.rows.map(r => [r.name, r.values[0], r.values[12]])).toEqual([['Capital One', 61, 61], ['Sales Tax Payable', 6300, 6300]])
    expect(b.sections.find(s => s.key === 'longTermLiabilities').rows).toEqual([])
  })
})

describe('projectedFreeCash', () => {
  const base = buildProjectionBase({ txns, accounts, now: NOW })
  const sc = { growthFirstPct: 0, growthAfterPct: 0, cogsPct: 80, expenseGrowthPct: 0, drawsNow: 900, drawsAfter: 300 }

  it('is profit before owner pay, less current pay with tax and draws', () => {
    const f = projectedFreeCash(base, sc, { ownerPayCurrent: 700, payrollTaxPct: 10, fromYm: '2027-01' })
    // Nov: $10k × 20% = $2,000 gross profit, $1,230 of other expenses.
    expect(f.byYm['2026-11']).toBeCloseTo(2000 - 1230 - 770 - 900, 2)
    expect(f.byYm['2026-12']).toBeCloseTo(4000 - 1230 - 770 - 900, 2)
    expect(Object.keys(f.byYm).length).toBe(120) // ten years, for any loan term
    expect(f.avg).toBeCloseTo((11 * -900 + 1100) / 12, 2)
  })

  it('switches to the after-step draws from the step-up month', () => {
    const f = projectedFreeCash(base, sc, { ownerPayCurrent: 700, payrollTaxPct: 10, stepYm: '2027-06' })
    expect(f.byYm['2027-05']).toBeCloseTo(-900, 2)
    expect(f.byYm['2027-06']).toBeCloseTo(-300, 2)
  })

  it('drives the loan page’s bank balance month by month', () => {
    const f = projectedFreeCash(base, sc, { ownerPayCurrent: 700, payrollTaxPct: 10 })
    const loanIn = { amount: 30000, aprPct: 9, termMonths: 12, amortMonths: 12, closingDate: '2026-11-03', ownerPayCurrent: 700, payrollTaxPct: 10 }
    const flat = buildTermLoan({ ...loanIn, monthlyFreeCash: 0 })
    const byMonth = buildTermLoan({ ...loanIn, monthlyFreeCash: 0, freeCashByYm: f.byYm })
    // Each payment is met by the month before it.
    const earned = r => addMonths(r.date, -1).slice(0, 7)
    const expected = flat.endingCash + flat.schedule.reduce((s, r) => s + f.byYm[earned(r)], 0)
    expect(byMonth.endingCash).toBeCloseTo(expected, 1)
  })

  it('counts the month between closing and the first payment — December, here', () => {
    const f = projectedFreeCash(base, sc, { ownerPayCurrent: 700, payrollTaxPct: 10 })
    // Closes Nov 30, first payment Jan 1: that point carries December.
    const loan = buildTermLoan({ amount: 30000, aprPct: 0, termMonths: 12, amortMonths: 12, closingDate: '2026-11-30',
      ownerPayCurrent: 700, payrollTaxPct: 10, freeCashByYm: f.byYm })
    expect(loan.schedule[0].date).toBe('2027-01-01')
    expect(loan.series[1].cash - loan.series[0].cash).toBeCloseTo(f.byYm['2026-12'] - loan.schedule[0].payment, 2)
  })
})

describe('SSDI in what reaches the owner', () => {
  const base = buildProjectionBase({ txns, accounts, now: NOW })
  const opts = { cogsPct: 80, years: 1, ownerPayCurrent: 700, ownerPayNow: 1210, ownerPayTarget: 4000, payrollTaxPct: 10, drawsNow: 900, drawsAfter: 900 }

  it('counts the check until the step-up and never in the shop’s cash', () => {
    const on = buildProjection(base, { ...opts, ssdiBenefit: 1600, stepYm: '2027-03' })
    const off = buildProjection(base, { ...opts, stepYm: '2027-03' })
    const feb = i => i.rows.find(r => r.ym === '2027-02'), mar = i => i.rows.find(r => r.ym === '2027-03')
    expect(feb(on).ssdi).toBe(1600)
    expect(feb(on).toOwner).toBe(1210 + 900 + 1600)
    expect(mar(on).ssdi).toBe(0)
    expect(mar(on).toOwner).toBe(4000 + 900)
    expect(feb(off).toOwner).toBe(1210 + 900)
    expect(feb(on).cashLeft).toBe(feb(off).cashLeft)
    expect(on.years[0].ssdi).toBe(1600 * 4) // Nov–Feb
  })
})
