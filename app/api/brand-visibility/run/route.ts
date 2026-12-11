import { NextRequest } from 'next/server'
import { supabaseServer } from '../../../../lib/keyword-pipeline/server'
import { getBalance, searchMentions, type MentionItem } from '../../../../lib/dataforseo/server'
import { runProbes, type ProbeResponse } from '../../../../lib/brand-visibility/probe'

// POST { campaign_id } -> full Brand Visibility report + saved snapshot
//
// For the campaign's client + each competitor (as domain targets), pull LLM
// mentions, then aggregate Share of Voice, mentions breakdown, cited
// domains/pages, and the AI responses. Saves a snapshot row for the trend line.
export const maxDuration = 300

const MAX_BRANDS = 6         // client + up to 5 competitors per run (cost cap)
const PER_BRAND_LIMIT = 50   // rows per search_mentions call
const MIN_BALANCE = 0.30
const MAX_PROBE_PROMPTS = 25 // probes are billed per prompt per platform

// Rough per-brand cost: $0.10 request + rows * $0.001
const estCostPerBrand = 0.10 + PER_BRAND_LIMIT * 0.001

type Brand = { name: string; domain: string | null; isClient: boolean }

const domMatch = (srcDomain: string | null, brandDomain: string | null) => {
  if (!srcDomain || !brandDomain) return false
  const b = brandDomain.replace(/^https?:\/\//, '').replace(/^www\./, '').toLowerCase()
  return srcDomain.replace(/^www\./, '').toLowerCase().endsWith(b)
}
const nameInEntities = (name: string, entities: string[]) => {
  const n = name.toLowerCase()
  return entities.some(e => e.toLowerCase().includes(n) || n.includes(e.toLowerCase()))
}
// brand_entities is ChatGPT-only, so Google AI Overview rows carry none. Match
// the answer text as well or every brand named in an AI Overview is missed.
const nameInText = (name: string, text: string) => {
  const n = name.trim()
  if (n.length < 3 || !text) return false
  return new RegExp(`(^|[^\\p{L}\\p{N}])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\p{L}\\p{N}]|$)`, 'iu').test(text)
}
/** A tracked brand counts as present if named in entities, named in the answer, or its domain is cited. */
const brandPresent = (b: Brand, r: { brand_entities?: string[]; answer?: string | null; sources?: { domain: string | null }[] }) =>
  nameInEntities(b.name, r.brand_entities || []) ||
  nameInText(b.name, r.answer || '') ||
  !!(b.domain && (r.sources || []).some(s => domMatch(s.domain, b.domain)))

export async function POST(req: NextRequest) {
  const sb = supabaseServer()
  try {
    const { campaign_id } = await req.json()
    if (!campaign_id) return Response.json({ error: 'campaign_id is required' }, { status: 400 })

    const { data: c, error: cErr } = await sb.from('brand_radar_campaigns').select('*').eq('id', campaign_id).single()
    if (cErr || !c) return Response.json({ error: 'Campaign not found' }, { status: 404 })

    // Tracked brands: client first, then competitors (capped)
    const competitors: { name: string; domain?: string }[] = Array.isArray(c.competitors) ? c.competitors : []
    const brands: Brand[] = [
      { name: c.brand, domain: c.brand_domain || null, isClient: true },
      ...competitors.slice(0, MAX_BRANDS - 1).map(cp => ({ name: cp.name, domain: cp.domain || null, isClient: false })),
    ].filter(b => b.name || b.domain)
    const capped = competitors.length > MAX_BRANDS - 1

    // Observed half is optional: a campaign may run probes only, in which case
    // DataForSEO is never touched and its balance is irrelevant.
    const models: string[] = Array.isArray(c.models) ? c.models : []
    const doObserved = models.length > 0

    let balance = 0
    let cost = 0
    const perBrandItems: { brand: Brand; items: MentionItem[] }[] = []

    if (doObserved) {
      // Balance guard
      try { balance = await getBalance() } catch (e: any) {
        return Response.json({ error: `Could not reach DataForSEO: ${e.message}` }, { status: 502 })
      }
      const estCost = brands.length * estCostPerBrand
      if (balance < Math.max(MIN_BALANCE, estCost)) {
        return Response.json({
          error: `DataForSEO balance is $${balance.toFixed(2)} — this run needs about $${estCost.toFixed(2)} (${brands.length} brands). Add funds and try again.`,
          low_balance: true, balance, est_cost: estCost,
        }, { status: 402 })
      }

      // Honour the platform choice. Omitting `platform` returns both, so only
      // send it when exactly one is ticked.
      const platform = models.length === 1 ? models[0] : undefined

      // Query mentions per brand (prefer domain target; fall back to brand name)
      for (const b of brands) {
        const target = b.domain ? [{ domain: b.domain }] : [{ keyword: b.name }]
        try {
          const { items, cost: c2 } = await searchMentions(target, { locationName: c.country, platform, limit: PER_BRAND_LIMIT })
          cost += c2
          perBrandItems.push({ brand: b, items })
        } catch {
          perBrandItems.push({ brand: b, items: [] })
        }
      }
    }

    // Union of unique responses (dedup by question|model), keep richest brand_entities
    const respMap = new Map<string, MentionItem>()
    for (const { items } of perBrandItems) {
      for (const it of items) {
        const key = `${(it.question || '').toLowerCase()}|${it.model_name || ''}`
        const existing = respMap.get(key)
        if (!existing) respMap.set(key, it)
        else if ((it.brand_entities?.length || 0) > (existing.brand_entities?.length || 0)) respMap.set(key, it)
      }
    }
    const responses = [...respMap.values()]

    // Per-brand mentions + only-you/both/only-competitor from brand_entities
    const mentions: Record<string, number> = {}
    brands.forEach(b => { mentions[b.name] = 0 })
    let onlyClient = 0, both = 0, onlyComp = 0
    const client = brands.find(b => b.isClient)!
    for (const r of responses) {
      const present = brands.filter(b => brandPresent(b, r))
      present.forEach(b => { mentions[b.name]++ })
      const clientIn = present.some(b => b.isClient)
      const compIn = present.some(b => !b.isClient)
      if (clientIn && compIn) both++
      else if (clientIn) onlyClient++
      else if (compIn) onlyComp++
    }
    const totalMentions = Object.values(mentions).reduce((a, b) => a + b, 0)
    const sov = brands.map(b => ({
      brand: b.name, isClient: b.isClient, mentions: mentions[b.name],
      share: totalMentions ? Math.round((mentions[b.name] / totalMentions) * 1000) / 10 : 0,
    })).sort((a, b) => b.mentions - a.mentions)
    const clientSov = sov.find(s => s.isClient)?.share ?? 0

    // Cited domains + pages across all responses
    const domCount = new Map<string, number>()
    const pageCount = new Map<string, number>()
    for (const r of responses) {
      const seenDom = new Set<string>(), seenPage = new Set<string>()
      for (const s of r.sources || []) {
        if (s.domain && !seenDom.has(s.domain)) { seenDom.add(s.domain); domCount.set(s.domain, (domCount.get(s.domain) || 0) + 1) }
        if (s.url && !seenPage.has(s.url)) { seenPage.add(s.url); pageCount.set(s.url, (pageCount.get(s.url) || 0) + 1) }
      }
    }
    const citedDomains = [...domCount.entries()].map(([domain, responses]) => ({ domain, responses, isClient: domMatch(domain, client.domain) })).sort((a, b) => b.responses - a.responses).slice(0, 25)
    const citedPages = [...pageCount.entries()].map(([url, responses]) => ({ url, responses, isClient: domMatch((url.replace(/^https?:\/\//, '').split('/')[0]), client.domain) })).sort((a, b) => b.responses - a.responses).slice(0, 25)

    // AI responses list (top by volume), with which tracked brands appear + sources
    const aiResponses = responses
      .sort((a, b) => (b.ai_search_volume ?? 0) - (a.ai_search_volume ?? 0))
      .slice(0, 50)
      .map(r => ({
        question: r.question,
        model: r.model_name || r.platform,
        ai_search_volume: r.ai_search_volume,
        client_mentioned: brandPresent(client, r),
        brands: brands.filter(b => brandPresent(b, r)).map(b => b.name),
        sources: (r.sources || []).slice(0, 6),
      }))

    // ---- Direct probes (OpenRouter) -------------------------------------
    // Separate source, separate numbers. These say what a model answers when
    // we ask it, not how often anyone asks. Never folded into `sov`.
    const probeIds: string[] = Array.isArray(c.probes) ? c.probes : []
    const allPrompts: string[] = (Array.isArray(c.prompts) ? c.prompts : []).filter(Boolean)
    let probe: Record<string, unknown> | null = null

    if (probeIds.length > 0 && allPrompts.length > 0) {
      const prompts = allPrompts.slice(0, MAX_PROBE_PROMPTS)
      let probeResponses: ProbeResponse[] = []
      try {
        probeResponses = await runProbes(probeIds, prompts)
      } catch (e: any) {
        probe = { error: e?.message || 'Probe run failed', platforms: probeIds, prompts_used: 0 }
      }

      if (!probe) {
        const probeCost = probeResponses.reduce((s, r) => s + (r.cost || 0), 0)
        const ok = probeResponses.filter(r => !r.error)
        const failed = probeResponses.filter(r => r.error)

        const pMentions: Record<string, number> = {}
        brands.forEach(b => { pMentions[b.name] = 0 })
        const pDom = new Map<string, number>()
        for (const r of ok) {
          const asItem = { answer: r.answer, sources: r.citations }
          brands.filter(b => brandPresent(b, asItem)).forEach(b => { pMentions[b.name]++ })
          const seen = new Set<string>()
          for (const ct of r.citations) {
            if (ct.domain && !seen.has(ct.domain)) { seen.add(ct.domain); pDom.set(ct.domain, (pDom.get(ct.domain) || 0) + 1) }
          }
        }
        const pTotal = Object.values(pMentions).reduce((a, b) => a + b, 0)

        probe = {
          platforms: probeIds,
          prompts_used: prompts.length,
          capped: allPrompts.length > MAX_PROBE_PROMPTS,
          cost: Math.round(probeCost * 10000) / 10000,
          failures: failed.length,
          appearance: brands.map(b => ({
            brand: b.name, isClient: b.isClient, appearances: pMentions[b.name],
            rate: ok.length ? Math.round((pMentions[b.name] / ok.length) * 1000) / 10 : 0,
          })).sort((a, b) => b.appearances - a.appearances),
          total_appearances: pTotal,
          responses_count: ok.length,
          cited_domains: [...pDom.entries()]
            .map(([domain, responses]) => ({ domain, responses, isClient: domMatch(domain, client.domain) }))
            .sort((a, b) => b.responses - a.responses).slice(0, 25),
          responses: ok.slice(0, 60).map(r => ({
            question: r.question,
            platform: r.platform_label,
            client_mentioned: brandPresent(client, { answer: r.answer, sources: r.citations }),
            brands: brands.filter(b => brandPresent(b, { answer: r.answer, sources: r.citations })).map(b => b.name),
            citations: r.citations.slice(0, 6),
          })),
        }
        cost += probeCost
      }
    }

    const results = {
      brands: brands.map(b => ({ name: b.name, domain: b.domain, isClient: b.isClient })),
      sov, mentions_breakdown: { onlyClient, both, onlyComp }, total_mentions: totalMentions,
      cited_domains: citedDomains, cited_pages: citedPages, ai_responses: aiResponses,
      capped, probe,
    }

    // Save snapshot for the trend line
    const { data: run } = await sb.from('brand_radar_runs')
      .insert({ campaign_id, client_sov: clientSov, total_mentions: totalMentions, cost, results })
      .select('id, created_at').single()

    return Response.json({ run_id: run?.id, created_at: run?.created_at, client_sov: clientSov, cost, balance, ...results })
  } catch (err: any) {
    console.error('brand-visibility/run error:', err)
    return Response.json({ error: err.message || 'Brand visibility run failed' }, { status: 500 })
  }
}
