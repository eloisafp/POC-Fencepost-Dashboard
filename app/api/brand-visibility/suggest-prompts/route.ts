import { NextRequest } from 'next/server'
import { peopleAlsoAsk, keywordSuggestions, QUESTION_WORD_GROUPS } from '../../../../lib/dataforseo/server'

// POST { niche, location_name?, language_name? } -> { prompts: string[], cost }
// Auto-source candidate prompts for a Brand Visibility campaign from the niche,
// reusing the Module 1 Google question sources (PAA + one keyword-suggestions
// group, kept light to control cost). The user edits/adds to these.
export const maxDuration = 60

const norm = (s: string) => s.toLowerCase().trim().replace(/\?+$/, '')

export async function POST(req: NextRequest) {
  try {
    const { niche, location_name, language_name } = await req.json()
    const seed = String(niche || '').trim()
    if (!seed) return Response.json({ error: 'niche is required' }, { status: 400 })
    const loc = String(location_name || 'United States')
    const lang = String(language_name || 'English')

    const [paa, sug] = await Promise.all([
      peopleAlsoAsk(seed, loc, lang, 3),
      keywordSuggestions(seed, QUESTION_WORD_GROUPS[0], loc, lang, 60),
    ])

    const seen = new Set<string>()
    const prompts: string[] = []
    for (const it of [...paa.items, ...sug.items]) {
      const k = norm(it.keyword)
      if (!k || seen.has(k)) continue
      seen.add(k)
      prompts.push(it.keyword)
      if (prompts.length >= 40) break
    }

    return Response.json({ prompts, cost: paa.cost + sug.cost })
  } catch (err: any) {
    console.error('brand-visibility/suggest-prompts error:', err)
    return Response.json({ error: err.message || 'Failed to source prompts' }, { status: 500 })
  }
}
