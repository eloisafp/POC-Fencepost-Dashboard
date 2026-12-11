'use client'

import { useState, useEffect, useRef } from 'react'
import { supabase } from '../lib/supabase'

type MasterClient = { id: number; client_name: string; website_url: string | null; niche: string | null }
type Thread = {
  url: string
  title: string | null
  subreddit: string | null
  snippet: string | null
  content?: string | null
  source: string
  ranks_in_google: boolean
  google_position: number | null
  matched_phrase: string | null
  score?: number
}
type Subreddit = { name: string; count: number }
type RunResult = {
  run_id: number
  threads_count: number
  threads: Thread[]
  subreddits: Subreddit[]
  warnings: string[]
  google_limit_hit: boolean
  ahrefs_floor_hit: boolean
  ahrefs_cap_hit: boolean
  google_queries_used: number
  ahrefs_units_used: number
}

const inp = 'w-full h-9 border border-gray-200 rounded-md px-3 text-sm text-gray-800 outline-none focus:ring-1 focus:ring-gray-400 bg-white placeholder-gray-300'
const btnDark = 'text-sm px-4 h-9 rounded-md bg-zinc-900 text-white font-medium disabled:opacity-40'
const btnLight = 'text-sm px-4 h-9 rounded-md border border-gray-300 bg-white text-gray-700 font-medium disabled:opacity-40'

async function postJson(url: string, body: any) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const json = await res.json()
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`)
  return json
}

function ClientDropdown({ clients, value, onChange }: {
  clients: MasterClient[]; value: MasterClient | null; onChange: (c: MasterClient) => void
}) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => { setQ(value?.client_name || '') }, [value])
  useEffect(() => {
    function h(e: MouseEvent) { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [])
  const filtered = q.trim() ? clients.filter(c => c.client_name.toLowerCase().includes(q.toLowerCase())) : clients
  return (
    <div ref={ref} style={{ position: 'relative', width: 300 }}>
      <input className={inp} placeholder="Search clients..." value={q}
        onChange={e => { setQ(e.target.value); setOpen(true) }} onFocus={() => setOpen(true)} />
      {open && filtered.length > 0 && (
        <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 50, background: '#fff', border: '1px solid #e2e8f0', borderRadius: 6, boxShadow: '0 4px 16px rgba(0,0,0,0.08)', marginTop: 4, maxHeight: 260, overflowY: 'auto' }}>
          {filtered.map(c => (
            <button key={c.id} onMouseDown={e => { e.preventDefault(); onChange(c); setOpen(false) }}
              style={{ display: 'block', width: '100%', textAlign: 'left', padding: '8px 12px', fontSize: 13, color: '#334155', background: 'none', border: 'none', cursor: 'pointer', borderBottom: '1px solid #f1f5f9' }}>
              {c.client_name}{c.niche ? <span style={{ color: '#94a3b8', fontSize: 11 }}> · {c.niche}</span> : null}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export default function AeoAuditorPage() {
  const [clients, setClients] = useState<MasterClient[]>([])
  const [client, setClient] = useState<MasterClient | null>(null)
  const [niche, setNiche] = useState('')
  const [seeds, setSeeds] = useState<string[]>([])
  const [seedsLoading, setSeedsLoading] = useState(false)
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<RunResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [popup, setPopup] = useState<{ title: string; body: string } | null>(null)

  useEffect(() => {
    supabase.from('master_clients').select('id, client_name, website_url, niche').order('client_name')
      .then(({ data }) => { if (data) setClients(data as MasterClient[]) })
  }, [])

  function pickClient(c: MasterClient) {
    setClient(c)
    setNiche(c.niche || '')
    setSeeds([])
    setResult(null)
    setError(null)
  }

  async function generateSeeds() {
    if (!niche.trim()) return
    setSeedsLoading(true); setError(null)
    try {
      const r = await postJson('/api/aeo/seeds', { niche: niche.trim() })
      setSeeds(r.seeds)
    } catch (e: any) { setError(e.message) }
    setSeedsLoading(false)
  }

  const setSeed = (i: number, v: string) => setSeeds(s => s.map((x, idx) => idx === i ? v : x))
  const removeSeed = (i: number) => setSeeds(s => s.filter((_, idx) => idx !== i))
  const addSeed = () => setSeeds(s => [...s, ''])

  async function findThreads() {
    const phrases = seeds.map(s => s.trim()).filter(Boolean)
    if (phrases.length === 0) { setError('Add at least one seed phrase first.'); return }
    setRunning(true); setError(null); setResult(null)
    try {
      const r: RunResult = await postJson('/api/aeo/run', {
        client_id: client?.id ?? null, client_name: client?.client_name ?? null, niche: niche.trim(), seeds: phrases,
      })
      setResult(r)
      // Surface any limit that was hit as a popup
      if (r.google_limit_hit) {
        setPopup({ title: '⚠ Google daily limit reached', body: `The project-wide Google Search cap (70 queries/day) was hit, so some seed phrases were skipped. Ahrefs results are still included. Try the remaining phrases again tomorrow.` })
      } else if (r.ahrefs_floor_hit) {
        setPopup({ title: '⚠ Ahrefs unit floor reached', body: `Ahrefs was skipped because the shared unit pool is below the 80,000 floor (protecting Keyword Research). Google results are still included. Reload Ahrefs credits and re-run.` })
      } else if (r.ahrefs_cap_hit) {
        setPopup({ title: '⚠ Ahrefs per-run limit reached', body: `This run hit the 10,000-unit Ahrefs cap and stopped scanning further phrases. Results so far are shown. If this happens often we can raise the cap.` })
      }
    } catch (e: any) { setError(e.message) }
    setRunning(false)
  }

  const threads = result?.threads ?? []

  return (
    <div style={{ padding: '32px 24px', maxWidth: 1180, margin: '0 auto' }}>
      <h1 style={{ fontSize: 18, fontWeight: 600, color: '#18181b', marginBottom: 4 }}>AEO Auditor — Reddit Discovery</h1>
      <p style={{ fontSize: 12, color: '#71717a', marginBottom: 24 }}>
        Find Reddit threads and subreddits to target for a client&apos;s niche. Discovery only — review and act manually.
      </p>

      {/* Step 1 — niche */}
      <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 12, padding: 18, marginBottom: 16 }}>
        <div style={{ fontSize: 11, fontWeight: 600, color: '#71717a', textTransform: 'uppercase', letterSpacing: '.06em', marginBottom: 10 }}>Step 1 · Client &amp; niche</div>
        <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <div>
            <label style={{ fontSize: 11, color: '#71717a', display: 'block', marginBottom: 4 }}>Client (optional)</label>
            <ClientDropdown clients={clients} value={client} onChange={pickClient} />
          </div>
          <div style={{ flex: 1, minWidth: 220 }}>
            <label style={{ fontSize: 11, color: '#71717a', display: 'block', marginBottom: 4 }}>Niche</label>
            <input className={inp} placeholder="e.g. Plumbing, Residential roofing…" value={niche} onChange={e => setNiche(e.target.value)} />
          </div>
          <button className={btnDark} onClick={generateSeeds} disabled={!niche.trim() || seedsLoading}>
            {seedsLoading ? 'Generating…' : 'Generate seed phrases'}
          </button>
        </div>
      </div>

      {/* Step 2 — editable seeds */}
      {seeds.length > 0 && (
        <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 12, padding: 18, marginBottom: 16 }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: '#71717a', textTransform: 'uppercase', letterSpacing: '.06em', marginBottom: 4 }}>Step 2 · Review seed phrases</div>
          <div style={{ fontSize: 12, color: '#94a3b8', marginBottom: 12 }}>Edit, remove, or add phrases before searching. Each phrase = one Google query.</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {seeds.map((s, i) => (
              <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <input className={inp} value={s} onChange={e => setSeed(i, e.target.value)} placeholder="search phrase…" />
                <button onClick={() => removeSeed(i)} title="Remove"
                  style={{ width: 34, height: 34, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 6, cursor: 'pointer', color: '#dc2626', fontSize: 16 }}>×</button>
              </div>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 10, marginTop: 14, alignItems: 'center', flexWrap: 'wrap' }}>
            <button onClick={addSeed} className={btnLight} style={{ height: 34 }}>+ Add phrase</button>
            <button onClick={findThreads} disabled={running} className={btnDark} style={{ height: 34 }}>
              {running ? 'Searching Reddit…' : '🔍 Find Reddit threads'}
            </button>
            {running && <span style={{ fontSize: 12, color: '#2563eb' }}>Checking Ahrefs SERPs + Google, fetching threads — up to a minute…</span>}
          </div>
        </div>
      )}

      {error && <div style={{ fontSize: 13, color: '#dc2626', background: '#fef2f2', padding: '10px 14px', borderRadius: 8, marginBottom: 16 }}>{error}</div>}

      {/* Results */}
      {result && (
        <>
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 12, color: '#52525b', marginBottom: 14 }}>
            <span><b>{result.threads_count}</b> threads found</span>
            <span><b>{result.subreddits.length}</b> subreddits</span>
            <span>Google queries used: <b>{result.google_queries_used}</b></span>
            <span>Ahrefs units used: <b>{result.ahrefs_units_used.toLocaleString()}</b></span>
          </div>

          {result.warnings.length > 0 && (
            <div style={{ fontSize: 12, color: '#92400e', background: '#fffbeb', border: '1px solid #fde68a', padding: '8px 12px', borderRadius: 8, marginBottom: 16 }}>
              {result.warnings.map((w, i) => <div key={i}>• {w}</div>)}
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 260px', gap: 16, alignItems: 'start' }}>
            {/* Threads */}
            <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 12, overflow: 'hidden' }}>
              <div style={{ padding: '12px 16px', borderBottom: '1px solid #f1f5f9', fontSize: 13, fontWeight: 600, color: '#18181b' }}>Suggested threads</div>
              {threads.length === 0 ? (
                <div style={{ padding: 20, fontSize: 13, color: '#94a3b8' }}>No Reddit threads found for these phrases.</div>
              ) : (
                <div>
                  {threads.map((t, i) => (
                    <div key={i} style={{ padding: '12px 16px', borderBottom: '1px solid #f1f5f9', display: 'flex', gap: 12 }}>
                      <div style={{ flexShrink: 0, width: 34, textAlign: 'center' }}>
                        <div style={{ fontSize: 13, fontWeight: 700, color: '#0d9488' }}>{Math.round(t.score ?? 0)}</div>
                        <div style={{ fontSize: 9, color: '#cbd5e1' }}>score</div>
                      </div>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <a href={t.url} target="_blank" rel="noopener noreferrer" style={{ fontSize: 13, color: '#2563eb', fontWeight: 500, textDecoration: 'none' }}>
                          {t.title || t.url}
                        </a>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: '4px 0' }}>
                          {t.subreddit && <span style={{ fontSize: 11, color: '#ea580c', fontWeight: 500 }}>r/{t.subreddit}</span>}
                          {t.ranks_in_google && (
                            <span style={{ fontSize: 10, fontWeight: 600, color: '#15803d', background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: 99, padding: '1px 7px' }}>
                              Ranks #{t.google_position} in Google
                            </span>
                          )}
                          <span style={{ fontSize: 10, color: '#94a3b8' }}>via {t.source}</span>
                        </div>
                        {(t.snippet || t.content) && (
                          <div style={{ fontSize: 12, color: '#64748b', lineHeight: 1.5, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                            {t.snippet || t.content}
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Subreddits */}
            <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 12, overflow: 'hidden' }}>
              <div style={{ padding: '12px 16px', borderBottom: '1px solid #f1f5f9', fontSize: 13, fontWeight: 600, color: '#18181b' }}>Suggested subreddits</div>
              {result.subreddits.length === 0 ? (
                <div style={{ padding: 20, fontSize: 13, color: '#94a3b8' }}>None yet.</div>
              ) : result.subreddits.map(s => (
                <a key={s.name} href={`https://www.reddit.com/r/${s.name}/`} target="_blank" rel="noopener noreferrer"
                  style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '9px 16px', borderBottom: '1px solid #f1f5f9', textDecoration: 'none' }}>
                  <span style={{ fontSize: 13, color: '#ea580c', fontWeight: 500 }}>r/{s.name}</span>
                  <span style={{ fontSize: 11, color: '#94a3b8' }}>{s.count} thread{s.count === 1 ? '' : 's'}</span>
                </a>
              ))}
            </div>
          </div>
        </>
      )}

      {/* Limit-hit popup */}
      {popup && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(24,24,27,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100 }}>
          <div style={{ background: '#fff', borderRadius: 12, padding: '22px 24px', width: 440, maxWidth: 'calc(100vw - 48px)', boxShadow: '0 20px 50px rgba(0,0,0,0.2)' }}>
            <div style={{ fontSize: 15, fontWeight: 600, color: '#b45309', marginBottom: 10 }}>{popup.title}</div>
            <div style={{ fontSize: 13, color: '#52525b', lineHeight: 1.6, marginBottom: 18 }}>{popup.body}</div>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button onClick={() => setPopup(null)} className={btnDark} style={{ height: 34 }}>Got it</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
