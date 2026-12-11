'use client'

import { useState, useEffect, useRef } from 'react'
import { supabase } from '../lib/supabase'
import type { PromptPlan, DerivedPrompt } from '../../lib/brand-visibility/derive'

type MasterClient = { id: number; client_name: string; website_url: string | null; niche: string | null }
type Competitor = { name: string; domain: string }
type Campaign = {
  id: number
  master_client_id: number | null
  name: string
  brand: string
  brand_domain: string | null
  competitors: Competitor[]
  models: string[]
  probes: string[]
  country: string
  niche: string | null
  prompts: string[]
  topic_keywords: string[]
}
type Sov = { brand: string; isClient: boolean; mentions: number; share: number; rate?: number }
type Source = { domain: string | null; url: string | null; title: string | null }
type AiResponse = { question: string; model: string | null; ai_search_volume: number | null; client_mentioned: boolean; brands: string[]; sources: Source[] }
type Report = {
  run_id?: number; created_at?: string; client_sov: number; cost: number; balance?: number
  brands: { name: string; domain: string | null; isClient: boolean }[]
  sov: Sov[]
  mentions_breakdown: { onlyClient: number; both: number; onlyComp: number }
  total_mentions: number
  cited_domains: { domain: string; responses: number; isClient: boolean }[]
  cited_pages: { url: string; responses: number; isClient: boolean }[]
  ai_responses: AiResponse[]
  sov_by_platform?: PlatformShares[]
  headline?: {
    basis: 'probe' | 'topic' | 'brand_union'
    metric: string
    denominator: number
    denominator_label: string
    reliable: boolean
    rows: { brand: string; isClient: boolean; value: number; hits: number }[]
  }
  competitor_discovery?: { domain: string; observed: number; probe: number; total: number; tracked: boolean }[]
  sov_basis?: 'topic' | 'brand_union'
  topic_keywords?: string[]
  topic_pool_size?: number
  topic_error?: string | null
  brand_lookup_responses?: number
  capped?: boolean
  retired_probes?: string[]
  tracked_count?: number
  looked_up_count?: number
  probe?: ProbeBlock | null
}
type RunSnapshot = { id: number; client_sov: number | null; total_mentions: number | null; created_at: string }
type ProbeBlock = {
  error?: string
  platforms: string[]
  prompts_used: number
  capped?: boolean
  cost: number
  failures: number
  appearance: { brand: string; isClient: boolean; appearances: number; rate: number }[]
  total_appearances: number
  responses_count: number
  cited_domains: { domain: string; responses: number; isClient: boolean }[]
  responses: { question: string; platform: string; client_mentioned: boolean; brands: string[]; citations: Source[] }[]
  by_platform?: PlatformShares[]
}
type PlatformShares = {
  platform: string
  responses: number
  shares: { brand: string; mentions: number; share: number }[]
}

// Observed: DataForSEO LLM Mentions. Real prompts people asked, with AI search
// volume. 'google' always returns model_name 'google_ai_overview', hence the label.
const MODELS = [{ id: 'chat_gpt', label: 'ChatGPT' }, { id: 'google', label: 'Google AI Overview' }]
// Probes: we send the prompt ourselves via OpenRouter. No volume data. Costs are
// measured per prompt, live 2026-12-11. Gemini is excluded; see lib/brand-visibility/probe.ts.
const PROBES = [
  { id: 'perplexity', label: 'Perplexity', cost: 0.0053 },
  { id: 'claude', label: 'Claude', cost: 0.0682 },
  // Grok removed 2026-12-11: $0.2754 a prompt, 52x Perplexity, no unique signal.
]
const inp = 'w-full h-9 border border-gray-200 rounded-md px-3 text-sm text-gray-800 outline-none focus:ring-1 focus:ring-gray-400 bg-white placeholder-gray-300'
const btnDark = 'text-sm px-4 h-9 rounded-md bg-zinc-900 text-white font-medium disabled:opacity-40'
const btnLight = 'text-sm px-3 h-9 rounded-md border border-gray-300 bg-white text-gray-700 font-medium disabled:opacity-40'
const card = { background: '#fff', border: '1px solid #e2e8f0', borderRadius: 12 } as const
const label = { fontSize: 11, color: '#71717a', display: 'block', marginBottom: 4 } as const
const eyebrow = { fontSize: 10, color: '#71717a', textTransform: 'uppercase', letterSpacing: '.06em' } as const

async function postJson(url: string, body: any) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const json = await res.json()
  if (!res.ok) { const e: any = new Error(json.error || `Request failed (${res.status})`); e.data = json; throw e }
  return json
}
const shortUrl = (u: string) => u.replace(/^https?:\/\//, '').replace(/^www\./, '').slice(0, 60)

/** Bare hostname out of anything URL-shaped, else null. */
const asDomain = (s: string | null | undefined): string | null => {
  const t = (s || '').trim()
  if (!t) return null
  const host = t.replace(/^https?:\/\//i, '').replace(/^www\./i, '').split(/[/?#\s]/)[0]
  return /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host) ? host.toLowerCase() : null
}
/**
 * People paste a URL into the name box and leave domain blank. Left alone the
 * brand can never match anything and silently scores zero, which inflates every
 * other brand's share. Move it to the right field on save.
 */
function tidyCompetitor(cp: Competitor): Competitor {
  const name = (cp.name || '').trim()
  const domain = asDomain(cp.domain) || asDomain(name)
  const nameIsUrl = !!asDomain(name) && /[./]/.test(name)
  const label = nameIsUrl && domain ? domain.replace(/\.[a-z.]+$/i, '').replace(/[-_]+/g, ' ').trim() : name
  return { name: label || name, domain: domain || (cp.domain || '').trim() }
}

const BAR_COLORS = ['#6d28d9', '#0369a1', '#ea580c', '#0d9488', '#b45309', '#64748b']

export default function BrandVisibilityPage() {
  const [clients, setClients] = useState<MasterClient[]>([])
  const [campaigns, setCampaigns] = useState<Campaign[]>([])
  const [view, setView] = useState<'list' | 'edit' | 'report'>('list')
  const [editing, setEditing] = useState<Campaign | null>(null)
  const [report, setReport] = useState<Report | null>(null)
  const [reportCampaign, setReportCampaign] = useState<Campaign | null>(null)
  const [trend, setTrend] = useState<RunSnapshot[]>([])
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [popup, setPopup] = useState<{ title: string; body: string } | null>(null)

  useEffect(() => {
    supabase.from('master_clients').select('id, client_name, website_url, niche').order('client_name')
      .then(({ data }) => { if (data) setClients(data as MasterClient[]) })
    loadCampaigns()
  }, [])

  async function loadCampaigns() {
    const { data } = await supabase.from('brand_radar_campaigns').select('*').order('created_at', { ascending: false })
    setCampaigns((data || []) as Campaign[])
  }

  function newCampaign() {
    // Probes on, observed off. Fencepost clients are mostly local service
    // businesses, and the observed index is country-level, so it cannot see
    // them: defaulting to it produced a row of zeroes that read as "invisible"
    // when it meant "not measured". Observed is two checkboxes away for a
    // national client, where it is the better half.
    setEditing({ id: 0, master_client_id: null, name: '', brand: '', brand_domain: '', competitors: [{ name: '', domain: '' }], models: [], probes: ['perplexity'], country: 'United States', niche: '', prompts: [], topic_keywords: [] })
    setView('edit')
    setError(null)
  }

  async function saveCampaign(c: Campaign) {
    const payload = {
      master_client_id: c.master_client_id, name: c.name.trim(), brand: c.brand.trim(),
      brand_domain: asDomain(c.brand_domain) || c.brand_domain?.trim() || null,
      competitors: c.competitors.filter(x => x.name.trim() || x.domain.trim()).map(tidyCompetitor),
      models: c.models, probes: c.probes || [], country: c.country, niche: c.niche?.trim() || null, prompts: c.prompts,
      topic_keywords: (c.topic_keywords || []).map(k => k.trim()).filter(Boolean).slice(0, 10),
      updated_at: new Date().toISOString(),
    }
    if (c.id) await supabase.from('brand_radar_campaigns').update(payload).eq('id', c.id)
    else await supabase.from('brand_radar_campaigns').insert(payload)
    await loadCampaigns()
    setView('list')
  }

  async function deleteCampaign(id: number) {
    if (!window.confirm('Delete this campaign and its saved reports? This cannot be undone.')) return
    await supabase.from('brand_radar_campaigns').delete().eq('id', id)
    await loadCampaigns()
  }

  async function loadTrend(campaignId: number) {
    const { data } = await supabase.from('brand_radar_runs').select('id, client_sov, total_mentions, created_at').eq('campaign_id', campaignId).order('created_at')
    setTrend((data || []) as RunSnapshot[])
  }

  async function openLatestReport(c: Campaign) {
    setReportCampaign(c); setError(null)
    const { data } = await supabase.from('brand_radar_runs').select('*').eq('campaign_id', c.id).order('created_at', { ascending: false }).limit(1)
    if (data && data[0]) {
      const r = data[0]
      setReport({ run_id: r.id, created_at: r.created_at, client_sov: r.client_sov ?? 0, cost: r.cost ?? 0, ...(r.results || {}) })
      await loadTrend(c.id)
      setView('report')
    } else {
      setPopup({ title: 'No report yet', body: 'This campaign has not been run. Click "Run report" to generate the first one (uses DataForSEO credits).' })
    }
  }

  async function runReport(c: Campaign) {
    setReportCampaign(c); setRunning(true); setError(null)
    try {
      const r: Report = await postJson('/api/brand-visibility/run', { campaign_id: c.id })
      setReport(r)
      await loadTrend(c.id)
      setView('report')
    } catch (e: any) {
      if (e.data?.low_balance) setPopup({ title: '⚠ DataForSEO balance too low', body: e.message + ' Top up at app.dataforseo.com, then run again.' })
      else setError(e.message)
    }
    setRunning(false)
  }

  return (
    <div style={{ padding: '32px 24px', maxWidth: 1120, margin: '0 auto' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
        <h1 style={{ fontSize: 18, fontWeight: 600, color: '#18181b' }}>Brand Visibility Monitoring</h1>
        {view === 'list' && <button className={btnDark} onClick={newCampaign}>+ New campaign</button>}
        {view !== 'list' && <button className={btnLight} onClick={() => { setView('list'); setReport(null) }}>← Back to campaigns</button>}
      </div>
      <p style={{ fontSize: 12, color: '#71717a', marginBottom: 24 }}>
        Track how a client and competitors show up in AI answers (ChatGPT, Google AI) — share of voice, cited pages, and the questions where you&apos;re named. Save a campaign per client and re-run anytime.
      </p>

      {error && <div style={{ fontSize: 13, color: '#dc2626', background: '#fef2f2', padding: '10px 14px', borderRadius: 8, marginBottom: 16 }}>{error}</div>}

      {view === 'list' && (
        <CampaignList campaigns={campaigns} running={running} onRun={runReport} onView={openLatestReport} onEdit={c => { setEditing(c); setView('edit') }} onDelete={deleteCampaign} />
      )}

      {view === 'edit' && editing && (
        <CampaignEditor clients={clients} initial={editing} onCancel={() => setView('list')} onSave={saveCampaign} />
      )}

      {view === 'report' && report && reportCampaign && (
        <ReportView report={report} campaign={reportCampaign} trend={trend} running={running} onRerun={() => runReport(reportCampaign)} />
      )}

      {popup && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(24,24,27,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100 }}>
          <div style={{ background: '#fff', borderRadius: 12, padding: '22px 24px', width: 440, maxWidth: 'calc(100vw - 48px)', boxShadow: '0 20px 50px rgba(0,0,0,0.2)' }}>
            <div style={{ fontSize: 15, fontWeight: 600, color: '#b45309', marginBottom: 10 }}>{popup.title}</div>
            <div style={{ fontSize: 13, color: '#52525b', lineHeight: 1.6, marginBottom: 18 }}>{popup.body}</div>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}><button onClick={() => setPopup(null)} className={btnDark}>Got it</button></div>
          </div>
        </div>
      )}
    </div>
  )
}

function CampaignList({ campaigns, running, onRun, onView, onEdit, onDelete }: {
  campaigns: Campaign[]; running: boolean
  onRun: (c: Campaign) => void; onView: (c: Campaign) => void; onEdit: (c: Campaign) => void; onDelete: (id: number) => void
}) {
  if (campaigns.length === 0) return <div style={{ ...card, padding: 28, textAlign: 'center', color: '#94a3b8', fontSize: 13 }}>No campaigns yet. Click &quot;+ New campaign&quot; to set up your first client.</div>
  return (
    <div style={{ display: 'grid', gap: 12 }}>
      {campaigns.map(c => (
        <div key={c.id} style={{ ...card, padding: '14px 16px', display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: '#18181b' }}>{c.name || c.brand}</div>
            <div style={{ fontSize: 12, color: '#71717a', marginTop: 2 }}>
              {c.brand}{c.brand_domain ? ` · ${c.brand_domain}` : ''} · vs {(c.competitors || []).length} competitor{(c.competitors || []).length === 1 ? '' : 's'} · {[...(c.models || []).map(m => MODELS.find(x => x.id === m)?.label || m), ...(c.probes || []).map(p => `${PROBES.find(x => x.id === p)?.label || p} (probe)`)].join(', ') || 'no platforms'}
            </div>
          </div>
          <button className={btnLight} onClick={() => onView(c)}>View last</button>
          <button className={btnDark} disabled={running} onClick={() => onRun(c)}>{running ? 'Running…' : '▶ Run report'}</button>
          <button className={btnLight} onClick={() => onEdit(c)}>Edit</button>
          <button onClick={() => onDelete(c.id)} title="Delete" style={{ width: 34, height: 36, display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 6, cursor: 'pointer', color: '#dc2626' }}>
            <svg width="12" height="12" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
          </button>
        </div>
      ))}
    </div>
  )
}

function CampaignEditor({ clients, initial, onCancel, onSave }: {
  clients: MasterClient[]; initial: Campaign; onCancel: () => void; onSave: (c: Campaign) => void
}) {
  const [c, setC] = useState<Campaign>(initial)
  const [sourcing, setSourcing] = useState(false)
  const [deriving, setDeriving] = useState(false)
  const [deriveError, setDeriveError] = useState<string | null>(null)
  const [plan, setPlan] = useState<PromptPlan | null>(null)
  const set = (patch: Partial<Campaign>) => setC(prev => ({ ...prev, ...patch }))

  function pickClient(id: number) {
    const cl = clients.find(x => x.id === id)
    if (!cl) { set({ master_client_id: null }); return }
    set({
      master_client_id: cl.id,
      name: c.name || `${cl.client_name} — AEO`,
      brand: c.brand || cl.client_name,
      brand_domain: c.brand_domain || (cl.website_url ? cl.website_url.replace(/^https?:\/\//, '').replace(/\/.*$/, '') : ''),
      niche: c.niche || cl.niche || '',
    })
  }

  // Replaces the prompt list rather than merging: these are built to cover the
  // client's services and places as a set, and mixing them with national
  // keywords from auto-source reintroduces the problem they exist to solve.
  async function derivePrompts() {
    if (!c.master_client_id) return
    setDeriving(true); setDeriveError(null)
    try {
      const r = await postJson('/api/brand-visibility/derive-prompts', { master_client_id: c.master_client_id })
      setPlan(r.plan)
      set({ prompts: r.plan.prompts.map((p: DerivedPrompt) => p.text) })
      if (!r.sources.intake_read) setDeriveError(`Intake form not read: ${r.sources.intake_error}. Prompts come from the website alone.`)
      else if (!r.sources.website_read) setDeriveError(`Website not read: ${r.sources.website_error}. Prompts come from the intake form alone, which may be out of date.`)
    } catch (e: any) {
      setDeriveError(e?.message || 'Could not derive prompts')
    }
    setDeriving(false)
  }

  async function autoSource() {
    if (!c.niche?.trim()) return
    setSourcing(true)
    try {
      const r = await postJson('/api/brand-visibility/suggest-prompts', { niche: c.niche.trim() })
      const merged = [...new Set([...(c.prompts || []), ...r.prompts])]
      set({ prompts: merged })
    } catch { /* ignore, user can type prompts */ }
    setSourcing(false)
  }

  const probePrompts = Math.min(c.prompts.length, 25)
  const probeEstimate = (c.probes || []).reduce((s, id) => s + (PROBES.find(p => p.id === id)?.cost ?? 0) * probePrompts, 0)
  // Probes with no prompts produce nothing, so that combination is not a valid
  // campaign even though a platform is ticked. Catch it here, where the fix is
  // in front of the user, rather than at run time.
  const willProbe = (c.probes || []).length > 0 && c.prompts.length > 0
  const willObserve = c.models.length > 0
  const runnable = willProbe || willObserve
  const blockedWhy = runnable ? null
    : (c.probes || []).length > 0
      ? 'Add prompts, or tick ChatGPT or Google AI Overview. Probes need prompts to send.'
      : 'Tick a probe platform and add prompts, or tick ChatGPT or Google AI Overview.'
  const canSave = !!(c.name.trim() && c.brand.trim() && runnable)

  return (
    <div style={{ ...card, padding: 20, display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
        <div>
          <label style={label}>Client (optional — prefills fields)</label>
          <select className={inp} value={c.master_client_id ?? ''} onChange={e => pickClient(Number(e.target.value))}>
            <option value="">— none —</option>
            {clients.map(cl => <option key={cl.id} value={cl.id}>{cl.client_name}</option>)}
          </select>
        </div>
        <div><label style={label}>Campaign name</label><input className={inp} value={c.name} onChange={e => set({ name: e.target.value })} placeholder="e.g. AquaFix — AEO" /></div>
        <div><label style={label}>Client brand name</label><input className={inp} value={c.brand} onChange={e => set({ brand: e.target.value })} placeholder="AquaFix Plumbing" /></div>
        <div><label style={label}>Client domain</label><input className={inp} value={c.brand_domain ?? ''} onChange={e => set({ brand_domain: e.target.value })} placeholder="aquafixplumbing.com" /></div>
      </div>

      <div>
        <label style={label}>Competitors</label>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {c.competitors.map((cp, i) => (
            <div key={i} style={{ display: 'flex', gap: 8 }}>
              <input className={inp} value={cp.name} onChange={e => set({ competitors: c.competitors.map((x, j) => j === i ? { ...x, name: e.target.value } : x) })} placeholder="Competitor name" />
              <input className={inp} value={cp.domain} onChange={e => set({ competitors: c.competitors.map((x, j) => j === i ? { ...x, domain: e.target.value } : x) })} placeholder="competitor.com" />
              <button onClick={() => set({ competitors: c.competitors.filter((_, j) => j !== i) })} style={{ width: 34, flexShrink: 0, background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 6, color: '#dc2626', cursor: 'pointer' }}>×</button>
            </div>
          ))}
        </div>
        <button className={btnLight} style={{ marginTop: 8, height: 32 }} onClick={() => set({ competitors: [...c.competitors, { name: '', domain: '' }] })}>+ Add competitor</button>
        <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 4, lineHeight: 1.55 }}>
          All competitors are scored. The first 5 also get a paid lookup in the observed index, at about $0.20 each. Beyond that they are matched inside answers already fetched, which is free, so adding a competitor you found in the citations costs nothing on the probe side.
        </div>
      </div>

      <div>
        <label style={label}>AI platforms to track</label>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <div style={{ border: '1px solid #e2e8f0', borderRadius: 8, padding: '10px 12px' }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: '#334155' }}>Observed mentions</div>
            <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 8 }}>Real prompts people asked. Includes AI search volume.</div>
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
              {MODELS.map(m => (
                <label key={m.id} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
                  <input type="checkbox" checked={c.models.includes(m.id)} onChange={e => set({ models: e.target.checked ? [...c.models, m.id] : c.models.filter(x => x !== m.id) })} />{m.label}
                </label>
              ))}
            </div>
          </div>
          <div style={{ border: '1px solid #e2e8f0', borderRadius: 8, padding: '10px 12px' }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: '#334155' }}>Direct probes</div>
            <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 8 }}>We send each prompt ourselves. No search volume.</div>
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
              {PROBES.map(p => (
                <label key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
                  <input type="checkbox" checked={(c.probes || []).includes(p.id)} onChange={e => set({ probes: e.target.checked ? [...(c.probes || []), p.id] : (c.probes || []).filter(x => x !== p.id) })} />
                  {p.label}<span style={{ fontSize: 10, color: '#94a3b8' }}>${p.cost.toFixed(4)}/prompt</span>
                </label>
              ))}
            </div>
          </div>
        </div>
        {probeEstimate > 0 && (
          <div style={{ fontSize: 11, color: probeEstimate >= 1 ? '#92400e' : '#94a3b8', background: probeEstimate >= 1 ? '#fffbeb' : 'transparent', border: probeEstimate >= 1 ? '1px solid #fde68a' : 'none', borderRadius: 6, padding: probeEstimate >= 1 ? '6px 10px' : '4px 0', marginTop: 8 }}>
            Probes add about ${probeEstimate.toFixed(2)} per run ({probePrompts} prompt{probePrompts === 1 ? '' : 's'} × {(c.probes || []).length} platform{(c.probes || []).length === 1 ? '' : 's'}), billed to OpenRouter, separate from DataForSEO credits.
            {c.prompts.length > 25 && ` Only the first 25 of ${c.prompts.length} prompts are probed per run.`}
          </div>
        )}
        <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 6 }}>
          The two groups are reported separately. Observed share of voice and probe appearance rate are different measurements and are never combined.
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
        <div><label style={label}>Country</label><input className={inp} value={c.country} onChange={e => set({ country: e.target.value })} /></div>
      </div>

      <div>
        <label style={label}>Topic keywords for share of voice ({(c.topic_keywords || []).length}/5) — comma separated</label>
        <input
          className={inp}
          value={(c.topic_keywords || []).join(', ')}
          onChange={e => set({ topic_keywords: e.target.value.split(',').map(s => s.trim()).filter(Boolean).slice(0, 5) })}
          placeholder="e.g. headstone, grave marker, cemetery memorial"
        />
        <div style={{ fontSize: 11, color: (c.topic_keywords || []).length === 0 ? '#92400e' : '#94a3b8', marginTop: 4, lineHeight: 1.5 }}>
          {(c.topic_keywords || []).length === 0
            ? 'Without these, share of voice comes from the per-brand lookup, where each brand partly supplies the answers it is scored on. That inflates whoever has the most coverage. Add topic keywords for a comparable number.'
            : `Each keyword is matched against the question text and queried separately, then merged. Adds about $${((c.topic_keywords || []).length * 0.20).toFixed(2)} per run. Use commercial terms: broad words pull the wrong questions (monument returns Washington Monument tourism).`}
        </div>
      </div>

      <div>
        <label style={label}>Niche (for auto-sourcing prompts)</label>
        <div style={{ display: 'flex', gap: 8 }}>
          <input className={inp} value={c.niche ?? ''} onChange={e => set({ niche: e.target.value })} placeholder="e.g. residential plumbing" />
          <button className={btnLight} disabled={!c.niche?.trim() || sourcing} onClick={autoSource} style={{ whiteSpace: 'nowrap' }}>{sourcing ? 'Sourcing…' : '✨ Auto-source prompts'}</button>
        </div>
        <div style={{ fontSize: 11, color: '#92400e', marginTop: 4, lineHeight: 1.5 }}>
          Auto-source returns national search keywords. For a local business those measure the wrong market. Prefer the button below.
        </div>
      </div>

      <div style={{ border: '1px solid #ddd6fe', background: '#faf5ff', borderRadius: 8, padding: 12 }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <button className={btnDark} disabled={!c.master_client_id || deriving} onClick={derivePrompts} style={{ whiteSpace: 'nowrap' }}>
            {deriving ? 'Reading…' : '📄 Derive prompts from intake + website'}
          </button>
          <span style={{ fontSize: 11, color: '#6d28d9' }}>
            {c.master_client_id ? 'Reads the intake form, then the site. The site wins on services.' : 'Link a client above to enable this.'}
          </span>
        </div>
        {deriveError && <div style={{ fontSize: 11, color: '#b91c1c', marginTop: 8 }}>{deriveError}</div>}
        {plan && (
          <div style={{ marginTop: 10, fontSize: 11, color: '#475569', lineHeight: 1.6 }}>
            <div><strong>Services:</strong> {plan.services.map(s => s.name).join(', ') || 'none found'}</div>
            <div><strong>Places served:</strong> {plan.locations.map(l => l.name).join(', ') || 'none found'}</div>
            {plan.only_on_site.length > 0 && (
              <div style={{ color: '#92400e', marginTop: 4 }}>
                <strong>On the site but not in the intake form:</strong> {plan.only_on_site.join(', ')}. The intake form needs updating.
              </div>
            )}
            {plan.only_in_intake.length > 0 && (
              <div style={{ color: '#92400e', marginTop: 4 }}>
                <strong>In the intake form but not confirmed on the site ({plan.only_in_intake.length}):</strong> {plan.only_in_intake.join(', ')}. No prompts were written for these. Check whether they are still sold.
              </div>
            )}
            {plan.notes.length > 0 && (
              <ul style={{ margin: '6px 0 0', paddingLeft: 16, color: '#64748b' }}>
                {plan.notes.map((n, i) => <li key={i} style={{ marginBottom: 2 }}>{n}</li>)}
              </ul>
            )}
          </div>
        )}
      </div>

      <div>
        <label style={label}>Prompts / questions to monitor ({c.prompts.length}) — one per line, typed or auto-sourced</label>
        <textarea
          value={c.prompts.join('\n')} onChange={e => set({ prompts: e.target.value.split('\n').map(s => s.trim()).filter(Boolean) })}
          rows={6} style={{ width: '100%', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 12px', fontSize: 12, color: '#334155', outline: 'none', resize: 'vertical', lineHeight: 1.6 }}
          placeholder={'best plumber in austin\nhow much does drain cleaning cost'}
        />
      </div>

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button className={btnLight} onClick={onCancel}>Cancel</button>
        <button className={btnDark} disabled={!canSave} onClick={() => onSave(c)}>Save campaign</button>
        {blockedWhy && c.name.trim() && c.brand.trim() && (
          <span style={{ fontSize: 11, color: '#92400e' }}>{blockedWhy}</span>
        )}
      </div>
    </div>
  )
}

// Brand x platform matrix. Deliberately NOT one table across both data kinds:
// observed cells are share of voice, probe cells are appearance rate, and a
// column averaging the two would not be sourceable in a client report.
function PlatformMatrix({ groups, brands }: {
  groups: { title: string; hint: string; accent: string; metric: string; platforms: PlatformShares[]; total?: { brand: string; share: number }[] }[]
  brands: { name: string; isClient: boolean }[]
}) {
  const live = groups.filter(g => g.platforms.length > 0)
  if (live.length === 0) return null
  return (
    <div style={{ ...card, padding: 16 }}>
      <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }}>Brand visibility by platform</div>
      <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 12 }}>
        The two groups measure different things and are kept apart on purpose. There is no combined figure across them.
      </div>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
          <thead>
            <tr>
              <th style={{ padding: '4px 8px' }} />
              {live.map(g => (
                <th key={g.title} colSpan={g.platforms.length + (g.total ? 1 : 0)} style={{ padding: '4px 8px', textAlign: 'left', fontSize: 10, textTransform: 'uppercase', letterSpacing: '.06em', color: g.accent, borderBottom: `2px solid ${g.accent}` }}>
                  {g.title} <span style={{ textTransform: 'none', letterSpacing: 0, color: '#94a3b8', fontWeight: 400 }}>· {g.metric}</span>
                </th>
              ))}
            </tr>
            <tr style={{ color: '#71717a', fontSize: 10, borderBottom: '1px solid #e2e8f0' }}>
              <th style={{ padding: '6px 8px', textAlign: 'left' }}>Brand</th>
              {live.flatMap(g => [
                ...g.platforms.map(p => <th key={g.title + p.platform} style={{ padding: '6px 8px', textAlign: 'right', whiteSpace: 'nowrap' }}>{p.platform}<div style={{ fontWeight: 400, color: '#cbd5e1' }}>{p.responses}</div></th>),
                ...(g.total ? [<th key={g.title + '-total'} style={{ padding: '6px 8px', textAlign: 'right', whiteSpace: 'nowrap' }}>All {g.title.toLowerCase()}</th>] : []),
              ])}
            </tr>
          </thead>
          <tbody>
            {brands.map(b => (
              <tr key={b.name} style={{ borderBottom: '1px solid #f1f5f9' }}>
                <td style={{ padding: '6px 8px', whiteSpace: 'nowrap', fontWeight: b.isClient ? 600 : 400, color: b.isClient ? '#0f766e' : '#334155' }}>{b.name}{b.isClient ? ' (you)' : ''}</td>
                {live.flatMap(g => [
                  ...g.platforms.map(p => {
                    const s = p.shares.find(x => x.brand === b.name)
                    return <Cell key={g.title + p.platform + b.name} v={s?.share ?? 0} isClient={b.isClient} accent={g.accent} />
                  }),
                  ...(g.total ? [<Cell key={g.title + 'total' + b.name} v={g.total.find(t => t.brand === b.name)?.share ?? 0} isClient={b.isClient} accent={g.accent} strong />] : []),
                ])}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {live.some(g => g.platforms.some(p => p.platform === 'Google AI Overview')) && (
        <div style={{ fontSize: 10, color: '#94a3b8', marginTop: 10, lineHeight: 1.5 }}>
          DataForSEO returns its brand_entities field for ChatGPT only, so the Google AI Overview column is derived from brand names in the answer text and cited domains. It may read differently from the ChatGPT column for that reason, not because visibility genuinely differs.
        </div>
      )}
    </div>
  )
}

function Cell({ v, isClient, accent, strong }: { v: number; isClient: boolean; accent: string; strong?: boolean }) {
  return (
    <td style={{ padding: '6px 8px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', position: 'relative', background: strong ? '#fafafa' : undefined }}>
      <div style={{ position: 'absolute', inset: '3px 4px', background: v > 0 ? accent : 'transparent', opacity: v > 0 ? Math.max(0.12, Math.min(1, v / 100)) * 0.5 : 0, borderRadius: 4 }} />
      <span style={{ position: 'relative', fontWeight: isClient || strong ? 600 : 400, color: v > 0 ? '#18181b' : '#cbd5e1' }}>{v}%</span>
    </td>
  )
}

// Probe results live in their own block, visually separated, because an
// appearance rate from prompts we sent is not comparable with observed share of
// voice. Merging them would put an unsourceable number in a client report.
function ProbeSection({ probe }: { probe: ProbeBlock }) {
  if (probe.error) {
    return (
      <div style={{ ...card, padding: 16, borderColor: '#fecaca', background: '#fef2f2' }}>
        <div style={{ fontWeight: 600, fontSize: 13, color: '#b91c1c', marginBottom: 4 }}>Direct probes failed</div>
        <div style={{ fontSize: 12, color: '#7f1d1d' }}>{probe.error}</div>
      </div>
    )
  }
  const maxRate = Math.max(...probe.appearance.map(a => a.rate), 1)
  const maxDom = Math.max(...probe.cited_domains.map(d => d.responses), 1)
  return (
    <div style={{ ...card, padding: 16, borderLeft: '3px solid #6d28d9' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
        <span style={{ fontWeight: 600, fontSize: 13 }}>Direct probes</span>
        <span style={{ fontSize: 11, color: '#94a3b8' }}>{probe.platforms.join(', ')} · {probe.prompts_used} prompt{probe.prompts_used === 1 ? '' : 's'} · {probe.responses_count} responses · ${probe.cost.toFixed(4)}</span>
      </div>
      <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 12 }}>
        We sent these prompts ourselves. This shows what each model answers, not how often anyone asks. Not comparable with Share of Voice above, and not to be combined with it.
      </div>

      {probe.capped && <div style={{ fontSize: 11, color: '#92400e', background: '#fffbeb', border: '1px solid #fde68a', padding: '6px 10px', borderRadius: 6, marginBottom: 10 }}>Only the first 25 prompts were probed (per-run cost cap).</div>}
      {probe.failures > 0 && <div style={{ fontSize: 11, color: '#92400e', background: '#fffbeb', border: '1px solid #fde68a', padding: '6px 10px', borderRadius: 6, marginBottom: 10 }}>{probe.failures} probe request{probe.failures === 1 ? '' : 's'} failed and {probe.failures === 1 ? 'is' : 'are'} excluded from these figures.</div>}

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, alignItems: 'start' }}>
        <div>
          <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8 }}>Appearance rate <span style={{ fontWeight: 400, color: '#94a3b8', fontSize: 11 }}>— share of probed answers naming each brand</span></div>
          {probe.appearance.map((a, i) => (
            <div key={a.brand} style={{ marginBottom: 9 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, marginBottom: 3 }}>
                <span style={{ fontWeight: a.isClient ? 600 : 400 }}>{a.brand}{a.isClient ? ' (you)' : ''}</span>
                <span style={{ fontWeight: 600 }}>{a.rate}% <span style={{ fontWeight: 400, color: '#94a3b8' }}>({a.appearances}/{probe.responses_count})</span></span>
              </div>
              <div style={{ background: '#f1f5f9', borderRadius: 99, height: 8 }}><div style={{ width: `${(a.rate / maxRate) * 100}%`, background: a.isClient ? '#6d28d9' : BAR_COLORS[(i + 1) % BAR_COLORS.length], height: 8, borderRadius: 99 }} /></div>
            </div>
          ))}
        </div>
        <div>
          <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8 }}>Sources these models cited</div>
          {probe.cited_domains.length === 0 ? <div style={{ fontSize: 12, color: '#94a3b8' }}>No citations returned.</div> : probe.cited_domains.slice(0, 10).map(d => (
            <div key={d.domain} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <span style={{ width: 150, fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', color: d.isClient ? '#15803d' : '#334155', fontWeight: d.isClient ? 600 : 400 }}>{d.domain}</span>
              <div style={{ flex: 1, background: '#f1f5f9', borderRadius: 99, height: 8 }}><div style={{ width: `${(d.responses / maxDom) * 100}%`, background: d.isClient ? '#0d9488' : '#94a3b8', height: 8, borderRadius: 99 }} /></div>
              <span style={{ fontSize: 11, color: '#64748b', width: 26, textAlign: 'right' }}>{d.responses}</span>
            </div>
          ))}
        </div>
      </div>

      {probe.responses.length > 0 && (
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12, marginTop: 14 }}>
          <thead><tr style={{ textAlign: 'left', color: '#71717a', fontSize: 10, borderBottom: '1px solid #e2e8f0' }}><th style={{ padding: '6px' }}>Prompt we sent</th><th style={{ padding: '6px', width: 90 }}>Platform</th><th style={{ padding: '6px', width: 70 }}>You?</th><th style={{ padding: '6px' }}>Brands named</th></tr></thead>
          <tbody>
            {probe.responses.map((r, i) => (
              <tr key={i} style={{ borderBottom: '1px solid #f1f5f9', verticalAlign: 'top' }}>
                <td style={{ padding: '7px 6px' }}>{r.question}{r.citations.length > 0 && <div style={{ marginTop: 3, display: 'flex', flexWrap: 'wrap', gap: 4 }}>{r.citations.map((s, j) => s.url ? <a key={j} href={s.url} target="_blank" rel="noopener noreferrer" title={s.title || s.url} style={{ fontSize: 9, color: '#64748b', background: '#f1f5f9', borderRadius: 99, padding: '1px 6px', textDecoration: 'none' }}>{s.domain}</a> : null)}</div>}</td>
                <td style={{ padding: '7px 6px', color: '#64748b' }}>{r.platform}</td>
                <td style={{ padding: '7px 6px' }}>{r.client_mentioned ? <span style={{ color: '#15803d', fontWeight: 600 }}>✓ Yes</span> : <span style={{ color: '#dc2626', fontWeight: 600 }}>✗ No</span>}</td>
                <td style={{ padding: '7px 6px', color: '#64748b' }}>{r.brands.join(', ') || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

function SovTrend({ trend }: { trend: RunSnapshot[] }) {
  const pts = trend.filter(t => t.client_sov != null).map(t => t.client_sov as number)
  if (pts.length < 2) return null
  const w = 260, h = 48, pad = 4
  const max = Math.max(...pts, 1), min = Math.min(...pts, 0)
  const range = max - min || 1
  const step = (w - pad * 2) / (pts.length - 1)
  const coords = pts.map((v, i) => [pad + i * step, h - pad - ((v - min) / range) * (h - pad * 2)] as [number, number])
  const d = coords.map((c, i) => `${i ? 'L' : 'M'}${c[0].toFixed(1)} ${c[1].toFixed(1)}`).join(' ')
  const last = coords[coords.length - 1]
  return (
    <div style={{ ...card, padding: 16 }}>
      <div style={{ fontWeight: 600, marginBottom: 8, fontSize: 13 }}>Your Share of Voice — trend ({pts.length} runs)</div>
      <svg width={w} height={h} style={{ overflow: 'visible' }}>
        <path d={d} fill="none" stroke="#0d9488" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        <circle cx={last[0]} cy={last[1]} r={3} fill="#0d9488" />
      </svg>
    </div>
  )
}

function ReportView({ report, campaign, trend, running, onRerun }: {
  report: Report; campaign: Campaign; trend: RunSnapshot[]; running: boolean; onRerun: () => void
}) {
  // Runs saved before the headline block existed fall back to the observed
  // share, which is what they were actually computed from.
  const hl = report.headline
  const hlRows = hl ? hl.rows : report.sov.map(s => ({ brand: s.brand, isClient: s.isClient, value: s.share, hits: s.mentions }))
  const maxSov = Math.max(...hlRows.map(r => r.value), 1)
  const maxDom = Math.max(...report.cited_domains.map(d => d.responses), 1)
  const clientRank = hlRows.findIndex(r => r.isClient) + 1
  const basisNote = !hl ? null
    : hl.basis === 'probe' ? `Across ${hl.denominator} answers to the prompts you wrote. Every brand faced the same prompts, so the denominator is identical for each.`
    : hl.basis === 'topic' ? `Across ${hl.denominator} answers to questions about ${(report.topic_keywords || []).join(', ') || 'your topics'}. Same denominator for every brand.`
    : null
  const disc = report.competitor_discovery || []
  const untracked = disc.filter(d => !d.tracked)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ fontSize: 14, fontWeight: 600 }}>{campaign.name}</div>
        {report.created_at && <span style={{ fontSize: 11, color: '#94a3b8' }}>run {new Date(report.created_at).toLocaleString()}</span>}
        <span style={{ fontSize: 11, color: '#94a3b8' }}>· cost ${(report.cost || 0).toFixed(2)}</span>
        <button className={btnDark} disabled={running} onClick={onRerun} style={{ marginLeft: 'auto' }}>{running ? 'Running…' : '▶ Re-run'}</button>
      </div>

      {(report.retired_probes || []).length > 0 && (
        <div style={{ fontSize: 12, color: '#92400e', background: '#fffbeb', border: '1px solid #fde68a', padding: '8px 12px', borderRadius: 8, lineHeight: 1.55 }}>
          This campaign still lists {(report.retired_probes || []).join(', ')}, which {(report.retired_probes || []).length === 1 ? 'is' : 'are'} no longer offered. Nothing was run or billed for {(report.retired_probes || []).length === 1 ? 'it' : 'them'}. Edit the campaign to clear the selection.
        </div>
      )}
      {report.capped && (
        <div style={{ fontSize: 12, color: '#64748b', background: '#f8fafc', border: '1px solid #e2e8f0', padding: '8px 12px', borderRadius: 8, lineHeight: 1.55 }}>
          All {report.tracked_count} brands are scored. The first {report.looked_up_count} also got a paid lookup in the observed index, which is where the per-run cost sits. The rest are matched inside answers already fetched, which is free and changes nothing about how they are scored on the probe side.
        </div>
      )}

      {hlRows.filter(r => !r.isClient).length > 0 && hlRows.every(r => r.isClient || r.hits === 0) && (
        <div style={{ fontSize: 12, color: '#b91c1c', background: '#fef2f2', border: '1px solid #fecaca', padding: '10px 12px', borderRadius: 8, lineHeight: 1.55 }}>
          <strong style={{ fontWeight: 600 }}>Every tracked competitor scored zero.</strong>{' '}
          {untracked.length > 0
            ? <>AI did cite other businesses in this market, listed under Competitors AI actually cites below. The tracked list is probably the wrong one rather than the competition being absent.</>
            : <>That usually means a data problem, not dominance. Check each competitor has a real brand name and a bare domain (example.com, not a full URL), then re-run.</>}
        </div>
      )}
      {hlRows.every(r => r.hits === 0) && (
        <div style={{ fontSize: 12, color: '#92400e', background: '#fffbeb', border: '1px solid #fde68a', padding: '10px 12px', borderRadius: 8, lineHeight: 1.55 }}>
          <strong style={{ fontWeight: 600 }}>No tracked brand appeared at all.</strong> The pool is real but it is the wrong market. National topic keywords do not surface regional businesses, and this endpoint cannot be narrowed below country level. Write local prompts and run probes instead.
        </div>
      )}

      {/* Scorecards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 12 }}>
        <div style={{ ...card, padding: 14 }}><div style={eyebrow}>{hl?.basis === 'probe' ? 'You are named in' : 'Your Share of Voice'}</div><div style={{ fontSize: 24, fontWeight: 700, marginTop: 4 }}>{report.client_sov}%</div><div style={{ fontSize: 11, color: '#94a3b8' }}>rank #{clientRank} of {hlRows.length}{hl ? ` · ${hl.denominator_label}` : ''}</div></div>
        <div style={{ ...card, padding: 14 }}><div style={eyebrow}>Total mentions</div><div style={{ fontSize: 24, fontWeight: 700, marginTop: 4 }}>{report.total_mentions}</div><div style={{ fontSize: 11, color: '#94a3b8' }}>across tracked brands</div></div>
        <div style={{ ...card, padding: 14 }}><div style={eyebrow}>You appear alone</div><div style={{ fontSize: 24, fontWeight: 700, marginTop: 4, color: '#15803d' }}>{report.mentions_breakdown.onlyClient}</div><div style={{ fontSize: 11, color: '#94a3b8' }}>vs {report.mentions_breakdown.onlyComp} competitor-only</div></div>
        <div style={{ ...card, padding: 14 }}><div style={eyebrow}>AI responses</div><div style={{ fontSize: 24, fontWeight: 700, marginTop: 4 }}>{report.ai_responses.length}</div><div style={{ fontSize: 11, color: '#94a3b8' }}>questions analyzed</div></div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, alignItems: 'start' }}>
        {/* Share of Voice */}
        <div style={{ ...card, padding: 16 }}>
          <div style={{ fontWeight: 600, marginBottom: 2, fontSize: 13 }}>
            {hl ? hl.metric : 'Share of Voice'}
            {hl?.basis === 'probe' && <span style={{ fontWeight: 400, color: '#6d28d9', fontSize: 11 }}> — from your prompts</span>}
          </div>
          {basisNote && <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 10 }}>{basisNote}</div>}
          {hl && !hl.reliable && (
            <div style={{ fontSize: 11, color: '#92400e', background: '#fffbeb', border: '1px solid #fde68a', padding: '6px 9px', borderRadius: 6, marginBottom: 10, lineHeight: 1.5 }}>
              Calculated from the per-brand lookup, not a neutral pool. Each brand partly supplied the answers it is scored on, so whoever has the most coverage reads high. Add prompts, or topic keywords, for a comparable figure.
            </div>
          )}
          {report.topic_error && <div style={{ fontSize: 11, color: '#b91c1c', marginBottom: 8 }}>Topic lookup failed: {report.topic_error}</div>}
          {hlRows.map((s, i) => (
            <div key={s.brand} style={{ marginBottom: 9 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, marginBottom: 3 }}>
                <span style={{ fontWeight: s.isClient ? 600 : 400 }}>{s.brand}{s.isClient ? ' (you)' : ''}</span>
                <span style={{ fontWeight: 600 }}>{s.value}%{hl && <span style={{ fontWeight: 400, color: '#94a3b8' }}> · {s.hits} of {hl.denominator}</span>}</span>
              </div>
              <div style={{ background: '#f1f5f9', borderRadius: 99, height: 8 }}><div style={{ width: `${(s.value / maxSov) * 100}%`, background: s.isClient ? '#0d9488' : BAR_COLORS[(i + 1) % BAR_COLORS.length], height: 8, borderRadius: 99 }} /></div>
            </div>
          ))}
        </div>
        {/* Cited domains */}
        <div style={{ ...card, padding: 16 }}>
          <div style={{ fontWeight: 600, marginBottom: 4, fontSize: 13 }}>Top cited sites <span style={{ fontWeight: 400, color: '#94a3b8', fontSize: 11 }}>— your placement targets</span></div>
          <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 10 }}>Where AI pulls answers in this niche. Green = your own site.</div>
          {report.cited_domains.length === 0 ? <div style={{ fontSize: 12, color: '#94a3b8' }}>No citations found.</div> : report.cited_domains.slice(0, 10).map(d => (
            <div key={d.domain} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <span style={{ width: 150, fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', color: d.isClient ? '#15803d' : '#334155', fontWeight: d.isClient ? 600 : 400 }}>{d.domain}</span>
              <div style={{ flex: 1, background: '#f1f5f9', borderRadius: 99, height: 8 }}><div style={{ width: `${(d.responses / maxDom) * 100}%`, background: d.isClient ? '#0d9488' : '#94a3b8', height: 8, borderRadius: 99 }} /></div>
              <span style={{ fontSize: 11, color: '#64748b', width: 26, textAlign: 'right' }}>{d.responses}</span>
            </div>
          ))}
        </div>
      </div>

      {disc.length > 0 && (
        <div style={{ ...card, padding: 16 }}>
          <div style={{ fontWeight: 600, marginBottom: 4, fontSize: 13 }}>
            Competitors AI actually cites <span style={{ fontWeight: 400, color: '#94a3b8', fontSize: 11 }}>— from citations, not from the campaign list</span>
          </div>
          <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 12, lineHeight: 1.55 }}>
            Businesses AI pulled from when answering, with platforms and directories removed. The tracked list was a guess made when the campaign was set up. This is evidence. Untracked names worth adding are marked.
          </div>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr style={{ fontSize: 10, textTransform: 'uppercase', letterSpacing: '.04em', color: '#94a3b8' }}>
                <th style={{ textAlign: 'left', padding: '0 0 6px' }}>Domain</th>
                <th style={{ textAlign: 'right', padding: '0 10px 6px', width: 80 }}>Observed</th>
                <th style={{ textAlign: 'right', padding: '0 10px 6px', width: 80 }}>Probes</th>
                <th style={{ textAlign: 'left', padding: '0 0 6px', width: 90 }}>In campaign</th>
              </tr>
            </thead>
            <tbody>
              {disc.slice(0, 12).map(d => (
                <tr key={d.domain} style={{ borderTop: '1px solid #f1f5f9' }}>
                  <td style={{ padding: '6px 0', fontWeight: d.tracked ? 400 : 600 }}>{d.domain}</td>
                  <td style={{ textAlign: 'right', padding: '6px 10px', fontVariantNumeric: 'tabular-nums', color: d.observed ? '#334155' : '#cbd5e1' }}>{d.observed || '—'}</td>
                  <td style={{ textAlign: 'right', padding: '6px 10px', fontVariantNumeric: 'tabular-nums', color: d.probe ? '#334155' : '#cbd5e1' }}>{d.probe || '—'}</td>
                  <td style={{ padding: '6px 0' }}>
                    {d.tracked
                      ? <span style={{ fontSize: 10, color: '#0369a1', background: '#f0f9ff', border: '1px solid #bae6fd', padding: '1px 6px', borderRadius: 99 }}>tracked</span>
                      : <span style={{ fontSize: 10, color: '#92400e', background: '#fffbeb', border: '1px solid #fde68a', padding: '1px 6px', borderRadius: 99 }}>not tracked</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {untracked.length > 0 && (
            <div style={{ fontSize: 11, color: '#64748b', marginTop: 10, lineHeight: 1.55 }}>
              {untracked.length} cited {untracked.length === 1 ? 'business is' : 'businesses are'} not in the campaign. Adding the real ones makes the next run a comparison against who actually shows up.
            </div>
          )}
        </div>
      )}

      <PlatformMatrix
        brands={report.brands}
        groups={[
          {
            title: 'Observed', accent: '#0369a1', metric: 'share of voice',
            hint: 'Real prompts people asked',
            platforms: report.sov_by_platform || [],
            total: report.sov.map(s => ({ brand: s.brand, share: s.share })),
          },
          {
            title: 'Probes', accent: '#6d28d9', metric: 'appearance rate',
            hint: 'Prompts we sent ourselves',
            platforms: report.probe?.by_platform || [],
            total: report.probe?.appearance.map(a => ({ brand: a.brand, share: a.rate })),
          },
        ]}
      />

      <SovTrend trend={trend} />

      {/* Cited pages */}
      <div style={{ ...card, padding: 16 }}>
        <div style={{ fontWeight: 600, marginBottom: 10, fontSize: 13 }}>Top cited pages</div>
        {report.cited_pages.length === 0 ? <div style={{ fontSize: 12, color: '#94a3b8' }}>No cited pages found.</div> : (
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <tbody>
              {report.cited_pages.slice(0, 12).map(p => (
                <tr key={p.url} style={{ borderBottom: '1px solid #f1f5f9' }}>
                  <td style={{ padding: '7px 6px' }}><a href={p.url} target="_blank" rel="noopener noreferrer" style={{ color: p.isClient ? '#15803d' : '#2563eb', fontWeight: p.isClient ? 600 : 400, textDecoration: 'none' }}>{shortUrl(p.url)}</a>{p.isClient && <span style={{ marginLeft: 6, fontSize: 9, fontWeight: 600, color: '#15803d', background: '#f0fdf4', borderRadius: 99, padding: '1px 6px' }}>your site</span>}</td>
                  <td style={{ padding: '7px 6px', textAlign: 'right', color: '#64748b', width: 90 }}>{p.responses} response{p.responses === 1 ? '' : 's'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {report.probe && <ProbeSection probe={report.probe} />}

      {/* AI responses */}
      <div style={{ ...card, padding: 16 }}>
        <div style={{ fontWeight: 600, marginBottom: 4, fontSize: 13 }}>AI Responses <span style={{ fontWeight: 400, color: '#94a3b8', fontSize: 11 }}>— is your client named, and who else is</span></div>
        <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 10 }}>Observed data: prompts real people asked, from DataForSEO LLM Mentions.</div>
        {report.ai_responses.length === 0 ? <div style={{ fontSize: 12, color: '#94a3b8' }}>No responses found. Try adding the client/competitor domains, or top up and re-run.</div> : (
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead><tr style={{ textAlign: 'left', color: '#71717a', fontSize: 10, borderBottom: '1px solid #e2e8f0' }}><th style={{ padding: '6px' }}>Question</th><th style={{ padding: '6px', width: 90 }}>Model</th><th style={{ padding: '6px', width: 80 }}>You?</th><th style={{ padding: '6px' }}>Brands named</th></tr></thead>
            <tbody>
              {report.ai_responses.map((r, i) => (
                <tr key={i} style={{ borderBottom: '1px solid #f1f5f9', verticalAlign: 'top' }}>
                  <td style={{ padding: '7px 6px' }}>{r.question}{r.sources.length > 0 && <div style={{ marginTop: 3, display: 'flex', flexWrap: 'wrap', gap: 4 }}>{r.sources.map((s, j) => s.url ? <a key={j} href={s.url} target="_blank" rel="noopener noreferrer" title={s.title || s.url} style={{ fontSize: 9, color: '#64748b', background: '#f1f5f9', borderRadius: 99, padding: '1px 6px', textDecoration: 'none' }}>{s.domain}</a> : null)}</div>}</td>
                  <td style={{ padding: '7px 6px', color: '#64748b' }}>{r.model}</td>
                  <td style={{ padding: '7px 6px' }}>{r.client_mentioned ? <span style={{ color: '#15803d', fontWeight: 600 }}>✓ Yes</span> : <span style={{ color: '#dc2626', fontWeight: 600 }}>✗ No</span>}</td>
                  <td style={{ padding: '7px 6px', color: '#64748b' }}>{r.brands.join(', ') || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
