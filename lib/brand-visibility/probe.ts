// Direct probes via OpenRouter.
//
// This is NOT the same kind of data as DataForSEO LLM Mentions. Mentions is
// observed: real prompts real people asked, with AI search volume attached.
// A probe is us sending the prompt ourselves, right now. It tells you what the
// model answers, never how often anyone asks. Keep the two apart in every
// number that reaches a client.
//
// Citations arrive as choices[0].message.annotations[] with type 'url_citation'.
// Verified live 2026-12-11 on all three platforms below. start_index/end_index
// are always 0, so there is no per-sentence attribution, only a flat source
// list per response.

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions'

export type ProbePlatform = {
  id: string
  label: string
  model: string
  maxTokens: number
  /** OpenRouter web plugin config. Omitted where the model searches natively. */
  plugins?: { id: string; max_results?: number }[]
  /** Measured cost per prompt, USD. Live test 2026-12-11, Austin plumber query. */
  costPerPrompt: number
}

// Gemini is deliberately absent. Its native Google grounding returns
// vertexaisearch redirect URLs rather than source domains, and OpenRouter's Exa
// engine returns Exa's results rather than Gemini's own retrieval, so neither
// supports an honest "Gemini cites you" claim. Google AI Overviews are covered
// on the observed side instead. Decision recorded 2026-12-11.
export const PROBE_PLATFORMS: ProbePlatform[] = [
  // Searches natively, no plugin needed. Cheapest by a wide margin.
  { id: 'perplexity', label: 'Perplexity', model: 'perplexity/sonar', maxTokens: 1200, costPerPrompt: 0.0053 },
  // Sonnet 5.5 reasoning is mandatory and cannot be disabled. Below ~4000
  // tokens it spends the whole budget reasoning and returns empty content while
  // still billing. Same trap that broke GBP Posting. Do not lower maxTokens.
  { id: 'claude', label: 'Claude', model: 'anthropic/claude-sonnet-5.5', maxTokens: 4000, plugins: [{ id: 'web', max_results: 5 }], costPerPrompt: 0.0682 },
  // Grok was removed on 2026-12-11. It ignores max_results and bills the
  // retrieved content as input tokens, which measured at $0.2754 a prompt, 52x
  // Perplexity: a 20-prompt run cost $5.51 on Grok alone. It answered no
  // question the other two could not. If it is ever reinstated, price it again
  // first, and surface the per-run total before the box can be ticked.
]

export const probePlatform = (id: string) => PROBE_PLATFORMS.find(p => p.id === id)

export type ProbeCitation = { domain: string | null; url: string | null; title: string | null }
export type ProbeResponse = {
  question: string
  platform: string
  platform_label: string
  answer: string
  citations: ProbeCitation[]
  cost: number
  error?: string
}

const domainOf = (url: string): string | null => {
  try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase() } catch { return null }
}

/** Estimated USD for a probe run, from measured per-prompt costs. */
export function estimateProbeCost(platformIds: string[], promptCount: number): number {
  return platformIds.reduce((sum, id) => sum + (probePlatform(id)?.costPerPrompt ?? 0) * promptCount, 0)
}

async function probeOnce(p: ProbePlatform, question: string, apiKey: string): Promise<ProbeResponse> {
  const base: ProbeResponse = { question, platform: p.id, platform_label: p.label, answer: '', citations: [], cost: 0 }
  try {
    const body: Record<string, unknown> = {
      model: p.model,
      messages: [{ role: 'user', content: question }],
      max_tokens: p.maxTokens,
    }
    if (p.plugins) body.plugins = p.plugins

    const res = await fetch(OPENROUTER_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const json = await res.json()
    if (json.error) return { ...base, error: String(json.error.message || json.error) }

    const msg = json.choices?.[0]?.message
    const annotations: any[] = msg?.annotations || []
    const seen = new Set<string>()
    const citations: ProbeCitation[] = []
    for (const a of annotations) {
      const u = a?.url_citation
      if (!u?.url || seen.has(u.url)) continue
      seen.add(u.url)
      citations.push({ url: u.url, domain: domainOf(u.url), title: u.title || null })
    }
    return {
      ...base,
      answer: msg?.content || '',
      citations,
      cost: Number(json.usage?.cost ?? 0),
    }
  } catch (e: any) {
    return { ...base, error: e?.message || 'probe failed' }
  }
}

/**
 * Run every (platform, question) pair with bounded concurrency.
 * Failures come back as rows carrying `error` rather than throwing, so one bad
 * platform never loses the rest of the run.
 */
export async function runProbes(
  platformIds: string[],
  questions: string[],
  opts: { concurrency?: number } = {},
): Promise<ProbeResponse[]> {
  const apiKey = process.env.OPENROUTER_API_KEY
  if (!apiKey) throw new Error('OPENROUTER_API_KEY is not set')

  const platforms = platformIds.map(probePlatform).filter((p): p is ProbePlatform => !!p)
  const jobs: { p: ProbePlatform; q: string }[] = []
  for (const p of platforms) for (const q of questions) jobs.push({ p, q })

  const out: ProbeResponse[] = []
  const limit = Math.max(1, opts.concurrency ?? 4)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, jobs.length) }, async () => {
      while (next < jobs.length) {
        const job = jobs[next++]
        out.push(await probeOnce(job.p, job.q, apiKey))
      }
    }),
  )
  return out
}
