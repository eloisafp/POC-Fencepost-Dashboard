import { NextRequest } from 'next/server'
import { supabaseServer } from '../../../../lib/keyword-pipeline/server'
import { getBalance, searchMentions, type MentionItem } from '../../../../lib/dataforseo/server'
import { runProbes, PROBE_PLATFORMS, type ProbeResponse } from '../../../../lib/brand-visibility/probe'

// POST { campaign_id } -> full Brand Visibility report + saved snapshot
//
// For the campaign's client + each competitor (as domain targets), pull LLM
// mentions, then aggregate Share of Voice, mentions breakdown, cited
// domains/pages, and the AI responses. Saves a snapshot row for the trend line.
export const maxDuration = 300

const MAX_BRANDS = 6         // brands given a PAID observed lookup (~$0.20 each)
const MAX_TRACKED = 25       // brands matched in answers already fetched (free)
const PER_BRAND_LIMIT = 50   // rows per search_mentions call
const MIN_BALANCE = 0.30
const MAX_PROBE_PROMPTS = 25 // probes are billed per prompt per platform
// Each topic keyword is its own billed request ($0.10 + $0.001/row), so these
// two numbers set the cost of the topic pass: keywords x (0.10 + limit/1000).
const MAX_TOPIC_KEYWORDS = 5
const TOPIC_LIMIT = 100
const estCostPerTopicKeyword = 0.10 + TOPIC_LIMIT * 0.001

// Rough per-brand cost: $0.10 request + rows * $0.001
const estCostPerBrand = 0.10 + PER_BRAND_LIMIT * 0.001

type Brand = { name: string; domain: string | null; isClient: boolean }

/** Pull a bare hostname out of anything URL-shaped. Returns null if it is not one. */
const asDomain = (s: string | null | undefined): string | null => {
  const t = (s || '').trim()
  if (!t) return null
  const host = t.replace(/^https?:\/\//i, '').replace(/^www\./i, '').split(/[/?#\s]/)[0]
  return /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host) ? host.toLowerCase() : null
}
/**
 * Competitors are often pasted as a bare URL into the name field with domain
 * left empty. Untreated that is silently fatal: the URL goes to DataForSEO as a
 * keyword target (matching nothing) and is then searched for inside answer
 * text, so the brand scores zero and inflates everyone else's share.
 */
const normaliseBrand = (rawName: string, rawDomain: string | null, isClient: boolean): Brand => {
  const name = (rawName || '').trim()
  const domain = asDomain(rawDomain) || asDomain(name)
  const nameIsUrl = !!asDomain(name) && /[./]/.test(name)
  const label = nameIsUrl && domain ? domain.replace(/\.[a-z.]+$/i, '').replace(/[-_]+/g, ' ').trim() : name
  return { name: label || domain || name, domain, isClient }
}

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

    // Every tracked brand, client first. The cap below is a COST cap and so
    // applies only to the paid per-brand lookup. Matching a brand inside answers
    // already fetched is free, so probes, the topic pool and the matrix all use
    // the full list: tracking a competitor you discovered costs nothing.
    const competitors: { name: string; domain?: string }[] = Array.isArray(c.competitors) ? c.competitors : []
    const brands: Brand[] = [
      normaliseBrand(c.brand, c.brand_domain || null, true),
      ...competitors.slice(0, MAX_TRACKED - 1).map(cp => normaliseBrand(cp.name, cp.domain || null, false)),
    ].filter(b => b.name || b.domain)

    // Only these are looked up in the observed index, at ~$0.20 each.
    const lookupBrands = brands.slice(0, MAX_BRANDS)

    // A brand with neither a usable domain nor a plausible name can never match
    // and would silently deflate everyone else's share. Surface it instead.
    const unusable = brands.filter(b => !b.domain && b.name.trim().length < 3).map(b => b.name)
    const capped = brands.length > MAX_BRANDS

    // Observed half is optional: a campaign may run probes only, in which case
    // DataForSEO is never touched and its balance is irrelevant.
    const models: string[] = Array.isArray(c.models) ? c.models : []
    const doObserved = models.length > 0

    // A campaign saved before a platform was retired still names it. runProbes
    // drops unknown ids, which would otherwise look like the platform ran and
    // found nothing, so report them instead.
    const savedProbeIds: string[] = Array.isArray(c.probes) ? c.probes : []
    const retiredProbes = savedProbeIds.filter(id => !PROBE_PLATFORMS.some(p => p.id === id))
    const probeIds = savedProbeIds.filter(id => PROBE_PLATFORMS.some(p => p.id === id))
    const allPrompts: string[] = (Array.isArray(c.prompts) ? c.prompts : []).filter(Boolean)

    // Refuse a run that cannot produce data, BEFORE anything is spent or saved.
    // Otherwise it would store a report of zeroes, and a zero meaning "not
    // measured" is indistinguishable from one meaning "not visible" once it is
    // sitting in the report. Say which box is missing instead.
    const doProbes = probeIds.length > 0 && allPrompts.length > 0
    if (!doObserved && !doProbes) {
      const why = probeIds.length === 0
        ? (retiredProbes.length > 0
            ? `the only platform${retiredProbes.length === 1 ? '' : 's'} selected (${retiredProbes.join(', ')}) ${retiredProbes.length === 1 ? 'is' : 'are'} no longer offered`
            : 'no AI platform is selected')
        : 'this campaign has no prompts, and probes need prompts to send'
      return Response.json({
        error: `Nothing to run: ${why}. Add prompts and tick a probe platform, or tick ChatGPT or Google AI Overview to use the observed index. Nothing was run or billed.`,
        nothing_to_run: true,
      }, { status: 400 })
    }

    const topicKeywords: string[] = (Array.isArray(c.topic_keywords) ? c.topic_keywords : [])
      .map((k: unknown) => String(k || '').trim()).filter(Boolean)

    let balance = 0
    let cost = 0
    const perBrandItems: { brand: Brand; items: MentionItem[] }[] = []
    let topicItems: MentionItem[] = []
    let topicError: string | null = null

    if (doObserved) {
      // Balance guard
      try { balance = await getBalance() } catch (e: any) {
        return Response.json({ error: `Could not reach DataForSEO: ${e.message}` }, { status: 502 })
      }
      const topicCount = Math.min(topicKeywords.length, MAX_TOPIC_KEYWORDS)
      const estCost = lookupBrands.length * estCostPerBrand + topicCount * estCostPerTopicKeyword
      if (balance < Math.max(MIN_BALANCE, estCost)) {
        return Response.json({
          error: `DataForSEO balance is $${balance.toFixed(2)} — this run needs about $${estCost.toFixed(2)} (${lookupBrands.length} brands, ${topicCount} topic keyword${topicCount === 1 ? '' : 's'}). Add funds and try again.`,
          low_balance: true, balance, est_cost: estCost,
        }, { status: 402 })
      }

      // Honour the platform choice. Omitting `platform` returns both, so only
      // send it when exactly one is ticked.
      const platform = models.length === 1 ? models[0] : undefined

      // Pass 1, the topic pool. Questions selected by subject, so the
      // denominator is identical for every brand. This is what share of voice
      // is computed from when it is available.
      // One request per keyword. Targets within a single request are ANDed, so
      // sending them together returns only questions containing every keyword
      // (verified live 2026-12-11: "headstone" 3365 rows, "headstone" plus
      // "grave marker" 9 rows). Union the separate results instead.
      if (topicKeywords.length > 0) {
        const seen = new Set<string>()
        for (const k of topicKeywords.slice(0, MAX_TOPIC_KEYWORDS)) {
          try {
            const { items, cost: c1 } = await searchMentions(
              [{ keyword: k, searchScope: ['question'] }],
              { locationName: c.country, platform, limit: TOPIC_LIMIT },
            )
            cost += c1
            for (const it of items) {
              const key = `${(it.question || '').toLowerCase()}|${it.model_name || ''}`
              if (seen.has(key)) continue
              seen.add(key)
              topicItems.push(it)
            }
          } catch (e: any) {
            topicError = e?.message || `Topic lookup failed for "${k}"`
          }
        }
      }

      // Pass 2, per-brand reverse lookup. Good at finding where a brand is
      // cited and which pages AI pulls from. NOT a fair basis for share,
      // because the pool is assembled from the brands themselves.
      for (const b of lookupBrands) {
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

    const client = brands.find(b => b.isClient)!

    // Share of voice comes from the topic pool when there is one. Falling back
    // to the brand union is flagged, because in that pool a brand's share is
    // partly an artefact of it having supplied the responses being counted.
    const sovPool = topicItems.length > 0 ? topicItems : responses
    const sovBasis: 'topic' | 'brand_union' = topicItems.length > 0 ? 'topic' : 'brand_union'

    const mentions: Record<string, number> = {}
    brands.forEach(b => { mentions[b.name] = 0 })
    let onlyClient = 0, both = 0, onlyComp = 0
    for (const r of sovPool) {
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
      // share: of all brand mentions counted, how many were this brand. Sums to 100.
      share: totalMentions ? Math.round((mentions[b.name] / totalMentions) * 1000) / 10 : 0,
      // rate: of the answers in the pool, how many named this brand. Does not
      // sum to 100, because brands co-occur. Easier to defend out loud.
      rate: sovPool.length ? Math.round((mentions[b.name] / sovPool.length) * 1000) / 10 : 0,
    })).sort((a, b) => b.mentions - a.mentions)
    const clientSov = sov.find(s => s.isClient)?.share ?? 0 // observed-pool figure, kept inside results.sov

    // Per-platform breakdown of the observed half. 'google' always comes back
    // as google_ai_overview, so label it for what it is.
    const obsLabel = (r: MentionItem) => {
      const p = (r.platform || '').toLowerCase()
      if (p === 'chat_gpt') return 'ChatGPT'
      if (p === 'google') return 'Google AI Overview'
      return r.model_name || r.platform || 'Unknown'
    }
    const obsPlatforms = [...new Set(sovPool.map(obsLabel))].sort()
    const sovByPlatform = obsPlatforms.map(platform => {
      const subset = sovPool.filter(r => obsLabel(r) === platform)
      const counts: Record<string, number> = {}
      brands.forEach(b => { counts[b.name] = 0 })
      for (const r of subset) brands.filter(b => brandPresent(b, r)).forEach(b => { counts[b.name]++ })
      const tot = Object.values(counts).reduce((a, b) => a + b, 0)
      return {
        platform,
        responses: subset.length,
        shares: brands.map(b => ({
          brand: b.name,
          mentions: counts[b.name],
          share: tot ? Math.round((counts[b.name] / tot) * 1000) / 10 : 0,
        })),
      }
    })

    // Cited domains and pages are counts, not shares, so the widest pool is the
    // most useful: both passes together, deduped by question.
    const citeSeen = new Set<string>()
    const citePool = [...sovPool, ...responses].filter(r => {
      const k = `${(r.question || '').toLowerCase()}|${r.model_name || ''}`
      if (citeSeen.has(k)) return false
      citeSeen.add(k)
      return true
    })
    const domCount = new Map<string, number>()
    const pageCount = new Map<string, number>()
    for (const r of citePool) {
      const seenDom = new Set<string>(), seenPage = new Set<string>()
      for (const s of r.sources || []) {
        if (s.domain && !seenDom.has(s.domain)) { seenDom.add(s.domain); domCount.set(s.domain, (domCount.get(s.domain) || 0) + 1) }
        if (s.url && !seenPage.has(s.url)) { seenPage.add(s.url); pageCount.set(s.url, (pageCount.get(s.url) || 0) + 1) }
      }
    }
    const citedDomains = [...domCount.entries()].map(([domain, responses]) => ({ domain, responses, isClient: domMatch(domain, client.domain) })).sort((a, b) => b.responses - a.responses).slice(0, 25)
    const citedPages = [...pageCount.entries()].map(([url, responses]) => ({ url, responses, isClient: domMatch((url.replace(/^https?:\/\//, '').split('/')[0]), client.domain) })).sort((a, b) => b.responses - a.responses).slice(0, 25)

    // Listed from the same pool the percentages come from, so the table
    // reconciles with the matrix above it.
    const aiResponses = sovPool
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
    let probe: Record<string, unknown> | null = null
    const pDom = new Map<string, number>()

    if (doProbes) {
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
          by_platform: [...new Set(ok.map(r => r.platform_label))].sort().map(platform => {
            const subset = ok.filter(r => r.platform_label === platform)
            return {
              platform,
              responses: subset.length,
              shares: brands.map(b => {
                const hits = subset.filter(r => brandPresent(b, { answer: r.answer, sources: r.citations })).length
                return {
                  brand: b.name,
                  mentions: hits,
                  // Appearance rate: share of this platform's answers naming the
                  // brand. NOT share of voice, and not comparable with it.
                  share: subset.length ? Math.round((hits / subset.length) * 1000) / 10 : 0,
                }
              }),
            }
          }),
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

    // ---- Headline figure -------------------------------------------------
    // Probes first when they ran. Every brand faced the same prompts, so the
    // denominator is identical by construction, and prompts can be written for
    // a local market where the observed index has nothing. Topic pool next.
    // The brand union is last and is never presented as comparable.
    const probeOk = !!probe && !probe.error && Number(probe.responses_count || 0) > 0
    const headlineBasis: 'probe' | 'topic' | 'brand_union' = probeOk ? 'probe' : sovBasis

    type HeadlineRow = { brand: string; isClient: boolean; value: number; hits: number }
    const headlineRows: HeadlineRow[] = probeOk
      ? (probe!.appearance as { brand: string; isClient: boolean; appearances: number; rate: number }[])
          .map(a => ({ brand: a.brand, isClient: a.isClient, value: a.rate, hits: a.appearances }))
      : sov.map(s => ({ brand: s.brand, isClient: s.isClient, value: s.share, hits: s.mentions }))

    const headline = {
      basis: headlineBasis,
      // What the number means, so the report never has to guess a label.
      metric: probeOk ? 'Named in' : 'Share of voice',
      denominator: probeOk ? Number(probe!.responses_count) : sovPool.length,
      denominator_label: probeOk ? 'answers to your prompts' : 'answers in the pool',
      reliable: headlineBasis !== 'brand_union',
      rows: headlineRows.sort((a, b) => b.value - a.value),
    }
    const headlineClient = headline.rows.find(r => r.isClient)?.value ?? 0

    // ---- Competitors AI actually cites -----------------------------------
    // The tracked competitor list is a guess made when the campaign was set up.
    // These are the domains AI pulled from, minus platforms and directories,
    // which is evidence rather than assumption. Tracked ones are marked so the
    // gap between the two lists is visible.
    const PLATFORMS = new Set([
      'google.com', 'youtube.com', 'facebook.com', 'instagram.com', 'linkedin.com', 'reddit.com',
      'x.com', 'twitter.com', 'tiktok.com', 'pinterest.com', 'quora.com', 'wikipedia.org',
      'yelp.com', 'bbb.org', 'angi.com', 'angieslist.com', 'thumbtack.com', 'homeadvisor.com',
      'nextdoor.com', 'tripadvisor.com', 'mapquest.com', 'yellowpages.com', 'manta.com',
      'chamberofcommerce.com', 'expertise.com', 'birdeye.com', 'amazon.com', 'etsy.com',
      'findagrave.com', 'legacy.com', 'apple.com', 'bing.com', 'yahoo.com', 'msn.com',
    ])
    const isPlatform = (d: string) => PLATFORMS.has(d) || [...PLATFORMS].some(p => d.endsWith('.' + p))
    const trackedDomains = brands.map(b => b.domain).filter(Boolean) as string[]

    const discMap = new Map<string, { observed: number; probe: number }>()
    for (const [d, n] of domCount) {
      discMap.set(d, { observed: n, probe: 0 })
    }
    for (const [d, n] of pDom) {
      const cur = discMap.get(d) || { observed: 0, probe: 0 }
      cur.probe += n
      discMap.set(d, cur)
    }
    const competitorDiscovery = [...discMap.entries()]
      .map(([domain, v]) => ({
        domain,
        observed: v.observed,
        probe: v.probe,
        total: v.observed + v.probe,
        tracked: trackedDomains.some(t => domMatch(domain, t)),
        isClient: domMatch(domain, client.domain),
      }))
      .filter(d => !d.isClient && !isPlatform(d.domain))
      .sort((a, b) => b.total - a.total)
      .slice(0, 20)

    const results = {
      headline,
      competitor_discovery: competitorDiscovery,
      brands: brands.map(b => ({ name: b.name, domain: b.domain, isClient: b.isClient })),
      sov, mentions_breakdown: { onlyClient, both, onlyComp }, total_mentions: totalMentions,
      cited_domains: citedDomains, cited_pages: citedPages, ai_responses: aiResponses,
      sov_by_platform: sovByPlatform,
      sov_basis: sovBasis,
      topic_keywords: topicKeywords.slice(0, MAX_TOPIC_KEYWORDS),
      topic_pool_size: topicItems.length,
      topic_error: topicError,
      brand_lookup_responses: responses.length,
      capped,
      retired_probes: retiredProbes,
      tracked_count: brands.length,
      looked_up_count: lookupBrands.length,
      probe,
      unusable_brands: unusable,
    }

    // Save snapshot for the trend line
    const { data: run } = await sb.from('brand_radar_runs')
      // client_sov stores the headline figure, so results.headline.basis must be
      // read alongside it: comparing runs computed on different bases is not a
      // trend, it is two different measurements plotted on one line.
      .insert({ campaign_id, client_sov: headlineClient, total_mentions: totalMentions, cost, results })
      .select('id, created_at').single()

    return Response.json({ run_id: run?.id, created_at: run?.created_at, client_sov: headlineClient, cost, balance, ...results })
  } catch (err: any) {
    console.error('brand-visibility/run error:', err)
    return Response.json({ error: err.message || 'Brand visibility run failed' }, { status: 500 })
  }
}
