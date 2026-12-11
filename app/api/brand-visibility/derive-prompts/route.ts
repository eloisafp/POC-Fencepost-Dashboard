import { NextRequest } from 'next/server'
import { supabaseServer } from '../../../../lib/keyword-pipeline/server'
import { fetchIntakeText, crawlForPrompts, derivePromptPlan } from '../../../../lib/brand-visibility/derive'

// POST { master_client_id } or { intake_url?, website_url, niche?, client_name? }
//   -> { plan, cost, sources }
//
// Reads the client's intake form, then crawls their site, then derives local
// prompts from both. Either source may be missing; the run continues on
// whatever is available and says in `sources` what it actually read, so a plan
// built from a half-empty picture is never mistaken for a complete one.
export const maxDuration = 300

export async function POST(req: NextRequest) {
  try {
    const body = await req.json()
    const sb = supabaseServer()

    let intakeUrl: string | null = body.intake_url || null
    let websiteUrl: string | null = body.website_url || null
    let niche: string | null = body.niche || null
    let clientName: string | null = body.client_name || null

    if (body.master_client_id) {
      const { data: cl, error } = await sb
        .from('master_clients')
        .select('client_name, website_url, niche, intake_form_link')
        .eq('id', body.master_client_id)
        .single()
      if (error || !cl) return Response.json({ error: 'Client not found' }, { status: 404 })
      intakeUrl = intakeUrl || cl.intake_form_link
      websiteUrl = websiteUrl || cl.website_url
      niche = niche || cl.niche
      clientName = clientName || cl.client_name
    }

    if (!websiteUrl && !intakeUrl) {
      return Response.json({ error: 'Need a website URL or an intake form link' }, { status: 400 })
    }

    // Intake first: it states intent, service lines and service areas.
    const intake = intakeUrl ? await fetchIntakeText(intakeUrl) : { text: '', error: 'No intake form link on this client' }

    // Website second, and it wins on services: intake forms go stale.
    const site = websiteUrl ? await crawlForPrompts(websiteUrl) : { crawl: null, error: 'No website URL on this client' }

    if (!intake.text && !site.crawl) {
      return Response.json({
        error: `Could not read either source. Intake: ${intake.error || 'n/a'}. Website: ${site.error || 'n/a'}.`,
      }, { status: 502 })
    }

    const { plan, cost } = await derivePromptPlan({
      intakeText: intake.text,
      crawl: site.crawl,
      niche,
      clientName,
      targetCount: Math.min(Number(body.target_count) || 20, 25),
    })

    return Response.json({
      plan,
      cost: Math.round(cost * 10000) / 10000,
      sources: {
        intake_read: !!intake.text,
        intake_error: intake.error,
        intake_chars: intake.text.length,
        website_read: !!site.crawl,
        website_error: site.error,
        pages_crawled: site.crawl?.pages.length ?? 0,
        website_url: websiteUrl,
      },
    })
  } catch (err: any) {
    console.error('brand-visibility/derive-prompts error:', err)
    return Response.json({ error: err.message || 'Failed to derive prompts' }, { status: 500 })
  }
}
