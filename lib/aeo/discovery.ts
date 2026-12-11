// AEO discovery helpers — Google Custom Search, Reddit page fetch, subreddit
// extraction, URL dedupe, and scoring. No Reddit API, no LLM (scoring is code).

export type RawThread = {
  url: string
  title: string | null
  snippet: string | null
  subreddit: string | null
  source: 'ahrefs' | 'google' | 'both'
  ranks_in_google: boolean
  google_position: number | null
  matched_phrase: string | null
  content?: string | null
  score?: number
}

// Dedup key: host + path only, lowercased, no protocol/query/fragment/trailing slash.
export function normalizeUrl(url: string): string {
  try {
    const u = new URL(url.startsWith('http') ? url : `https://${url}`)
    const host = u.host.replace(/^www\./, '').toLowerCase()
    const path = u.pathname.replace(/\/+$/, '')
    return `${host}${path}`.toLowerCase()
  } catch {
    return url.replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[?#]/)[0].replace(/\/+$/, '').toLowerCase()
  }
}

// "/r/Plumbing/comments/abc/title/" -> "Plumbing"
export function subredditFromUrl(url: string): string | null {
  const m = url.match(/reddit\.com\/r\/([^/?#]+)/i)
  return m ? m[1] : null
}

// A real discussion thread, not a subreddit landing page, user page, or wiki.
export function isRedditThread(url: string): boolean {
  return /reddit\.com\/r\/[^/]+\/comments\//i.test(url)
}

// Google Custom Search JSON API, scoped to reddit.com. One call = one query
// against the 70/day cap. Returns up to 10 results. Throws with a
// quota-specific message on 429 so the caller can surface the limit popup.
export async function googleSearchReddit(
  phrase: string,
  apiKey: string,
  cx: string,
): Promise<{ title: string | null; link: string; snippet: string | null }[]> {
  const q = encodeURIComponent(`${phrase} site:reddit.com`)
  const url = `https://www.googleapis.com/customsearch/v1?key=${apiKey}&cx=${cx}&q=${q}&num=10`
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) })
  if (res.status === 429) throw new Error('GOOGLE_QUOTA')
  if (!res.ok) throw new Error(`Google Search failed (${res.status}): ${(await res.text()).slice(0, 200)}`)
  const json = await res.json()
  return (json.items || []).map((it: any) => ({
    title: it.title ?? null,
    link: it.link,
    snippet: it.snippet ?? null,
  }))
}

// Best-effort plain fetch of a Reddit thread's visible text. Reddit sometimes
// blocks bots; on any failure we return '' and fall back to the search snippet.
export async function fetchRedditText(url: string): Promise<string> {
  try {
    const res = await fetch(url.startsWith('http') ? url : `https://${url}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) FencepostAEO/1.0' },
      signal: AbortSignal.timeout(12000),
    })
    if (!res.ok) return ''
    const html = await res.text()
    return html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&[a-z]+;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 2000)
  } catch {
    return ''
  }
}

// Code-only relevance score. Rewards: already ranking in Google (strongest
// AEO signal, weighted by position), question-shaped titles, and niche/seed
// word overlap in the title.
export function scoreThread(t: RawThread, niche: string, seeds: string[]): number {
  let score = 0

  if (t.ranks_in_google) {
    score += 50
    if (t.google_position != null) score += Math.max(0, 21 - t.google_position) // top of page 1 worth most
  }

  const title = (t.title || '').toLowerCase()
  if (/\?|\b(how|why|what|best|should|is it worth|vs|cost)\b/.test(title)) score += 12

  const words = new Set(
    `${niche} ${seeds.join(' ')}`
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(w => w.length > 3),
  )
  let overlap = 0
  for (const w of words) if (title.includes(w)) overlap++
  score += Math.min(overlap * 3, 18)

  return score
}
