'use client'

// Projections — what the next few years look like if the shop grows, and what
// that means for paying the owner the target (default $4,000/month, the level
// at which SSDI is given up).
//
// Growth, cost-of-goods and expense assumptions are this page's own and save
// under `projection_scenario`. The owner-pay figures and the term loan are
// shared with the Term Loan Planner: they are read from, and written back to,
// `term_loan_scenario`, so the two pages never disagree about his pay.
// Math in lib/projections.js; this file is presentation.

import { useState, useEffect, useMemo, useCallback } from 'react'
import {
  ComposedChart, Bar, Line, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, ReferenceLine, Legend, Cell,
} from 'recharts'
import Link from 'next/link'
import { supabase, fetchAll } from '../lib/supabase'
import { fetchAccounts } from '../lib/chartOfAccounts'
import { getSetting, setSetting } from '../lib/settings'
import { buildProjectionBase, buildProjection, buildProjectedBalanceSheet, projectionDefaults } from '../lib/projections'
import { buildBalanceSheet } from '../lib/balanceSheet'
import { buildTermLoan } from '../lib/termLoan'
import { T, fmt, fmtK, fmtYm, fmtPeriod } from '../lib/theme'
import InfoTip from './InfoTip'
import CommitInput from './CommitInput'

const SCENARIO_KEY = 'projection_scenario'
const LOAN_KEY = 'term_loan_scenario'

// Owner-pay defaults when the Term Loan Planner has never been saved; they
// match that page's own defaults.
const OWNER_DEFAULTS = {
  ownerPayCurrent: 700, ownerPayProposed: 700, ownerPayTarget: 4000,
  payrollTaxPct: 7.65, dscrTarget: 1.25, ownerPayStepDate: '',
  ssdiOn: true, ssdiBenefit: 0,
  openingCash: 0, cashFloor: 0,
}

const nextMonth = ym => { const [y, m] = ym.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}` }
// One column grid for the P&L/cash table and the balance sheet under it, so
// a month sits in the same place in both: label, the periods, then one wider
// closing column (the P&L's Year total; the balance sheet's opening balances).
const GRID = { label: 214, month: 59, year: 96, last: 84 }
const gridWidth = (n, yearView, hasLast) => GRID.label + n * (yearView ? GRID.year : GRID.month) + (hasLast ? GRID.last : 0)
const gridCols = (n, yearView, hasLast) => (
  <colgroup>
    <col style={{ width: GRID.label }} />
    {Array.from({ length: n }, (_, i) => <col key={i} style={{ width: yearView ? GRID.year : GRID.month }} />)}
    {hasLast && <col style={{ width: GRID.last }} />}
  </colgroup>
)
const HILITE = '#FFF4D6'
const AMBER = '#B45309'


function ChartTip({ active, payload, label }) {
  if (!active || !payload?.length) return null
  return (
    <div style={{ background: '#fff', border: `1px solid ${T.border}`, borderRadius: 6, padding: '8px 11px', fontSize: 11, boxShadow: '0 4px 14px rgba(0,0,0,.1)' }}>
      <div style={{ fontWeight: 600, color: T.navy, marginBottom: 4 }}>{label}</div>
      {payload.filter(p => p.value != null).map(p => (
        <div key={p.dataKey} style={{ color: T.charcoal, padding: '1px 0', display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ width: 8, height: 8, borderRadius: 2, background: p.payload?.fillOf?.[p.dataKey] ?? p.stroke ?? p.fill }} />
          {p.name}: <strong>{fmt(p.value)}</strong>
        </div>
      ))}
    </div>
  )
}

export default function ProjectionsPlanner({ clientId }) {
  const [base,    setBase]    = useState(null)
  const [inputs,  setInputs]  = useState(null)
  const [loanSc,  setLoanSc]  = useState(null) // the saved term-loan scenario, as stored
  const [ledger,  setLedger]  = useState([])   // the books' closing balance-sheet lines
  const [loading, setLoading] = useState(true)
  const [error,   setError]   = useState(null)
  const [msg,     setMsg]     = useState('')
  const [view,    setView]    = useState(0)    // year index, or 'all' for the summary

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      setLoading(true); setError(null)
      try {
        // No category filter: the balance sheet needs every cash movement.
        const [rows, coa, reg, saved, loanSaved] = await Promise.all([
          fetchAll(() => supabase.from('bank_transactions')
            .select('transaction_date, amount, category, account')
            .eq('client_id', clientId)
            .order('transaction_date').order('id')),
          fetchAccounts(clientId),
          getSetting(clientId, 'ledger_accounts', []).catch(() => []),
          getSetting(clientId, SCENARIO_KEY, null).catch(() => null),
          getSetting(clientId, LOAN_KEY, null).catch(() => null),
        ])
        if (cancelled) return
        const b = buildProjectionBase({ txns: rows ?? [], accounts: coa.accounts, now: new Date() })
        setBase(b)
        // The ledger's balance sheet as the books end — where the projected
        // one starts. Cash and card lines are the sheet's derived rows.
        if (b) {
          const sheet = buildBalanceSheet({
            txns: rows ?? [], accounts: coa.accounts, registry: Array.isArray(reg) ? reg : [],
            year: +b.endYm.slice(0, 4), columns: [+b.endYm.slice(5, 7)],
          })
          const col = +b.endYm.slice(5, 7)
          setLedger((sheet?.sections ?? []).filter(s => s.section !== 'Equity').flatMap(s => s.rows.map(r => ({
            section: s.section, name: r.name, balance: r.byMonth?.[col] ?? 0,
            kind: r.derived && s.section === 'Current Assets' ? 'cash'
              : r.derived && s.section === 'Current Liabilities' ? 'card'
              : /sales tax/i.test(r.name) ? 'salesTax' : null,
          }))))
        }
        setInputs({ ...projectionDefaults(b), ...(saved ?? {}) })
        setLoanSc(loanSaved)
      } catch (e) {
        if (!cancelled) setError(e.message)
      }
      if (!cancelled) setLoading(false)
    })()
    return () => { cancelled = true }
  }, [clientId])

  const owner = useMemo(() => ({ ...OWNER_DEFAULTS, ...(loanSc ?? {}) }), [loanSc])

  const setFields = useCallback(async patch => {
    const next = { ...inputs, ...patch }
    setInputs(next); setMsg('')
    try { await setSetting(clientId, SCENARIO_KEY, next); setMsg('✓ Scenario saved') }
    catch (e) { alert('Could not save: ' + e.message) }
  }, [clientId, inputs])
  const setField = useCallback((key, val) => setFields({ [key]: val }), [setFields])

  // Owner fields live with the term loan so both pages share them.
  const setOwner = useCallback(async (key, val) => {
    const next = { ...(loanSc ?? {}), [key]: val }
    setLoanSc(next); setMsg('')
    try { await setSetting(clientId, LOAN_KEY, next); setMsg('✓ Saved — shared with the Term Loan Planner') }
    catch (e) { alert('Could not save: ' + e.message) }
  }, [clientId, loanSc])

  const loan = useMemo(() => loanSc ? buildTermLoan(loanSc) : null, [loanSc])

  const proj = useMemo(() => {
    if (!base || !inputs) return null
    return buildProjection(base, {
      ...inputs,
      ownerPayCurrent: owner.ownerPayCurrent,
      ownerPayNow:     owner.ownerPayProposed,
      ownerPayTarget:  owner.ownerPayTarget,
      drawsNow:        inputs.drawsNow,
      drawsAfter:      inputs.drawsAfter,
      ssdiBenefit:     owner.ssdiOn !== false ? owner.ssdiBenefit : 0,
      payrollTaxPct:   owner.payrollTaxPct,
      dscrTarget:      owner.dscrTarget,
      stepYm:          owner.ownerPayStepDate ? owner.ownerPayStepDate.slice(0, 7) : null,
      loan:            inputs.includeLoan ? loan : null,
      openingCash:     owner.openingCash,
    })
  }, [base, inputs, owner, loan])

  if (loading) return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: 300, background: T.page }}>
      <style>{`@keyframes spin { to { transform: rotate(360deg) } }`}</style>
      <div style={{ width: 28, height: 28, border: `2px solid ${T.border}`, borderTopColor: T.navy, borderRadius: '50%', animation: 'spin .7s linear infinite' }} />
    </div>
  )

  if (error || !base) return (
    <div style={{ padding: 28 }}>
      <div style={{ background: '#FDE8E8', border: '1px solid #F5C2C2', borderRadius: 6, padding: '10px 14px', fontSize: 12, color: '#991B1B' }}>
        {error ? `Failed to load: ${error}` : 'The ledger has no complete months to project from yet.'}
      </div>
    </div>
  )

  const row = (key, label, suffix, tip, opts = {}) => (
    <div key={key} style={inputRow}>
      <span style={inputLabel}>
        {label}
        <InfoTip title={label}>{tip}</InfoTip>
      </span>
      <CommitInput value={opts.owner ? owner[key] : inputs[key]} suffix={suffix} allowNegative={opts.negative}
        onCommit={v => (opts.owner ? setOwner : setField)(key, v)} />
    </div>
  )

  const gross = 1 + (Number(owner.payrollTaxPct) || 0) / 100
  const target = proj?.target ?? 0
  const y1 = proj?.years[0]
  const scheduled = owner.ownerPayStepDate ? owner.ownerPayStepDate.slice(0, 7) : null
  const growthNeeded = proj?.revenueNeeded ? (proj.revenueNeeded / proj.baselineRev - 1) * 100 : null
  const loanActive = inputs.includeLoan && loan
  const ssdiOn = owner.ssdiOn !== false
  const ssdi = ssdiOn ? Number(owner.ssdiBenefit) || 0 : 0

  // Revenue chart: the baseline year as actuals, then the projection.
  const revData = [
    ...base.months.map(m => ({ label: fmtYm(m.ym), actual: m.netRev, projected: null })),
    ...[...(proj?.lead ?? []), ...(proj?.rows ?? [])].map(r => ({ label: fmtYm(r.ym), actual: null, projected: r.netRev })),
  ]
  const capData = (proj?.rows ?? []).map(r => ({
    label: fmtYm(r.ym), month: r.capacity, avg12: r.capacity12,
    fillOf: { month: r.capacity < 0 ? T.danger : '#C9D6E3' },
  }))


  return (
    <div style={{ background: T.page, minHeight: '100%', fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif', colorScheme: 'light' }}>
      <style>{`@media print { aside, .pj-controls { display:none !important } body { background:#fff !important } }`}</style>

      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', padding: '14px 28px', background: T.card, borderBottom: `1px solid ${T.border}`, flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h2 style={{ fontSize: 14, fontWeight: 600, color: T.navy, margin: '0 0 2px', display: 'flex', alignItems: 'center', gap: 6 }}>
            Projections
            <InfoTip title="Projections">
              Starts from the last twelve complete months of the P&amp;L ({fmtYm(base.startYm)}–{fmtYm(base.endYm)}),
              grows revenue by the rates you set, holds cost of goods at a share of revenue and raises
              expenses each year. Each month keeps last year’s seasonality. The owner’s pay — with the
              employer’s payroll tax — is modeled on its own so the page can show when the target pay fits.
            </InfoTip>
          </h2>
          <p style={{ fontSize: 11, color: 'rgba(74,74,74,0.65)', margin: 0 }}>
            Growth scenarios, month by month — and when the owner can step up to {fmt(target)}/month
          </p>
        </div>
        <div className="pj-controls" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {msg && <span style={{ fontSize: 11, color: T.success, fontWeight: 500 }}>{msg}</span>}
          <button onClick={() => window.print()} style={btnSec}>🖨 Print / PDF</button>
        </div>
      </header>

      <div style={{ padding: '20px 28px 48px', maxWidth: 1100 }}>

        {/* Verdict */}
        {proj && y1 && (
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 18 }}>
            <div style={{ ...card, borderTop: `3px solid ${T.navy}` }}>
              <div style={cardLabel}>Year 1 net revenue</div>
              <div style={cardBig}>{fmt(y1.netRev)}</div>
              <div style={cardSub}>vs {fmt(proj.baselineRev)} the last 12 months</div>
            </div>
            <div style={{ ...card, borderTop: `3px solid ${T.gold}` }}>
              <div style={cardLabel}>Year 1 gross profit</div>
              <div style={cardBig}>{fmt(y1.grossProfit)}</div>
              <div style={cardSub}>{fmt(y1.grossProfit / 12)}/mo after {Number(inputs.cogsPct).toFixed(1)}% cost of goods</div>
            </div>
            <div style={{ ...card, borderTop: `3px solid ${y1.capacity >= target ? T.success : T.danger}` }}>
              <div style={cardLabel}>Owner pay the shop can carry · yr 1</div>
              <div style={{ ...cardBig, color: y1.capacity >= target ? T.success : y1.capacity < 0 ? T.danger : T.navy }}>
                {fmt(y1.capacity)}<span style={{ fontSize: 11, fontWeight: 400, color: '#9ca3af' }}>/mo</span>
              </div>
              <div style={cardSub}>gross, plus {fmt(Math.max(0, y1.capacity) * (gross - 1))} payroll tax and {fmt(inputs.drawsAfter)} draws{loanActive ? ` · loan at ${Number(owner.dscrTarget).toFixed(2)}×` : ''}</div>
            </div>
            <div style={{ ...card, borderTop: `3px solid ${T.steel}` }}>
              <div style={cardLabel}>To the owner each month</div>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                <span style={cardBig}>{fmt(Number(owner.ownerPayProposed) + Number(inputs.drawsNow) + ssdi)}</span>
                <span style={{ fontSize: 12, color: '#9ca3af' }}>→</span>
                <span style={cardBig}>{fmt(target + Number(inputs.drawsAfter))}</span>
              </div>
              <div style={cardSub}>
                today {fmt(owner.ownerPayProposed)} payroll + {fmt(inputs.drawsNow)} draws{ssdi ? ` + ${fmt(ssdi)} SSDI` : ''};
                at target {fmt(target)} payroll + {fmt(inputs.drawsAfter)} draws
              </div>
            </div>
            <div style={{ ...card, borderTop: `3px solid ${proj.earliest ? T.success : T.danger}` }}>
              <div style={cardLabel}>{fmt(target)}/mo sustainable from</div>
              <div style={{ ...cardBig, color: proj.earliest ? T.navy : T.danger }}>
                {proj.earliest ? fmtPeriod(proj.earliest) : 'Not in view'}
              </div>
              <div style={cardSub}>
                {proj.earliest
                  ? 'the first month whose next 12 months average enough'
                  : `not within ${inputs.years} years at these rates`}
              </div>
            </div>
          </div>
        )}

        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'flex-start' }}>

          {/* Inputs */}
          <div style={{ ...panel, flex: '0 1 320px', minWidth: 290 }}>
            <div style={panelLabel}>Growth</div>
            {row('growthFirstPct', 'Revenue growth next year', '%', 'How much more net revenue the first projected year brings than the last twelve months, month for month. Negative for a decline.', { negative: true })}
            {row('growthAfterPct', 'Revenue growth each year after', '%', 'Growth in every following year, compounding on the year before.', { negative: true })}
            {row('cogsPct', 'Cost of goods', '% of rev', `Cost of goods as a share of net revenue, held flat. The ledger’s last twelve months ran ${base.cogsPct != null ? base.cogsPct.toFixed(1) + '%' : '—'} (months whose cost of goods isn’t booked yet are left out).`)}
            {row('expenseGrowthPct', 'Expense growth per year', '%', `Operating expenses, other than the owner’s pay, rise this much a year. They start from the last twelve months’ average of ${fmt(base.opexAvg)}/month, less the owner’s current pay and its payroll tax: ${fmt(proj?.opexExOwner)}/month.`, { negative: true })}
            <div style={inputRow}>
              <span style={inputLabel}>
                Start the projection in
                <InfoTip title="Start the projection in">The first month shown; each projected year runs twelve months from it. The books end in {fmtPeriod(base.endYm)}, so any months before the start are still worked out — at next year’s growth rate — and their cash and any loan proceeds carry into the opening bank balance. The Term Loan Planner follows the same start.</InfoTip>
              </span>
              <input type="month" value={inputs.startYm ?? ''} min={nextMonth(base.endYm)}
                onChange={e => setField('startYm', e.target.value || null)}
                style={{ fontSize: 12, padding: '3px 6px', border: `1px solid ${T.border}`, borderRadius: 5, color: T.charcoal, background: '#fff' }} />
            </div>
            {(proj?.lead ?? []).map(r => (
              <div key={r.ym} style={inputRow}>
                <span style={inputLabel}>
                  {fmtYm(r.ym)} net sales, at least
                  <InfoTip title={`${fmtPeriod(r.ym)} net sales, at least`}>
                    {fmtPeriod(r.ym)} isn’t closed in the books yet, so it is projected from the same month last year. If you know it is running higher, enter the least its net revenue (after sales tax) will be. The month is lifted to that figure, and the same month in later years grows from it. Leave at 0 for no floor. Projected now: {fmt(r.netRev)}.
                  </InfoTip>
                </span>
                <CommitInput value={inputs.revFloors?.[r.ym] ?? 0} suffix="$"
                  onCommit={v => setField('revFloors', { ...(inputs.revFloors ?? {}), [r.ym]: v })} />
              </div>
            ))}
            {row('years', 'Years to project', 'yrs', 'How far ahead to look, 1–10 years.')}
            {row('drawsNow', 'Owner draws / month', '$', `What the owner takes out besides payroll — the car payment, its insurance, gas. The last twelve months averaged ${fmt(base.drawsAvg)}/month. Draws aren’t an expense and carry no payroll tax, but they leave the bank, so they come out of the cash and out of what’s left for pay.`)}
            {row('drawsAfter', 'Draws after the step-up', '$', 'Draws once he is at the target pay — lower if he starts paying the car and gas out of his own pay. The pay-capacity figures use this one.')}
            {row('openingCash', 'Bank balance at the start', '$', `What is in the shop’s bank account as ${fmtPeriod((proj?.lead[0] ?? proj?.rows[0])?.ym)} begins — the month after the books end — before any loan money. The bank balance line in the table starts here. It is the Term Loan Planner’s “Bank balance at closing” — the same figure on both pages.`, { owner: true })}
            {row('cashFloor', 'Bank balance to keep', '$', 'The least you want in the bank. Months that end below it are flagged in the table. Shared with the Term Loan Planner.', { owner: true })}
            <div className="pj-controls" style={{ margin: '6px 0 0', display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {base.cogsPct != null && Math.abs(inputs.cogsPct - base.cogsPct) > 0.05 && (
                <button style={btnSec} onClick={() => setField('cogsPct', base.cogsPct)}>Use the ledger’s {base.cogsPct.toFixed(1)}% cost of goods</button>
              )}
              {base.drawsAvg > 0 && inputs.drawsNow !== Math.round(base.drawsAvg) && (
                <button style={btnSec} onClick={() => setFields({ drawsNow: Math.round(base.drawsAvg), drawsAfter: Math.round(base.drawsAvg) })}>Use the ledger’s {fmt(base.drawsAvg)} draws</button>
              )}
            </div>

            <div style={{ ...panelLabel, marginTop: 16, display: 'flex', alignItems: 'center', gap: 5 }}>
              Owner pay
              <InfoTip title="Shared with the Term Loan Planner">These figures are the same ones the Term Loan Planner uses; changing them here changes them there.</InfoTip>
            </div>
            {row('ownerPayCurrent', 'Pay in the books today', '$', 'What the last twelve months’ payroll paid the owner each month. It is taken out of the baseline expenses (with its payroll tax) so pay can be modeled on its own.', { owner: true })}
            {row('ownerPayProposed', 'Pay until the step-up', '$', 'Gross monthly pay before the step-up — kept under the SSDI line.', { owner: true })}
            {row('ownerPayTarget', 'Target pay', '$', 'Gross monthly pay after the step-up, where SSDI is given up.', { owner: true })}
            <div style={inputRow}>
              <span style={inputLabel}>
                Count SSDI
                <InfoTip title="Count SSDI">On: his SSDI check counts in what he receives each month until the step-up, and the payroll figures are labeled as what SSDI measures. Off: no check — for when the benefit has ended. Shared with the Term Loan Planner.</InfoTip>
              </span>
              <input type="checkbox" checked={ssdiOn} onChange={e => setOwner('ssdiOn', e.target.checked)} />
            </div>
            {ssdiOn && row('ssdiBenefit', 'SSDI check / month', '$', 'His monthly SSDI benefit. It counts in what he receives until the step-up, when it ends.', { owner: true })}
            {row('payrollTaxPct', 'Employer payroll tax', '%', 'The shop’s share of payroll tax on the owner’s pay — 7.65% Social Security and Medicare, more if state unemployment applies. Every month’s owner cost includes it.', { owner: true })}
            {row('dscrTarget', 'Loan coverage to keep', '×', 'While the term loan is outstanding, what is left for the owner must leave the loan payment covered this many times over.', { owner: true })}
            <div style={inputRow}>
              <span style={inputLabel}>
                Include the term loan
                <InfoTip title="Include the term loan">Uses the payments from the Term Loan Planner’s scenario. Turn it off to see the shop without the loan.</InfoTip>
              </span>
              <input type="checkbox" checked={!!inputs.includeLoan} onChange={e => setField('includeLoan', e.target.checked)} />
            </div>
            <p style={{ fontSize: 10.5, color: '#9ca3af', margin: '9px 0 0', lineHeight: 1.5 }}>
              {loan
                ? <>Loan: {fmt(loan.payment)}/month from {fmtPeriod(loan.schedule[0].date.slice(0, 7))} through {fmtPeriod(loan.maturityDate.slice(0, 7))}{loan.balloon ? `, ${fmt(loan.balloon)} balloon` : ''}. <Link href="/loan" style={{ color: T.steel }}>Edit the loan</Link></>
                : <>No term loan scenario saved yet. <Link href="/loan" style={{ color: T.steel }}>Set one up</Link></>}
            </p>
          </div>

          <div style={{ flex: '1 1 460px', minWidth: 360, display: 'flex', flexDirection: 'column', gap: 16 }}>
            {/* Owner pay answer */}
            {proj && (
              <div style={panel}>
                <div style={{ ...panelLabel, display: 'flex', alignItems: 'center', gap: 5 }}>
                  Can he be paid {fmt(target)}/month?
                  <InfoTip title="Owner-pay capacity">
                    Each month, what is left of gross profit after operating expenses, owner draws
                    ({fmt(inputs.drawsAfter)}/month after the step-up) and the loan payment
                    (times the coverage target), divided by 1 + the employer’s payroll-tax rate — the most gross
                    pay that month could carry. Bars are single months; the line averages the twelve months
                    starting at each one, which is the test for whether a pay level holds up through the slow season.
                  </InfoTip>
                </div>
                <ResponsiveContainer width="100%" height={230}>
                  <ComposedChart data={capData} margin={{ top: 14, right: 12, bottom: 0, left: 0 }} barCategoryGap={2}>
                    <CartesianGrid strokeDasharray="3 3" stroke={T.border} vertical={false} />
                    <XAxis dataKey="label" tick={{ fontSize: 10, fill: T.charcoal }} minTickGap={24} />
                    <YAxis tickFormatter={v => fmtK(v)} tick={{ fontSize: 10, fill: T.charcoal }} width={52} />
                    <Tooltip content={<ChartTip />} cursor={{ fill: 'rgba(27,58,92,0.05)' }} />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <ReferenceLine y={0} stroke={T.charcoal} strokeOpacity={0.45} />
                    <ReferenceLine y={target} stroke={T.gold} strokeDasharray="4 3"
                      label={{ value: `Target ${fmt(target)}`, position: 'insideTopLeft', fontSize: 10, fill: T.gold }} />
                    {scheduled && <ReferenceLine x={fmtYm(scheduled)} stroke={T.gold} strokeOpacity={0.6} />}
                    <Bar dataKey="month" name="Single month" fill="#C9D6E3" radius={[3, 3, 0, 0]}>
                      {capData.map((d, i) => <Cell key={i} fill={d.fillOf.month} />)}
                    </Bar>
                    <Line type="monotone" dataKey="avg12" name="Next-12-month average" stroke={T.navy} strokeWidth={2} dot={false} />
                  </ComposedChart>
                </ResponsiveContainer>
                <p style={{ fontSize: 11, color: T.charcoal, opacity: .85, margin: '8px 0 0', lineHeight: 1.6 }}>
                  {proj.earliest
                    ? <>At these rates the shop can carry <strong>{fmt(target)}/month</strong> — {fmt(target * gross)} with payroll tax, plus {fmt(inputs.drawsAfter)} of draws — from <strong>{fmtPeriod(proj.earliest)}</strong> on.</>
                    : <>At these rates the shop doesn’t reach <strong>{fmt(target)}/month</strong> ({fmt(target * gross)} with payroll tax, plus {fmt(inputs.drawsAfter)} of draws) within {inputs.years} years.</>}
                  {' '}
                  {proj.revenueNeeded != null && (growthNeeded > 0
                    ? <>To carry it from the first projected year, that year’s net revenue would need to be about <strong>{fmt(proj.revenueNeeded)}</strong> — <strong>{growthNeeded.toFixed(0)}% growth</strong> over the last twelve months at {Number(inputs.cogsPct).toFixed(1)}% cost of goods.</>
                    : <>Year-one revenue already covers it.</>)}
                </p>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', margin: '10px 0 0' }}>
                  {[
                    ['Today', owner.ownerPayProposed, inputs.drawsNow, ssdi],
                    ['At the target', target, inputs.drawsAfter, 0],
                  ].map(([label, pay, dr, check]) => (
                    <div key={label} style={{ flex: '1 1 220px', padding: '8px 12px', border: `1px solid ${T.border}`, borderRadius: 6, background: '#fff' }}>
                      <div style={cardLabel}>{label}</div>
                      <table style={{ borderCollapse: 'collapse', fontSize: 11.5, width: '100%' }}>
                        <tbody>
                          <tr><td style={tName}>Payroll {ssdiOn && <span style={{ color: '#9ca3af' }}>(what SSDI counts)</span>}</td><td style={tCell}>{fmt(pay)}</td></tr>
                          <tr><td style={tName}>Draws <span style={{ color: '#9ca3af' }}>(car, insurance, gas)</span></td><td style={tCell}>{fmt(dr)}</td></tr>
                          {ssdiOn && <tr><td style={tName}>SSDI check</td><td style={tCell}>{check ? fmt(check) : '—'}</td></tr>}
                          <tr style={{ borderTop: `1px solid ${T.border}` }}>
                            <td style={{ ...tName, fontWeight: 600, color: T.navy }}>To him in all</td>
                            <td style={{ ...tCell, fontWeight: 600, color: T.navy }}>{fmt(Number(pay) + Number(dr) + check)}</td>
                          </tr>
                          <tr><td style={{ ...tName, color: '#6b7280' }}>Shop’s cost, with payroll tax</td><td style={{ ...tCell, color: '#6b7280' }}>{fmt(pay * gross + Number(dr))}</td></tr>
                        </tbody>
                      </table>
                    </div>
                  ))}
                </div>
                {ssdiOn && <p style={{ fontSize: 10.5, color: '#9ca3af', margin: '6px 0 0', lineHeight: 1.5 }}>
                  The SSDI earnings limit is measured on payroll. SSA can, however, treat personal costs the shop
                  pays for an owner as part of his pay, so the draws are worth raising with his benefits counselor.
                  {ssdi > 0 && <> At the step-up the {fmt(ssdi)} check ends, so what reaches him changes by {fmt(target + Number(inputs.drawsAfter) - Number(owner.ownerPayProposed) - Number(inputs.drawsNow) - ssdi)}/month, before income tax.</>}
                </p>}
                <p style={{ fontSize: 11, color: T.charcoal, opacity: .85, margin: '6px 0 0', lineHeight: 1.6 }}>
                  {scheduled
                    ? <>The step-up is scheduled for <strong>{fmtPeriod(scheduled)}</strong> (set on the Term Loan Planner); the tables below use it.{' '}
                        {proj.earliest && scheduled < proj.earliest && <span style={{ color: T.danger, fontWeight: 600 }}>That is before the shop can sustain it. </span>}</>
                    : <>Nothing is scheduled, so the tables below step up at the earliest sustainable month{proj.earliest ? '' : ' — which doesn’t come, so they stay at today’s pay'}.{' '}</>}
                  <span className="pj-controls">
                    {proj.earliest && scheduled !== proj.earliest && (
                      <button style={btnSec} onClick={() => setOwner('ownerPayStepDate', `${proj.earliest}-01`)}>Schedule the step-up for {fmtPeriod(proj.earliest)}</button>
                    )}
                    {scheduled && <> <button style={btnSec} onClick={() => setOwner('ownerPayStepDate', '')}>Clear the date</button></>}
                  </span>
                </p>
              </div>
            )}

            {/* Revenue */}
            <div style={panel}>
              <div style={panelLabel}>Net revenue by month</div>
              <ResponsiveContainer width="100%" height={210}>
                <ComposedChart data={revData} margin={{ top: 8, right: 12, bottom: 0, left: 0 }} barCategoryGap={2}>
                  <CartesianGrid strokeDasharray="3 3" stroke={T.border} vertical={false} />
                  <XAxis dataKey="label" tick={{ fontSize: 10, fill: T.charcoal }} minTickGap={24} />
                  <YAxis tickFormatter={v => fmtK(v)} tick={{ fontSize: 10, fill: T.charcoal }} width={52} />
                  <Tooltip content={<ChartTip />} cursor={{ fill: 'rgba(27,58,92,0.05)' }} />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                  <Bar dataKey="actual" name="Last 12 months (ledger)" stackId="rev" fill="#A9A49B" radius={[3, 3, 0, 0]} />
                  <Bar dataKey="projected" name="Projected" stackId="rev" fill={T.steel} radius={[3, 3, 0, 0]} />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>

        {/* Month by month */}
        {proj && (
          <div style={{ ...panel, marginTop: 16 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
              <div style={{ ...panelLabel, marginBottom: 0 }}>Month by month</div>
              <div className="pj-controls" style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                {proj.years.map(y => (
                  <button key={y.yr} onClick={() => setView(y.yr)} style={view === y.yr ? tabOn : tabOff}>Year {y.yr + 1}</button>
                ))}
                <button onClick={() => setView('all')} style={view === 'all' ? tabOn : tabOff}>By year</button>
              </div>
            </div>
            {(() => {
              const lo = proj.bankMin, floor = Number(owner.cashFloor) || 0
              const firstShort = proj.rows.find(r => r.bank < 0)
              const drawsTxt = inputs.drawsNow === inputs.drawsAfter ? `${fmt(inputs.drawsNow)}/month` : `${fmt(inputs.drawsNow)}/month, then ${fmt(inputs.drawsAfter)}`
              const [color, text] = firstShort
                ? [T.danger, <>There isn’t enough cash for the owner’s draws of {drawsTxt}: starting from {fmt(proj.startBank)}, the bank runs out in <strong>{fmtPeriod(firstShort.ym)}</strong> and is {fmt(-lo.amount)} short at its lowest ({fmtPeriod(lo.ym)}).</>]
                : lo.amount < floor
                  ? [AMBER, <>The draws of {drawsTxt} are covered, but the bank dips to <strong>{fmt(lo.amount)}</strong> in {fmtPeriod(lo.ym)} — below the {fmt(floor)} you want to keep.</>]
                  : [T.success, <>The draws of {drawsTxt} are covered in every month: starting from {fmt(proj.startBank)}, the bank never ends a month below <strong>{fmt(lo.amount)}</strong> ({fmtPeriod(lo.ym)}).</>]
              const leadSum = k => proj.lead.reduce((s, r) => s + r[k], 0)
              // Only what is left of the loan after the payoffs reaches the bank.
              const payoffs = loan ? [[loan.taxes, 'back taxes'], [loan.cards, 'the credit card'], [loan.accountant, 'the accountant'], [loan.fee, 'the loan fee']].filter(([v]) => v > 0) : []
              const payoffNote = loan && <>the {fmt(Number(loanSc.amount))} loan less {payoffs.map(([v, what], i) => <span key={what}>{i ? ', ' : ''}{fmt(v)} for {what}</span>)}, all paid at closing</>
              return (
                <p style={{ fontSize: 11.5, color, margin: '0 0 10px', lineHeight: 1.6 }}>
                  {text}
                  {proj.lead.length > 0 && (
                    <span style={{ color: '#6b7280' }}>
                      {' '}The {fmt(proj.startBank)} opening balance for {fmtPeriod(proj.rows[0].ym)} is the {fmt(proj.openingCash)} in the bank
                      as {fmtPeriod(proj.lead[0].ym)} begins, {leadSum('cashLeft') < 0 ? 'less' : 'plus'} {fmt(Math.abs(leadSum('cashLeft')))} projected
                      for {fmtYm(proj.lead[0].ym)}–{fmtYm(proj.lead[proj.lead.length - 1].ym)}
                      {leadSum('proceeds') ? <>, plus {fmt(leadSum('proceeds'))} of loan proceeds — {payoffNote}</> : null}.
                    </span>
                  )}
                </p>
              )
            })()}
            {(() => {
              const yearView = view === 'all'
              const cols = yearView ? proj.years : proj.rows.filter(r => r.yr === (proj.years[view] ? view : 0))
              const total = yearView ? null : proj.years[proj.years[view] ? view : 0]
              const colLabel = c => yearView ? `Year ${c.yr + 1}` : fmtYm(c.ym)
              const se = proj.stepEffect
              const floor = Number(owner.cashFloor) || 0
              const cover = Number(owner.dscrTarget) || 1
              const st = proj.statement, lab = proj.labor
              const sumOf = names => c => names.reduce((s, n) => s + (c.lines[n] ?? 0), 0)
              const acctLine = (name, indent) => ({ k: `l-${name}`, label: name, indent, val: c => c.lines[name] })
              // One statement section: heading, its accounts, its total.
              const section = (title, names, { extra = [], fallback = null, tip = null } = {}) => {
                const rowsIn = names.length ? names.map(n => acctLine(n, 16)) : fallback ? [fallback] : []
                if (!rowsIn.length && !extra.length) return []
                const keys = extra.map(x => x.k)
                return [
                  { head: title, k: `h-${title}` },
                  ...rowsIn, ...extra,
                  { k: `t-${title}`, label: `Total ${title}`, bold: true, rule: true, tip,
                    val: c => (names.length ? sumOf(names)(c) : fallback ? c[fallback.k] : 0) + keys.reduce((s, k) => s + c[k], 0) },
                ]
              }
              const opexLine = (d, indent) => ({
                ...acctLine(d.name, indent), hl: d.role === 'wages' || d.role === 'tax',
                tip: d.role === 'wages' ? `His gross pay through payroll — ${fmt(owner.ownerPayProposed)}/month until the step-up, ${fmt(target)} after.`
                  : d.role === 'tax' ? `The shop’s ${Number(owner.payrollTaxPct)}% payroll tax on the owner’s pay.`
                  : d.role === 'staff' ? `Everyone on payroll but the owner. The ledger’s Payroll & Wages (${fmt(lab.wagesAvg)}/month) and Payroll Taxes (${fmt(lab.taxesAvg)}/month) averaged ${fmt(lab.wagesAvg + lab.taxesAvg)} together over the last twelve months; the owner’s ${fmt(owner.ownerPayCurrent)} with its payroll tax is ${fmt(lab.ownerCost)} of that, and the other ${fmt(lab.staffAvg)} is the part-time staff. It carries on and rises with expenses. The two accounts are shown together because the ledger books net paychecks in one and all the withholding in the other.`
                  : null,
              })
              const lines = [
                ...section('Revenue', st.revenue),
                ...section('Deductions to Income', st.deductions),
                { k: 'netRev',      label: 'NET REVENUE', computed: true },
                ...section('Cost of Goods Sold', st.cogs, { fallback: { k: 'cogs', label: 'Cost of goods', indent: 16 } }),
                { k: 'grossProfit', label: 'GROSS PROFIT', computed: true },
                { head: 'Operating Expenses', k: 'h-opex' },
                ...st.opex.flatMap(en => en.kind === 'row' ? [opexLine(en, 16)] : [
                  { head: en.name, k: `g-${en.name}`, sub: true },
                  ...en.children.map(ch => opexLine(ch, 30)),
                  { k: `gt-${en.name}`, label: `Total ${en.name}`, indent: 16, bold: true, val: sumOf(en.children.map(ch => ch.name)),
                    hl: en.children.some(ch => ch.role === 'wages' || ch.role === 'tax') },
                ]),
                { k: 'opexTotal',   label: 'Total Operating Expenses', bold: true, rule: true, hl: true },
                { k: 'opIncome',    label: 'OPERATING INCOME', computed: true, hl: true },
                ...section('Non-Operating Income', st.otherIncome),
                ...section('Non-Operating Expenses', st.otherExpense, {
                  extra: loanActive ? [{ k: 'interest', label: 'Interest — term loan', indent: 16, tip: 'The interest part of the term loan’s payment. The principal part is in the cash section below.' }] : [],
                  tip: 'The ledger’s non-operating accounts carry on at their last-twelve-month average, rising with expenses. Card interest is kept even though the loan pays the card off at closing — drop it by hand if the card stays at zero.',
                }),
                { k: 'netIncome',   label: 'NET INCOME', computed: true, net: true, hl: true, tip: 'Before income tax.' },
                { head: 'Cash', k: 'h-cash' },
                { k: 'principal',   label: 'Loan principal', neg: true, hide: !loanActive, tip: 'The part of the loan payment that isn’t interest. Interest is already in net income.' },
                { k: 'balloon',     label: 'Loan balloon', neg: true, hide: !loanActive || !proj.rows.some(r => r.balloon) },
                { k: 'cashBeforeDraws', label: 'Cash before owner draws', bold: true, rule: true, hl: true, tip: 'What the month leaves to pay the owner’s draws from, after his payroll and the loan payment.' },
                { k: 'draws',       label: 'Owner draws', neg: true, hl: !!se?.draws, tip: 'Car, insurance, gas — out of cash, not an expense, no payroll tax.' },
                { k: 'cashLeft',    label: 'Cash left over', bold: true, rule: true, hl: true, tip: 'Before income tax and before any inventory build-up growth needs. Negative means the month’s draws came out of the bank balance.' },
                { k: 'proceeds',    label: 'Loan proceeds to the bank', hide: !proj.rows.some(r => r.proceeds), tip: loan ? `What is left of the ${fmt(Number(loanSc.amount))} loan after the payoffs at closing: ${fmt(loan.taxes)} of back taxes, ${fmt(loan.cards)} to the credit card, ${fmt(loan.accountant)} to the accountant and the ${fmt(loan.fee)} fee.` : null },
                { k: 'bank',        label: yearView ? 'Bank balance, end of year' : 'Bank balance, end of month', bold: true, rule: true, hl: true, level: true,
                  tip: `Starts from ${fmt(proj.startBank)} as ${fmtPeriod(proj.rows[0].ym)} begins and adds what each month leaves. Red below zero${floor ? `, amber below the ${fmt(floor)} you want to keep` : ''}.` },
                { k: 'bankMin',     label: 'Lowest bank balance in the year', hide: !yearView, level: true, val: c => c.bankMin.amount },
                { k: 'dscr',        label: 'Loan coverage (DSCR)', bold: true, rule: true, hl: true, ratio: true, hide: !loanActive,
                  tip: `Net income with the loan’s interest added back, less owner draws, divided by the loan payment. Single months swing with the season — the year column is the one to judge. Red below 1.00×, amber below the ${cover.toFixed(2)}× target.${se?.dscrBefore != null ? ` Over the twelve months from the step-up it goes from ${se.dscrBefore.toFixed(2)}× to ${se.dscrAfter.toFixed(2)}×.` : ''}` },
                { head: 'The owner', k: 'h-owner' },
                { k: 'ssdi',       label: 'SSDI check', muted: true, rule: true, hide: !ssdi, tip: 'His benefit, paid until the step-up. Not shop money — shown so the total below is everything he receives.' },
                { k: 'toOwner',     label: ssdi ? 'To the owner (payroll + draws + SSDI)' : 'To the owner (payroll + draws)', muted: true, rule: !ssdi, tip: ssdiOn ? 'Gross payroll, draws and any SSDI check — everything that reaches him. SSDI looks at the payroll part.' : 'Gross payroll plus draws — everything that reaches him.' },
                { k: 'capacity',    label: yearView ? 'Pay it can carry (avg / mo)' : 'Pay it can carry', muted: true, tip: 'The most gross owner pay this month could carry, payroll tax and loan coverage included.' },
              ].filter(l => !l.hide).map(l => l.computed ? { ...l, bold: true, rule: true } : l)
              const get = (c, l) => l.val ? l.val(c) : c[l.k]
              const cell = (key, v, l, extra = {}) => {
                const val = l.neg ? -v : v
                const color = l.ratio ? (v == null ? '#9ca3af' : v < 1 ? T.danger : v < cover ? AMBER : T.navy)
                  : l.level ? (v < 0 ? T.danger : v < floor ? AMBER : l.bold ? T.navy : T.charcoal)
                  : val < 0 && (l.bold || l.muted) ? T.danger : l.muted ? '#6b7280' : l.bold ? T.navy : T.charcoal
                return (
                  <td key={key} style={{ ...tCell, fontWeight: l.bold ? 600 : 400, color, ...extra }}>
                    {l.ratio ? (v == null ? '—' : `${v.toFixed(2)}×`)
                      : v ? (val < 0 ? `(${fmt(-val).slice(1)})` : fmt(val).slice(1)) : '—'}
                  </td>
                )
              }
              const span = cols.length + 1 + (total ? 1 : 0)
              return (
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ borderCollapse: 'collapse', fontSize: 11.5, tableLayout: 'fixed', width: gridWidth(cols.length, yearView, !!total) }}>
                    {gridCols(cols.length, yearView, !!total)}
                    <thead>
                      <tr>
                        <th style={{ ...tHead, textAlign: 'left', position: 'sticky', left: 0, background: T.card }}>{yearView ? '' : `${fmtYm(cols[0].ym)}–${fmtYm(cols[cols.length - 1].ym)}`}</th>
                        {cols.map(c => (
                          <th key={yearView ? c.yr : c.ym} style={{ ...tHead, color: !yearView && c.ownerPay === target && target > 0 ? T.navy : T.gold }}>{colLabel(c)}</th>
                        ))}
                        {total && <th style={{ ...tHead, borderLeft: `1px solid ${T.border}` }}>Year</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {lines.map(l => l.head ? (
                        <tr key={l.k} style={{ borderTop: l.sub ? '1px solid #F0EEE9' : `1px solid ${T.border}` }}>
                          <td colSpan={span} style={l.sub
                            ? { ...tName, paddingLeft: 16, fontWeight: 600, color: T.charcoal }
                            : { ...tName, paddingTop: 9, fontSize: 9.5, fontWeight: 700, color: T.gold, textTransform: 'uppercase', letterSpacing: '.06em' }}>
                            <span style={{ position: 'sticky', left: l.sub ? 16 : 0 }}>{l.head}</span>
                          </td>
                        </tr>
                      ) : (
                        <tr key={l.k} style={{ borderTop: l.rule ? `1px solid ${T.border}` : '1px solid #F0EEE9', borderBottom: l.net ? `2px solid ${T.navy}` : undefined, background: l.computed ? T.page : undefined }}>
                          <td style={{ ...tName, whiteSpace: 'normal', minWidth: 190, maxWidth: 250, paddingLeft: l.indent ?? 0, fontWeight: l.bold ? (l.computed ? 700 : 600) : 400, color: l.bold ? T.navy : l.muted ? '#6b7280' : T.charcoal, position: 'sticky', left: 0, background: l.computed ? T.page : T.card }}>
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>{l.label}{l.tip && <InfoTip title={l.label}>{l.tip}</InfoTip>}</span>
                          </td>
                          {cols.map(c => cell(yearView ? c.yr : c.ym, get(c, l), l, l.hl && c.stepped ? { background: HILITE } : {}))}
                          {total && cell('total', get(total, l), l, { borderLeft: `1px solid ${T.border}`, fontWeight: 600 })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            })()}
            {(() => {
              // The balance sheet, on the same columns as the table above.
              const yearView = view === 'all'
              const yi = proj.years[view] ? view : 0
              const bs = buildProjectedBalanceSheet(proj, base, {
                ledger, loan: loanActive ? loan : null,
                columns: yearView ? proj.years.map(y => y.to) : proj.rows.filter(r => r.yr === yi).map(r => r.ym),
              })
              if (!bs) return null
              const floor = Number(owner.cashFloor) || 0
              const notes = {
                cash: 'The bank balance from the table above.',
                card: 'Paid off from the loan at closing, and assumed to be cleared each month after that.',
                salesTax: 'The balance owed to the state, paid from the loan at closing. After that, sales tax is assumed to be sent in as it is collected.',
                accountant: 'The accountant’s bill, paid from the loan at closing.',
                loanCurrent: 'The loan principal that falls due in the twelve months after each month end.',
                loanLong: 'The loan principal that falls due more than twelve months out.',
              }
              const num = (key, v, extra = {}) => (
                <td key={key} style={{ ...tCell, color: v < 0 ? T.danger : T.charcoal, ...extra }}>
                  {Math.abs(v) < 0.5 ? '—' : v < 0 ? `(${fmt(-v).slice(1)})` : fmt(v).slice(1)}
                </td>
              )
              // The opening (books) column goes last, in the Year column's slot
              // above, so each month sits under the same month of the P&L.
              const reorder = values => [...values.slice(1), values[0]]
              const isOpen = i => i === bs.columns.length - 1
              const first = { borderLeft: `1px solid ${T.border}`, color: '#6b7280' }
              const line = (label, values, o = {}) => (
                <tr key={label} style={{ borderTop: o.rule ? `1px solid ${T.border}` : '1px solid #F0EEE9', background: o.computed ? T.page : undefined }}>
                  <td style={{ ...tName, whiteSpace: 'normal', minWidth: 190, maxWidth: 250, paddingLeft: o.indent ?? 0, fontWeight: o.bold ? (o.computed ? 700 : 600) : 400, color: o.bold ? T.navy : T.charcoal, position: 'sticky', left: 0, background: o.computed ? T.page : T.card }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>{label}{o.tip && <InfoTip title={label}>{o.tip}</InfoTip>}</span>
                  </td>
                  {reorder(values).map((v, i) => o.ratio
                    ? <td key={i} style={{ ...tCell, ...(isOpen(i) ? first : {}), fontWeight: 600, color: v == null ? '#9ca3af' : v < 1 ? T.danger : T.navy }}>{v == null ? '—' : `${v.toFixed(2)}×`}</td>
                    : num(i, v, { ...(isOpen(i) ? first : {}), ...(o.bold ? { fontWeight: 600, color: v < 0 ? T.danger : isOpen(i) ? '#6b7280' : T.navy } : {}), ...(o.cash && !isOpen(i) && v < floor ? { color: v < 0 ? T.danger : AMBER } : {}) }))}
                </tr>
              )
              const head = title => (
                <tr key={`h-${title}`} style={{ borderTop: `1px solid ${T.border}` }}>
                  <td colSpan={bs.columns.length + 1} style={{ ...tName, paddingTop: 9, fontSize: 9.5, fontWeight: 700, color: T.gold, textTransform: 'uppercase', letterSpacing: '.06em' }}>
                    <span style={{ position: 'sticky', left: 0 }}>{title}</span>
                  </td>
                </tr>
              )
              const sec = key => bs.sections.find(s => s.key === key)
              const block = key => {
                const s = sec(key)
                if (!s.rows.length) return []
                return [
                  head(s.title),
                  ...s.rows.map(r => line(r.name, r.values, { indent: 16, tip: notes[r.note], cash: r.note === 'cash' })),
                  line(`Total ${s.title}`, s.totals, { bold: true, rule: true }),
                ]
              }
              return (
                <div style={{ marginTop: 22 }}>
                  <div style={{ ...panelLabel, display: 'flex', alignItems: 'center', gap: 5 }}>
                    Balance sheet · {yearView ? 'year ends' : 'month ends'}
                    <InfoTip title="Projected balance sheet">
                      Opens with the ledger’s balances at the end of {fmtPeriod(base.endYm)} (the grey column) and rolls forward with the projection.
                      Cash is the bank balance above. What the loan pays off at closing — the state, the credit card, the accountant — is carried
                      at the payoff figures from the Term Loan Planner and drops to zero once the loan closes. The term loan is split into the
                      principal due within twelve months (current) and the rest (long-term). Inventory and anything else the projection doesn’t
                      model stay at their ledger balances. Equity is assets less liabilities: it moves with net income less owner draws.
                    </InfoTip>
                  </div>
                  <div style={{ overflowX: 'auto' }}>
                    <table style={{ borderCollapse: 'collapse', fontSize: 11.5, tableLayout: 'fixed', width: gridWidth(bs.columns.length - 1, yearView, true) }}>
                      {gridCols(bs.columns.length - 1, yearView, true)}
                      <thead>
                        <tr>
                          <th style={{ ...tHead, textAlign: 'left', position: 'sticky', left: 0, background: T.card }}>As of the end of</th>
                          {reorder(bs.columns).map((ym, i) => (
                            <th key={ym} style={{ ...tHead, whiteSpace: 'normal', ...(isOpen(i) ? first : {}) }}>{isOpen(i) ? `${fmtYm(ym)} books` : yearView ? `Year ${i + 1}` : fmtYm(ym)}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {block('currentAssets')}
                        {block('nonCurrentAssets')}
                        {line('TOTAL ASSETS', bs.totalAssets, { bold: true, rule: true, computed: true })}
                        {block('currentLiabilities')}
                        {block('longTermLiabilities')}
                        {line('TOTAL LIABILITIES', bs.totalLiabilities, { bold: true, rule: true, computed: true })}
                        {head('Equity')}
                        {line('Owner’s equity', bs.equity, { indent: 16, tip: 'Total assets less total liabilities. It rises with net income and falls with owner draws and the loan fee.' })}
                        {line('TOTAL LIABILITIES & EQUITY', bs.totalAssets, { bold: true, rule: true, computed: true })}
                        {line('Working capital', bs.workingCapital, { rule: true, tip: 'Current assets less current liabilities.' })}
                        {line('Current ratio', bs.currentRatio, { ratio: true, tip: 'Current assets divided by current liabilities.' })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )
            })()}
            <p style={{ fontSize: 10.5, color: '#9ca3af', margin: '8px 0 0', lineHeight: 1.5 }}>
              Laid out like the P&amp;L statement: expense sections show money spent as positive figures, the computed lines are signed, and the cash section shows money going out in parentheses.
              The owner’s gross pay and the {Number(owner.payrollTaxPct)}% employer tax on it have their own lines under Labor, beside the part-time staff; draws come on top, out of cash. Months in navy headings pay the
              {' '}{fmt(target)} target, and the shaded figures are the ones the step-up moves. In the year column the bank balance is the year’s last. Income tax is left out, and so is the cash growth ties up: more sales means more
              inventory on the shelf, bought before it sells. The year column for “Pay it can carry” is the year’s monthly average.
            </p>
          </div>
        )}
      </div>
    </div>
  )
}

const card       = { flex: '1 1 170px', minWidth: 170, background: T.card, border: `1px solid ${T.border}`, borderRadius: 7, padding: '11px 14px' }
const cardLabel  = { fontSize: 9.5, fontWeight: 700, color: T.gold, textTransform: 'uppercase', letterSpacing: '.06em', marginBottom: 5 }
const cardBig    = { fontSize: 21, fontWeight: 600, color: T.navy, lineHeight: 1.1 }
const cardSub    = { fontSize: 10.5, color: 'rgba(74,74,74,0.65)', marginTop: 4, lineHeight: 1.45 }
const panel      = { background: T.card, border: `1px solid ${T.border}`, borderRadius: 7, padding: '13px 16px' }
const panelLabel = { fontSize: 9.5, fontWeight: 700, color: T.gold, textTransform: 'uppercase', letterSpacing: '.06em', marginBottom: 9 }
const inputRow   = { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '5px 0', borderBottom: '1px solid #F0EEE9', gap: 8 }
const inputLabel = { fontSize: 12, color: T.charcoal, display: 'inline-flex', alignItems: 'center', gap: 5 }
const tHead      = { padding: '4px 0 4px 12px', textAlign: 'right', fontSize: 9.5, fontWeight: 700, color: T.gold, textTransform: 'uppercase', letterSpacing: '.04em', whiteSpace: 'nowrap' }
const tName      = { padding: '4px 10px 4px 0', whiteSpace: 'nowrap' }
const tCell      = { padding: '4px 0 4px 12px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }
const btnSec     = { padding: '5px 12px', background: '#fff', color: T.charcoal, border: `1px solid ${T.border}`, borderRadius: 5, fontSize: 10.5, fontWeight: 500, cursor: 'pointer', whiteSpace: 'nowrap' }
const tabOn      = { ...btnSec, background: T.navy, color: '#fff', borderColor: T.navy }
const tabOff     = btnSec
