'use client'

import { useState } from 'react'

type Monthly = { year: number; month: number; ai_search_volume: number }
type Result = {
  keyword: string
  ai_search_volume: number | null
  trend: string | null
  trend_pct: number | null
  monthly?: Monthly[]
  intent: string | null
  sources?: string[]
  is_question: boolean
}

const SOURCE_BADGE: Record<string, { label: string; title: string; bg: string; color: string }> = {
  paa:          { label: 'PAA', title: 'From Google "People Also Ask"', bg: '#e0f2fe', color: '#0369a1' },
  google:       { label: 'Google KW Suggestion', title: 'From Google Keyword Suggestions', bg: '#ede9fe', color: '#6d28d9' },
  autocomplete: { label: 'Autocomplete', title: 'From Google Autocomplete', bg: '#dcfce7', color: '#15803d' },
}
type RunResp = { results: Result[]; cost: number; balance: number; low_balance: boolean }

const inp = 'w-full h-9 border border-gray-200 rounded-md px-3 text-sm text-gray-800 outline-none focus:ring-1 focus:ring-gray-400 bg-white placeholder-gray-300'
const btnDark = 'text-sm px-4 h-9 rounded-md bg-zinc-900 text-white font-medium disabled:opacity-40'
const btnLight = 'text-sm px-3 h-9 rounded-md border border-gray-300 bg-white text-gray-700 font-medium disabled:opacity-40'

const INTENT_STYLE: Record<string, { bg: string; text: string }> = {
  informational: { bg: '#eff6ff', text: '#1d4ed8' },
  commercial:    { bg: '#f0fdf4', text: '#15803d' },
  transactional: { bg: '#fef3c7', text: '#b45309' },
  local:         { bg: '#fdf4ff', text: '#a21caf' },
  navigational:  { bg: '#f1f5f9', text: '#475569' },
}

async function postJson(url: string, body: any) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const json = await res.json()
  if (!res.ok) { const e: any = new Error(json.error || `Request failed (${res.status})`); e.data = json; throw e }
  return json
}

// Mini line graph of AI search volume over the available months, colored by
// trend direction, with an endpoint dot and the % change beside it.
function Sparkline({ monthly, trend, pct }: { monthly?: Monthly[]; trend: string | null; pct: number | null }) {
  if (!monthly || monthly.length < 2) return <span style={{ color: '#cbd5e1', fontSize: 11 }}>—</span>
  const pts = [...monthly].sort((a, b) => (a.year - b.year) || (a.month - b.month)).map(m => m.ai_search_volume ?? 0)
  const w = 76, h = 26, pad = 3
  const max = Math.max(...pts), min = Math.min(...pts)
  const range = max - min || 1
  const step = (w - pad * 2) / (pts.length - 1)
  const coords = pts.map((v, i) => [pad + i * step, h - pad - ((v - min) / range) * (h - pad * 2)] as [number, number])
  const d = coords.map((c, i) => `${i ? 'L' : 'M'}${c[0].toFixed(1)} ${c[1].toFixed(1)}`).join(' ')
  const color = trend === 'rising' ? '#16a34a' : trend === 'falling' ? '#dc2626' : '#94a3b8'
  const last = coords[coords.length - 1]
  const title = pct != null ? `${pct > 0 ? '+' : ''}${pct}% over ${pts.length} months` : ''
  return (
    <span title={title} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
      <svg width={w} height={h} style={{ display: 'block', overflow: 'visible' }}>
        <path d={d} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
        <circle cx={last[0]} cy={last[1]} r={2} fill={color} />
      </svg>
      {pct != null && <span style={{ color, fontSize: 10, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{pct > 0 ? '+' : ''}{pct}%</span>}
    </span>
  )
}

export default function AiKeywordResearchPage() {
  const [seed, setSeed] = useState('')
  const [loading, setLoading] = useState(false)
  const [result, setResult] = useState<RunResp | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [popup, setPopup] = useState<{ title: string; body: string } | null>(null)

  async function run() {
    if (!seed.trim()) return
    setLoading(true); setError(null); setResult(null)
    try {
      const r: RunResp = await postJson('/api/ai-keyword-research/run', { seed: seed.trim() })
      setResult(r)
    } catch (e: any) {
      if (e.data?.low_balance) {
        setPopup({ title: '⚠ DataForSEO balance too low', body: e.message + ' Add funds at app.dataforseo.com, then run again.' })
      } else {
        setError(e.message)
      }
    }
    setLoading(false)
  }

  const rows = result?.results ?? []

  function exportCsv() {
    const headers = ['Keyword', 'AI Search Volume', 'Trend', 'Trend %', 'Intent', 'Is Question']
    const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`
    const lines = [headers.map(esc).join(',')]
    rows.forEach(r => lines.push([r.keyword, r.ai_search_volume, r.trend, r.trend_pct, r.intent, r.is_question].map(esc).join(',')))
    const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url; a.download = `ai-keywords-${seed.trim().replace(/\s+/g, '-')}-${new Date().toISOString().slice(0, 10)}.csv`
    a.click(); URL.revokeObjectURL(url)
  }

  return (
    <div style={{ padding: '32px 24px', maxWidth: 1100, margin: '0 auto' }}>
      <h1 style={{ fontSize: 18, fontWeight: 600, color: '#18181b', marginBottom: 4 }}>AI Keyword Research</h1>
      <p style={{ fontSize: 12, color: '#71717a', marginBottom: 24 }}>
        Enter a seed keyword to pull <b>real question keywords people search on Google</b>, ranked by <b>AI search volume</b> — how often each is asked inside ChatGPT and other LLMs. Great for planning AEO blog content. Nothing is saved; export to CSV to keep results.
      </p>

      {/* Input bar */}
      <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 12, padding: 18, marginBottom: 16 }}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <div style={{ flex: 1, minWidth: 240 }}>
            <label style={{ fontSize: 11, color: '#71717a', display: 'block', marginBottom: 4 }}>Seed keyword</label>
            <input className={inp} placeholder="e.g. roof repair, personal injury lawyer…" value={seed}
              onChange={e => setSeed(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') run() }} />
          </div>
          <button className={btnDark} onClick={run} disabled={!seed.trim() || loading}>
            {loading ? 'Researching…' : '✨ Research'}
          </button>
        </div>
        {loading && <div style={{ fontSize: 12, color: '#2563eb', marginTop: 10 }}>Generating candidate questions, then fetching AI search volume — about 5–10 seconds…</div>}
      </div>

      {error && <div style={{ fontSize: 13, color: '#dc2626', background: '#fef2f2', padding: '10px 14px', borderRadius: 8, marginBottom: 16 }}>{error}</div>}

      {/* Results */}
      {result && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 13, color: '#52525b' }}><b>{rows.length}</b> questions from Google</span>
            {result.cost > 0 && <span style={{ fontSize: 11, color: '#94a3b8' }}>run cost ${result.cost.toFixed(4)} · balance ${result.balance.toFixed(2)}</span>}
            <button className={btnLight} onClick={exportCsv} disabled={rows.length === 0} style={{ marginLeft: 'auto' }}>⬇ Export to CSV</button>
          </div>

          <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 12, overflow: 'hidden' }}>
            <table style={{ width: '100%', fontSize: 13, borderCollapse: 'collapse', color: '#18181b' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid #e2e8f0', color: '#71717a', textAlign: 'left', fontSize: 11 }}>
                  <th style={{ padding: '10px 16px' }}>Keyword / Question</th>
                  <th style={{ padding: '10px 12px', width: 130, textAlign: 'right' }}>AI Search Volume</th>
                  <th style={{ padding: '10px 12px', width: 130 }}>AI Volume Trend</th>
                  <th style={{ padding: '10px 12px', width: 120 }}>Intent</th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 ? (
                  <tr><td colSpan={4} style={{ padding: 20, color: '#94a3b8' }}>No question keywords found on Google for this seed. Try a broader seed.</td></tr>
                ) : rows.map((r, i) => (
                  <tr key={i} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '9px 16px' }}>
                      {r.keyword}
                      {(r.sources ?? []).map(src => {
                        const b = SOURCE_BADGE[src]
                        if (!b) return null
                        return <span key={src} title={b.title} style={{ marginLeft: 6, fontSize: 9, fontWeight: 600, color: b.color, background: b.bg, borderRadius: 99, padding: '1px 6px', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>{b.label}</span>
                      })}
                    </td>
                    <td style={{ padding: '9px 12px', textAlign: 'right', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
                      {r.ai_search_volume != null ? r.ai_search_volume.toLocaleString() : <span style={{ color: '#cbd5e1' }}>—</span>}
                    </td>
                    <td style={{ padding: '9px 12px' }}><Sparkline monthly={r.monthly} trend={r.trend} pct={r.trend_pct} /></td>
                    <td style={{ padding: '9px 12px' }}>
                      {r.intent
                        ? <span style={{ fontSize: 10, fontWeight: 500, padding: '2px 8px', borderRadius: 99, ...(INTENT_STYLE[r.intent] || INTENT_STYLE.informational) }}>{r.intent}</span>
                        : <span style={{ color: '#cbd5e1', fontSize: 11 }}>—</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div style={{ marginTop: 14 }}>
            <button className={btnLight} onClick={() => { setResult(null); setError(null) }}>← New search</button>
          </div>
        </>
      )}

      {popup && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(24,24,27,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100 }}>
          <div style={{ background: '#fff', borderRadius: 12, padding: '22px 24px', width: 440, maxWidth: 'calc(100vw - 48px)', boxShadow: '0 20px 50px rgba(0,0,0,0.2)' }}>
            <div style={{ fontSize: 15, fontWeight: 600, color: '#b45309', marginBottom: 10 }}>{popup.title}</div>
            <div style={{ fontSize: 13, color: '#52525b', lineHeight: 1.6, marginBottom: 18 }}>{popup.body}</div>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button onClick={() => setPopup(null)} className={btnDark}>Got it</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
