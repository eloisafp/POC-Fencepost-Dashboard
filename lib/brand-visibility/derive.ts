// Derive client-specific, LOCAL prompts for a Brand Visibility campaign.
//
// Why this exists: generic prompts measure the wrong market. A national
// question like "best headstone companies" is answered with national brands,
// so a regional client scores zero no matter how visible it actually is. The
// prompts have to name the services the client sells and the places it sells
// them, which means reading the client's own sources rather than a niche
// string.
//
// Source order is deliberate. The intake form is read first because it states
// intent: service lines, service areas, the words the client uses. The website
// is read second and WINS on services, because intake forms go stale and the
// site is what the business is actually selling today. Where the two disagree
// we surface the disagreement rather than silently picking one, since a
// service dropped from the site may be a positioning change worth knowing
// about, or an intake form nobody updated.

// Self-contained on purpose. An earlier version imported the SEO Assessment
// crawler, which lives only on the local branch, so the deployed build could
// not compile. This module only needs titles, headings and a little text, so
// it carries its own small crawler rather than coupling the two modules.

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions'
const UA = 'Mozilla/5.0 (compatible; FencepostBrandVisibility/1.0)'

export type CrawledPage = {
  url: string
  kind: 'home' | 'service' | 'location' | 'about' | 'contact' | 'other'
  title: string | null
  h1s: string[]
  text_excerpt: string
}
export type CrawlResult = {
  base_url: string
  pages: CrawledPage[]
  nav_links: string[]
  warnings: string[]
}

const stripTags = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()

const classify = (url: string): CrawledPage['kind'] => {
  const p = url.toLowerCase()
  if (/\/(contact)/.test(p)) return 'contact'
  if (/\/(about|our-story|who-we-are)/.test(p)) return 'about'
  if (/\/(areas?-we-serve|service-areas?|locations?|cities)/.test(p)) return 'location'
  if (/\/(services?|products?|what-we-do|solutions|monuments?|insulation|landscape|masonry|supply)/.test(p)) return 'service'
  return 'other'
}

async function getPage(url: string): Promise<{ html: string; finalUrl: string } | null> {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,*/*;q=0.8' }, redirect: 'follow' })
    if (!res.ok) return null
    const ct = res.headers.get('content-type') || ''
    if (!/html/i.test(ct)) return null
    return { html: (await res.text()).slice(0, 400_000), finalUrl: res.url || url }
  } catch { return null }
}

function parsePage(url: string, html: string): CrawledPage {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').trim() || null
  const h1s = [...html.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi)].map(m => stripTags(m[1])).filter(Boolean).slice(0, 4)
  const h2s = [...html.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/gi)].map(m => stripTags(m[1])).filter(Boolean).slice(0, 12)
  const body = stripTags(html)
  return {
    url,
    kind: classify(url),
    title,
    h1s: h1s.length ? h1s : h2s.slice(0, 2),
    // Headings carry the service names; body text carries the places served.
    text_excerpt: (h2s.length ? 'Sections: ' + h2s.join(' | ') + '. ' : '') + body.slice(0, 1600),
  }
}

// Breadth-first over same-host links, biased toward pages that look like
// services or service areas, capped hard so one campaign edit never turns into
// a site-wide crawl.
export async function crawlSiteLite(websiteUrl: string, maxPages = 12): Promise<CrawlResult> {
  const warnings: string[] = []
  const base = String(websiteUrl || '').replace(/\/+$/, '')
  const home = await getPage(base)
  if (!home) {
    return { base_url: base, pages: [], nav_links: [], warnings: ['Homepage could not be fetched'] }
  }
  const origin = home.finalUrl.replace(/^(https?:\/\/[^/]+).*$/, '$1')
  const host = origin.replace(/^https?:\/\//, '').replace(/^www\./, '')

  const homePage = parsePage(home.finalUrl, home.html)
  homePage.kind = 'home'
  const pages: CrawledPage[] = [homePage]

  const hrefs = [...home.html.matchAll(/<a[^>]+href=["']([^"']+)["']/gi)].map(m => m[1])
  const seen = new Set<string>([home.finalUrl.replace(/\/+$/, '')])
  const queue: string[] = []
  const navLinks: string[] = []

  for (const h of hrefs) {
    if (/^(mailto:|tel:|javascript:|#)/i.test(h)) continue
    let abs: string
    try { abs = new URL(h, origin).toString().split('#')[0].replace(/\/+$/, '') } catch { continue }
    const aHost = abs.replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0]
    if (aHost !== host) continue
    if (/\.(jpg|jpeg|png|gif|svg|webp|pdf|zip|mp4|css|js)$/i.test(abs)) continue
    if (seen.has(abs)) continue
    seen.add(abs)
    navLinks.push(abs.replace(origin, '') || '/')
    queue.push(abs)
  }

  const rank = (u: string) => {
    const k = classify(u)
    return k === 'service' ? 0 : k === 'location' ? 1 : k === 'about' ? 2 : k === 'contact' ? 3 : 4
  }
  queue.sort((a, b) => rank(a) - rank(b))

  for (const u of queue.slice(0, maxPages - 1)) {
    const got = await getPage(u)
    if (!got) { warnings.push(`Could not fetch ${u}`); continue }
    pages.push(parsePage(u, got.html))
  }
  if (queue.length > maxPages - 1) warnings.push(`Crawl stopped at ${maxPages} pages; ${queue.length - (maxPages - 1)} same-site links were not read.`)

  return { base_url: origin, pages, nav_links: navLinks.slice(0, 60), warnings }
}

export type DerivedService = { name: string; source: 'intake' | 'website' | 'both' }
export type DerivedPrompt = { text: string; service: string; location: string | null }

export type PromptPlan = {
  services: DerivedService[]
  locations: { name: string; source: 'intake' | 'website' | 'both' }[]
  only_in_intake: string[]  // claimed in intake, not found on the site: possibly stale
  only_on_site: string[]    // live on the site, missing from intake: intake needs updating
  prompts: DerivedPrompt[]
  notes: string[]
}

// Google Docs export, same mechanism as /api/fetch-gdoc. Requires the doc to be
// link-viewable; a private doc returns Google's HTML sign-in page rather than
// an error, so that case is detected explicitly instead of being fed to the
// model as if it were intake content.
export async function fetchIntakeText(url: string): Promise<{ text: string; error: string | null }> {
  const m = String(url || '').match(/\/d\/([a-zA-Z0-9_-]+)/)
  if (!m) return { text: '', error: 'Intake link is not a Google Doc URL' }
  try {
    const res = await fetch(`https://docs.google.com/document/d/${m[1]}/export?format=txt`)
    if (!res.ok) return { text: '', error: `Intake form not readable (HTTP ${res.status}). It must be shared as "anyone with the link can view".` }
    const text = (await res.text()).trim()
    if (/^\s*<(!doctype|html)/i.test(text)) {
      return { text: '', error: 'Intake form is private. Share it as "anyone with the link can view" to use it here.' }
    }
    return { text, error: null }
  } catch (e: any) {
    return { text: '', error: e?.message || 'Failed to fetch intake form' }
  }
}

// Compact the crawl into something worth paying tokens for: what each page is
// and what it says it does. Service and location pages carry the signal.
function summariseCrawl(crawl: CrawlResult): string {
  const pick = (kinds: string[], n: number) => crawl.pages.filter(p => kinds.includes(p.kind)).slice(0, n)
  const lines: string[] = [`Site: ${crawl.base_url}`]
  const home = crawl.pages.find(p => p.kind === 'home')
  if (home) {
    lines.push(`HOME title: ${home.title || '(none)'}`)
    if (home.h1s.length) lines.push(`HOME h1: ${home.h1s.join(' | ')}`)
    if (home.text_excerpt) lines.push(`HOME text: ${home.text_excerpt.slice(0, 1200)}`)
  }
  if (crawl.nav_links.length) lines.push(`NAV: ${crawl.nav_links.slice(0, 40).join(' | ')}`)
  for (const p of pick(['service'], 12)) {
    lines.push(`SERVICE PAGE ${p.url} :: ${p.title || ''} :: ${p.h1s.join(' / ')} :: ${(p.text_excerpt || '').slice(0, 400)}`)
  }
  for (const p of pick(['location'], 12)) {
    lines.push(`LOCATION PAGE ${p.url} :: ${p.title || ''} :: ${p.h1s.join(' / ')}`)
  }
  for (const p of pick(['about', 'contact'], 2)) {
    lines.push(`${p.kind.toUpperCase()} ${p.url} :: ${(p.text_excerpt || '').slice(0, 500)}`)
  }
  return lines.join('\n')
}

const SYSTEM = `You build prompts for testing whether an AI assistant names a local business.

You are given a client's intake form and a crawl of their website. Extract what they sell and where, then write prompts a real buyer would type into ChatGPT or Perplexity.

RULES
- The WEBSITE wins on services. Intake forms go stale. If a service appears only in the intake form, list it under only_in_intake and do NOT build prompts for it.
- Every prompt must name a real place (city, metro, county or state the client actually serves). A prompt with no location measures the national market and is useless here.
- Cover every service line the website confirms, not just the most obvious one.
- Write how buyers talk, not how SEOs write. "Who installs granite headstones near Brainerd MN?" not "granite headstones Brainerd".
- Never name the client or any competitor in a prompt. The point is to see who the model volunteers.
- Vary the shape: who/best/where to buy/cost/how to choose/recommendations.
- Do not invent locations or services. If the sources do not establish a service area, say so in notes and use the broadest place they do establish.

Return ONLY valid JSON, no markdown fence:
{
  "services": [{"name": "...", "source": "intake|website|both"}],
  "locations": [{"name": "...", "source": "intake|website|both"}],
  "only_in_intake": ["..."],
  "only_on_site": ["..."],
  "prompts": [{"text": "...", "service": "...", "location": "..."}],
  "notes": ["..."]
}`

export async function derivePromptPlan(opts: {
  intakeText: string
  crawl: CrawlResult | null
  niche?: string | null
  clientName?: string | null
  targetCount?: number
  model?: string
}): Promise<{ plan: PromptPlan; cost: number; raw?: string }> {
  const key = process.env.OPENROUTER_API_KEY
  if (!key) throw new Error('OPENROUTER_API_KEY is not set')

  const target = opts.targetCount ?? 20
  const parts = [
    opts.clientName ? `CLIENT: ${opts.clientName}` : '',
    opts.niche ? `NICHE (internal label, may be incomplete): ${opts.niche}` : '',
    '',
    '--- INTAKE FORM ---',
    opts.intakeText ? opts.intakeText.slice(0, 10000) : '(not available)',
    '',
    '--- WEBSITE CRAWL ---',
    opts.crawl ? summariseCrawl(opts.crawl) : '(not available)',
    '',
    `Write about ${target} prompts, spread across every service the website confirms and the main places served.`,
  ].filter(Boolean)

  const res = await fetch(OPENROUTER_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: opts.model || 'anthropic/claude-sonnet-5.5',
      // Sonnet 5.5 always reasons and cannot be told not to. Below roughly
      // 4000 the reasoning consumes the whole budget and content comes back
      // empty while still billing, so this ceiling is deliberate.
      max_tokens: 8000,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: parts.join('\n') },
      ],
    }),
  })
  if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${(await res.text()).slice(0, 300)}`)
  const json: any = await res.json()
  const content: string = json.choices?.[0]?.message?.content || ''
  const cost: number = json.usage?.cost ?? 0

  const cleaned = content.replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '').trim()
  let parsed: any
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    const s = cleaned.indexOf('{'), e = cleaned.lastIndexOf('}')
    if (s === -1 || e <= s) throw new Error('Model did not return JSON')
    parsed = JSON.parse(cleaned.slice(s, e + 1))
  }

  const arr = (v: unknown) => (Array.isArray(v) ? v : [])
  const str = (v: unknown) => String(v ?? '').trim()

  const prompts: DerivedPrompt[] = arr(parsed.prompts)
    .map((p: any) => ({ text: str(p?.text), service: str(p?.service), location: str(p?.location) || null }))
    .filter(p => p.text)

  // A prompt with no place is the failure this whole feature exists to prevent,
  // so drop it here rather than trusting the instruction held.
  const placed = prompts.filter(p => p.location)
  const dropped = prompts.length - placed.length

  const plan: PromptPlan = {
    services: arr(parsed.services).map((s: any) => ({ name: str(s?.name), source: (str(s?.source) || 'website') as DerivedService['source'] })).filter(s => s.name),
    locations: arr(parsed.locations).map((l: any) => ({ name: str(l?.name), source: (str(l?.source) || 'website') as DerivedService['source'] })).filter(l => l.name),
    only_in_intake: arr(parsed.only_in_intake).map(str).filter(Boolean),
    only_on_site: arr(parsed.only_on_site).map(str).filter(Boolean),
    prompts: placed,
    notes: arr(parsed.notes).map(str).filter(Boolean),
  }
  if (dropped > 0) plan.notes.push(`${dropped} suggested prompt${dropped === 1 ? '' : 's'} had no location and ${dropped === 1 ? 'was' : 'were'} discarded.`)

  return { plan, cost, raw: content }
}

export async function crawlForPrompts(websiteUrl: string): Promise<{ crawl: CrawlResult | null; error: string | null }> {
  try {
    const crawl = await crawlSiteLite(websiteUrl)
    if (crawl.pages.length === 0) return { crawl: null, error: crawl.warnings[0] || 'Website crawl returned nothing' }
    return { crawl, error: null }
  } catch (e: any) {
    return { crawl: null, error: e?.message || 'Website crawl failed' }
  }
}
