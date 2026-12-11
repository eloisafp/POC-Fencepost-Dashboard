import { NextRequest } from 'next/server'
import { getBalance, keywordSuggestions, peopleAlsoAsk, googleAutocomplete, aiKeywordVolume, computeTrend, QUESTION_WORD_GROUPS } from '../../../../lib/dataforseo/server'

// POST { seed, location_name?, language_name? }
// -> { results, cost, balance, low_balance }
//
// Module 1 — AI Keyword Research. Candidate questions come from TWO real
// Google sources, merged: People Also Ask (clean, natural questions) +
// Keyword Suggestions (breadth + Google volume/intent). Each is then annotated
// with its AI search volume + monthly trend and ranked by AI volume. No AI
// generation; only exact-duplicate strings are collapsed (no fuzzy dedup).
// Ephemeral by design — nothing is stored; results live only in the response.
export const maxDuration = 120

const MIN_BALANCE = 0.20   // refuse to run below this DataForSEO balance (USD)
const SUGGESTION_LIMIT = 150   // per question-word group

const norm = (s: string) => s.toLowerCase().trim().replace(/\?+$/, '')

// Text-based (no-AI) near-duplicate collapse. Build a signature from each
// keyword's meaningful, lightly-stemmed words (dropping articles/aux verbs
// and word order) so phrasings like "how to repair a leaking roof",
// "how do you repair a roof leak", "how repair roof leak" share one
// signature. Question words (how/what/why…) are kept, so "how to repair a
// roof" and "how much to repair a roof" stay distinct.
const STOP = new Set(['a', 'an', 'the', 'to', 'do', 'does', 'did', 'you', 'your', 'i', 'is', 'are', 'was', 'be', 'of', 'for', 'in', 'on', 'at', 'by', 'my', 'it', 'will', 'would', 'could', 'and', 'or', 'with', 'that', 'this', 'if', 'as', 'me', 'we', 'they', 'from', 'about', 'into'])
const stem = (w: string) => w.replace(/ing$/, '').replace(/ed$/, '').replace(/([^s])s$/, '$1')
function signature(kw: string): string {
  const toks = kw.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean)
  const content = toks.filter(t => !STOP.has(t)).map(stem).filter(Boolean)
  return [...new Set(content)].sort().join(' ')
}

export async function POST(req: NextRequest) {
  try {
    const { seed, location_name, language_name } = await req.json()
    const seedStr = String(seed || '').trim()
    if (!seedStr) return Response.json({ error: 'seed is required' }, { status: 400 })
    const loc = String(location_name || 'United States')
    const lang = String(language_name || 'English')

    // Balance floor guard (free call) — surfaces a warning popup on the client
    let balance = 0
    try {
      balance = await getBalance()
    } catch (e: any) {
      return Response.json({ error: `Could not reach DataForSEO: ${e.message}` }, { status: 502 })
    }
    if (balance < MIN_BALANCE) {
      return Response.json({
        error: `DataForSEO balance is $${balance.toFixed(2)}, below the $${MIN_BALANCE.toFixed(2)} minimum. Add funds and try again.`,
        low_balance: true,
        balance,
      }, { status: 402 })
    }

    // Step 1 — real Google sources in parallel: PAA + Autocomplete + keyword
    // suggestions for BOTH question-word groups (16 starters, max coverage).
    const [paa, auto, ...sugGroups] = await Promise.all([
      peopleAlsoAsk(seedStr, loc, lang, 3),
      googleAutocomplete(seedStr, loc, lang),
      ...QUESTION_WORD_GROUPS.map(words => keywordSuggestions(seedStr, words, loc, lang, SUGGESTION_LIMIT)),
    ])
    const sugItems = sugGroups.flatMap(g => g.items)
    const sourcesCost = paa.cost + auto.cost + sugGroups.reduce((sum, g) => sum + g.cost, 0)

    // Merge candidates. Suggestions carry Google volume + intent; PAA and
    // Autocomplete carry just the question text. A keyword's `source` records
    // every source it came from (paa / google / autocomplete, joined by '+').
    type Cand = { keyword: string; google_search_volume: number | null; intent: string | null; sources: Set<string> }
    const cand = new Map<string, Cand>()
    const addCand = (keyword: string, source: string, gvol: number | null, intent: string | null) => {
      const k = norm(keyword)
      const existing = cand.get(k)
      if (existing) {
        existing.sources.add(source)
        if (existing.google_search_volume == null && gvol != null) existing.google_search_volume = gvol
        if (!existing.intent && intent) existing.intent = intent
      } else {
        cand.set(k, { keyword, google_search_volume: gvol, intent, sources: new Set([source]) })
      }
    }
    for (const s of sugItems) addCand(s.keyword, 'google', s.google_search_volume, s.intent)
    for (const p of paa.items) addCand(p.keyword, 'paa', null, null)
    for (const a of auto.items) addCand(a.keyword, 'autocomplete', null, null)
    const candidates = [...cand.values()]
    if (candidates.length === 0) {
      return Response.json({ error: `No question keywords found on Google for "${seedStr}". Try a broader seed.` }, { status: 404 })
    }

    // Step 2 — AI search volume + monthly trend for the merged candidate set
    const { items: volItems, cost: costVol } = await aiKeywordVolume(candidates.map(c => c.keyword), loc, lang)
    const volByKw = new Map(volItems.map(v => [v.keyword.toLowerCase(), v]))

    // Step 3 — assemble rows
    const rows = candidates.map(c => {
      const v = volByKw.get(c.keyword.toLowerCase())
      const { trend, trend_pct } = computeTrend(v?.monthly || [])
      return {
        keyword: c.keyword,
        ai_search_volume: v?.ai_search_volume ?? null,
        trend,
        trend_pct,
        monthly: v?.monthly || [],
        google_search_volume: c.google_search_volume,
        intent: c.intent,
        sources: [...c.sources],
        is_question: true,
      }
    })

    // Rank by AI volume desc (null/0 last); tie-break shorter keyword first
    rows.sort((a, b) => ((b.ai_search_volume ?? -1) - (a.ai_search_volume ?? -1)) || (a.keyword.length - b.keyword.length))

    // Collapse near-duplicate phrasings: keep the first (highest-volume) row
    // per signature. No AI, no cost.
    const seenSig = new Set<string>()
    const deduped = rows.filter(r => {
      const s = signature(r.keyword)
      if (seenSig.has(s)) return false
      seenSig.add(s)
      return true
    })

    // Nothing is persisted — CSV export on the client is how the user keeps results.
    return Response.json({ results: deduped, cost: sourcesCost + costVol, balance, low_balance: false })
  } catch (err: any) {
    console.error('ai-keyword-research/run error:', err)
    return Response.json({ error: err.message || 'AI keyword research failed' }, { status: 500 })
  }
}
