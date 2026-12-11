// DataForSEO API v3 helper. Auth is HTTP Basic (login + password from
// app.dataforseo.com/api-access). Live endpoints are POST with a JSON ARRAY
// body of task objects; the useful payload is tasks[0].result[0].
// Verified shapes (2026-07-27):
//   - /appendix/user_data           -> tasks[0].result[0].money.balance  (free)
//   - /ai_optimization/ai_keyword_data/keywords_search_volume/live
//        body:   [{ keywords:[...], location_name, language_name }]
//        result: tasks[0].result[0].items[] { keyword, ai_search_volume, ai_monthly_searches[] }

const BASE = 'https://api.dataforseo.com/v3'

function authHeader(): string {
  const login = process.env.DATAFORSEO_LOGIN
  const password = process.env.DATAFORSEO_PASSWORD
  if (!login || !password) throw new Error('DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD not set in .env.local')
  return 'Basic ' + Buffer.from(`${login}:${password}`).toString('base64')
}

async function dfsPost(endpoint: string, taskArray: any[]): Promise<any> {
  const res = await fetch(`${BASE}${endpoint}`, {
    method: 'POST',
    headers: { Authorization: authHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify(taskArray),
    signal: AbortSignal.timeout(60000),
  })
  if (!res.ok) throw new Error(`DataForSEO ${endpoint} HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
  const json = await res.json()
  if (json.status_code !== 20000) throw new Error(`DataForSEO error ${json.status_code}: ${json.status_message}`)
  return json
}

async function dfsGet(endpoint: string): Promise<any> {
  const res = await fetch(`${BASE}${endpoint}`, { headers: { Authorization: authHeader() }, signal: AbortSignal.timeout(30000) })
  if (!res.ok) throw new Error(`DataForSEO ${endpoint} HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
  const json = await res.json()
  if (json.status_code !== 20000) throw new Error(`DataForSEO error ${json.status_code}: ${json.status_message}`)
  return json
}

// Current prepaid balance in USD. Free call (no units consumed).
export async function getBalance(): Promise<number> {
  const json = await dfsGet('/appendix/user_data')
  const bal = json.tasks?.[0]?.result?.[0]?.money?.balance
  if (typeof bal !== 'number') throw new Error('DataForSEO did not return a balance')
  return bal
}

export type SuggestionItem = {
  keyword: string
  google_search_volume: number | null
  intent: string | null
}

// The two complementary question-starter groups. DataForSEO allows only 8
// filter conditions per call, so we run two calls (16 starters) and merge to
// maximize question coverage — a big unfiltered pull is both pricier and finds
// fewer questions (top keywords by volume are mostly non-questions).
export const QUESTION_WORD_GROUPS = [
  ['how', 'what', 'why', 'when', 'can', 'does', 'is', 'should'],
  ['are', 'do', 'will', 'which', 'who', 'where', 'best', 'cost'],
]

// Real question keywords people search on Google that contain the seed, from
// DataForSEO Labs. Server-side filtered to the given question starters and
// ordered by Google search volume.
export async function keywordSuggestions(
  seed: string,
  questionWords: string[],
  locationName = 'United States',
  languageName = 'English',
  limit = 150,
): Promise<{ items: SuggestionItem[]; cost: number }> {
  const filters: any[] = []
  questionWords.slice(0, 8).forEach((w, i) => {
    if (i) filters.push('or')
    filters.push(['keyword', 'like', `${w} %`])
  })
  const json = await dfsPost('/dataforseo_labs/google/keyword_suggestions/live', [{
    keyword: seed,
    location_name: locationName,
    language_name: languageName,
    include_seed_keyword: false,
    limit,
    order_by: ['keyword_info.search_volume,desc'],
    filters,
  }])
  const raw = json.tasks?.[0]?.result?.[0]?.items || []
  const items: SuggestionItem[] = raw.map((it: any) => ({
    keyword: it.keyword,
    google_search_volume: it.keyword_info?.search_volume ?? null,
    intent: it.search_intent_info?.main_intent ?? null,
  }))
  return { items, cost: json.cost ?? 0 }
}

// Real "People Also Ask" questions from Google's SERP for the seed. Cleaner
// and more natural than keyword suggestions; click_depth expands the PAA tree
// for more questions. Returns question text only (no volume/intent from SERP).
export async function peopleAlsoAsk(
  seed: string,
  locationName = 'United States',
  languageName = 'English',
  clickDepth = 3,
): Promise<{ items: { keyword: string }[]; cost: number }> {
  const json = await dfsPost('/serp/google/organic/live/advanced', [
    { keyword: seed, location_name: locationName, language_name: languageName, people_also_ask_click_depth: clickDepth },
  ])
  const serpItems = json.tasks?.[0]?.result?.[0]?.items || []
  const seen = new Set<string>()
  const out: { keyword: string }[] = []
  for (const block of serpItems) {
    if (block?.type !== 'people_also_ask') continue
    for (const el of block.items || []) {
      const q = el?.title
      if (!q) continue
      const k = q.toLowerCase().trim()
      if (seen.has(k)) continue
      seen.add(k)
      out.push({ keyword: q })
    }
  }
  return { items: out, cost: json.cost ?? 0 }
}

// Real Google Autocomplete question completions. Autocomplete is prefix-based,
// so we query the seed behind each question word and keep completions that
// still mention a core seed word (light relevance guard against drift like
// "roof of my mouth"). Returns question text only (no volume/intent).
const AUTOCOMPLETE_PREFIXES = ['how', 'why', 'what', 'when', 'can', 'is', 'best', 'cost of']

export async function googleAutocomplete(
  seed: string,
  locationName = 'United States',
  languageName = 'English',
): Promise<{ items: { keyword: string }[]; cost: number }> {
  const seedWords = seed.toLowerCase().split(/\s+/).filter(w => w.length > 2)
  const results = await Promise.all(
    AUTOCOMPLETE_PREFIXES.map(async pfx => {
      try {
        const json = await dfsPost('/serp/google/autocomplete/live/advanced', [
          { keyword: `${pfx} ${seed}`, location_name: locationName, language_name: languageName },
        ])
        const items = json.tasks?.[0]?.result?.[0]?.items || []
        return { suggestions: items.map((it: any) => it.suggestion).filter(Boolean) as string[], cost: json.cost ?? 0 }
      } catch {
        return { suggestions: [] as string[], cost: 0 }
      }
    }),
  )
  const seen = new Set<string>()
  const out: { keyword: string }[] = []
  let cost = 0
  for (const r of results) {
    cost += r.cost
    for (const s of r.suggestions) {
      const low = s.toLowerCase()
      if (!seedWords.some(w => low.includes(w))) continue // relevance guard
      const k = low.trim()
      if (seen.has(k)) continue
      seen.add(k)
      out.push({ keyword: s })
    }
  }
  return { items: out, cost }
}

export type AiKeywordItem = {
  keyword: string
  ai_search_volume: number | null
  monthly: { year: number; month: number; ai_search_volume: number }[]
}

// Look up AI search volume + monthly trend for a batch of keywords.
// Returns the raw items plus the run cost DataForSEO charged.
export async function aiKeywordVolume(
  keywords: string[],
  locationName = 'United States',
  languageName = 'English',
): Promise<{ items: AiKeywordItem[]; cost: number }> {
  if (keywords.length === 0) return { items: [], cost: 0 }
  const json = await dfsPost('/ai_optimization/ai_keyword_data/keywords_search_volume/live', [
    { keywords, location_name: locationName, language_name: languageName },
  ])
  const raw = json.tasks?.[0]?.result?.[0]?.items || []
  const items: AiKeywordItem[] = raw.map((it: any) => ({
    keyword: it.keyword,
    ai_search_volume: it.ai_search_volume ?? null,
    monthly: Array.isArray(it.ai_monthly_searches) ? it.ai_monthly_searches : [],
  }))
  return { items, cost: json.cost ?? 0 }
}

export type MentionItem = {
  question: string
  answer: string | null
  platform: string | null
  model_name: string | null
  ai_search_volume: number | null
  sources: { domain: string | null; url: string | null; title: string | null }[]
  brand_entities: string[]
}

// LLM Mentions reverse lookup: given target domains/keywords, return the AI
// questions/answers where they appear, with cited sources + the brands named
// (brand_entities). One request = $0.10 + $0.001/row. platform: 'chat_gpt' |
// 'google' | undefined (both). Verified live 2026-07-27.
// `searchScope` narrows where a target must match, and MUST be an array even
// for one value (a string returns 40501). For a keyword target the accepted
// values are any (default), question, answer, brand_entities and
// fan_out_queries; for a domain or URL target, any, sources and search_results.
// Scoping keywords to ['question'] is what makes a topic pool neutral: the
// questions are selected by subject, not by which brands happen to appear in
// the answers, so every brand faces the same denominator.
//
// WARNING: multiple entries in `targets` are ANDed, not ORed. Verified live
// 2026-12-11: "headstone" returned 3365 rows, "headstone" plus "grave marker"
// returned 9. To union several keywords, call this once per keyword.
export async function searchMentions(
  targets: { domain?: string; keyword?: string; searchScope?: string[] }[],
  opts: { locationName?: string; languageName?: string; platform?: string; limit?: number } = {},
): Promise<{ items: MentionItem[]; cost: number }> {
  const target = targets
    .filter(t => t.domain || t.keyword)
    .map(t => {
      const base = t.domain ? { domain: t.domain } : { keyword: t.keyword }
      return { ...base, search_filter: 'include', ...(t.searchScope ? { search_scope: t.searchScope } : {}) }
    })
  if (target.length === 0) return { items: [], cost: 0 }
  const body: any = {
    target,
    location_name: opts.locationName || 'United States',
    language_name: opts.languageName || 'English',
    limit: opts.limit ?? 100,
  }
  if (opts.platform) body.platform = opts.platform
  const json = await dfsPost('/ai_optimization/llm_mentions/search_mentions/live', [body])
  const raw = json.tasks?.[0]?.result?.[0]?.items || []
  const items: MentionItem[] = raw.map((it: any) => ({
    question: it.question,
    answer: it.answer ?? null,
    platform: it.platform ?? null,
    model_name: it.model_name ?? null,
    ai_search_volume: it.ai_search_volume ?? null,
    sources: Array.isArray(it.sources) ? it.sources.map((s: any) => ({ domain: s.domain ?? null, url: s.url ?? null, title: s.title ?? null })) : [],
    brand_entities: Array.isArray(it.brand_entities) ? it.brand_entities.map((b: any) => (typeof b === 'string' ? b : b?.name)).filter(Boolean) : [],
  }))
  return { items, cost: json.cost ?? 0 }
}

// Rising/falling/flat from the monthly series (latest vs earliest available month).
export function computeTrend(monthly: { year: number; month: number; ai_search_volume: number }[]):
  { trend: string | null; trend_pct: number | null } {
  if (!monthly || monthly.length < 2) return { trend: null, trend_pct: null }
  // API returns newest-first; sort oldest->newest to be safe
  const sorted = [...monthly].sort((a, b) => (a.year - b.year) || (a.month - b.month))
  const first = sorted[0].ai_search_volume
  const last = sorted[sorted.length - 1].ai_search_volume
  if (!first) return { trend: null, trend_pct: null }
  const pct = Math.round(((last - first) / first) * 100)
  const trend = pct >= 10 ? 'rising' : pct <= -10 ? 'falling' : 'flat'
  return { trend, trend_pct: pct }
}
