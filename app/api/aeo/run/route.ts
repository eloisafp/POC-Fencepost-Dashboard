import { NextRequest } from 'next/server'
import { supabaseServer } from '../../../../lib/keyword-pipeline/server'
import { ahrefsGet, getRemainingUnits } from '../../../../lib/keyword-pipeline/ahrefs'
import {
  type RawThread, normalizeUrl, subredditFromUrl, isRedditThread,
  googleSearchReddit, fetchRedditText, scoreThread,
} from '../../../../lib/aeo/discovery'

// POST { client_id?, client_name?, niche, seeds: string[] }
// -> { run_id, threads, subreddits, warnings, google_limit_hit, ahrefs_floor_hit, ahrefs_cap_hit }
//
// The AEO discovery pipeline: Ahrefs SERP check (threads already ranking in
// Google) + Google Custom Search (site:reddit.com) -> merge/dedupe by URL ->
// fetch thread text -> score/rank -> save. Guards:
//   Ahrefs: refuse below the 80k shared floor; stop at 10k units for this run.
//   Google: project-wide 70 queries/day; block the overflow.
export const maxDuration = 300

const COUNTRY = 'us'
const AHREFS_FLOOR = 80000        // shared pool floor (same as Keyword Research)
const AHREFS_RUN_CAP = 10000      // max units this run may consume
const GOOGLE_DAILY_CAP = 70       // project-wide queries/day
const TOP_POSITIONS = 20          // organic SERP depth to scan per phrase
const FETCH_CONTENT_TOP = 25      // fetch Reddit body for the top-scored N
const MAX_SAVED = 60              // cap stored threads per run

export async function POST(req: NextRequest) {
  const sb = supabaseServer()
  let runId: number | null = null
  try {
    const { client_id, client_name, niche, seeds } = await req.json()
    const niceNiche = String(niche || '').trim()
    const phrases: string[] = Array.isArray(seeds) ? seeds.map((s: any) => String(s).trim()).filter(Boolean) : []
    if (!niceNiche) return Response.json({ error: 'niche is required' }, { status: 400 })
    if (phrases.length === 0) return Response.json({ error: 'At least one seed phrase is required' }, { status: 400 })

    const { data: run, error: insErr } = await sb
      .from('aeo_runs')
      .insert({ master_client_id: client_id ?? null, client_name: client_name ?? null, niche: niceNiche, seeds: phrases, status: 'running' })
      .select('id')
      .single()
    if (insErr || !run) throw new Error(insErr?.message || 'Could not create run')
    runId = run.id

    const warnings: string[] = []
    const collected = new Map<string, RawThread>()

    // ---------- Source 1: Ahrefs SERP check (already ranking in Google) ----------
    let ahrefsFloorHit = false, ahrefsCapHit = false, ahrefsUnitsUsed = 0
    let startRemaining = Infinity
    try {
      startRemaining = await getRemainingUnits()
      if (startRemaining < AHREFS_FLOOR) {
        ahrefsFloorHit = true
        warnings.push(`Ahrefs skipped: ${startRemaining.toLocaleString()} units left, below the ${AHREFS_FLOOR.toLocaleString()} floor.`)
      } else {
        for (const phrase of phrases) {
          // Enforce the per-run cap by measuring real consumption (this check is free)
          const remainingNow = await getRemainingUnits()
          if (startRemaining - remainingNow >= AHREFS_RUN_CAP) { ahrefsCapHit = true; break }
          try {
            const serp = await ahrefsGet('/serp-overview/serp-overview', {
              select: 'position,url,title', country: COUNTRY, keyword: phrase, type: 'organic', top_positions: TOP_POSITIONS,
            })
            for (const p of serp.positions || []) {
              if (!p.url || !isRedditThread(p.url)) continue
              const key = normalizeUrl(p.url)
              const existing = collected.get(key)
              if (existing) {
                existing.ranks_in_google = true
                if (existing.google_position == null) existing.google_position = p.position ?? null
                existing.source = 'both'
              } else {
                collected.set(key, {
                  url: p.url, title: p.title ?? null, snippet: null, subreddit: subredditFromUrl(p.url),
                  source: 'ahrefs', ranks_in_google: true, google_position: p.position ?? null, matched_phrase: phrase,
                })
              }
            }
          } catch (e: any) {
            warnings.push(`Ahrefs SERP (${phrase}): ${e.message}`)
          }
        }
        const finalRemaining = await getRemainingUnits()
        ahrefsUnitsUsed = Math.max(0, Math.round(startRemaining - finalRemaining))
      }
    } catch (e: any) {
      warnings.push(`Ahrefs unavailable: ${e.message}`)
    }

    // ---------- Source 2: Google Custom Search (site:reddit.com) ----------
    let googleLimitHit = false, googleQueriesUsed = 0
    const gKey = process.env.GOOGLE_CSE_API_KEY
    const gCx = process.env.GOOGLE_CSE_ID
    if (!gKey || !gCx) {
      warnings.push('Google Search not configured (GOOGLE_CSE_API_KEY / GOOGLE_CSE_ID missing) — used Ahrefs only.')
    } else {
      // Project-wide daily counter
      const today = new Date().toISOString().slice(0, 10)
      const { data: quota } = await sb.from('aeo_google_quota').select('queries_used').eq('day', today).maybeSingle()
      const usedToday = quota?.queries_used ?? 0
      const remainingToday = Math.max(0, GOOGLE_DAILY_CAP - usedToday)

      if (remainingToday <= 0) {
        googleLimitHit = true
        warnings.push(`Google daily cap reached (${GOOGLE_DAILY_CAP}/day) — Reddit search skipped for this run.`)
      } else {
        const toRun = phrases.slice(0, remainingToday)
        if (toRun.length < phrases.length) googleLimitHit = true
        for (const phrase of toRun) {
          try {
            const results = await googleSearchReddit(phrase, gKey, gCx)
            googleQueriesUsed++
            for (const r of results) {
              if (!r.link || !isRedditThread(r.link)) continue
              const key = normalizeUrl(r.link)
              const existing = collected.get(key)
              if (existing) {
                if (!existing.snippet) existing.snippet = r.snippet
                if (!existing.title) existing.title = r.title
                existing.source = existing.source === 'ahrefs' ? 'both' : existing.source
              } else {
                collected.set(key, {
                  url: r.link, title: r.title, snippet: r.snippet, subreddit: subredditFromUrl(r.link),
                  source: 'google', ranks_in_google: false, google_position: null, matched_phrase: phrase,
                })
              }
            }
          } catch (e: any) {
            if (e.message === 'GOOGLE_QUOTA') { googleLimitHit = true; warnings.push('Google API returned a quota error — stopped Reddit search early.'); break }
            warnings.push(`Google Search (${phrase}): ${e.message}`)
          }
        }
        // Persist the queries we actually spent against today's project-wide counter
        if (googleQueriesUsed > 0) {
          await sb.from('aeo_google_quota').upsert({ day: today, queries_used: usedToday + googleQueriesUsed }, { onConflict: 'day' })
        }
      }
    }

    // ---------- Score, rank, fetch content for the top threads ----------
    let threads = [...collected.values()]
    for (const t of threads) t.score = scoreThread(t, niceNiche, phrases)
    threads.sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
    threads = threads.slice(0, MAX_SAVED)

    // Fetch Reddit body only for the top N, in small concurrent batches
    const toFetch = threads.slice(0, FETCH_CONTENT_TOP)
    for (let i = 0; i < toFetch.length; i += 5) {
      const batch = toFetch.slice(i, i + 5)
      await Promise.all(batch.map(async t => { t.content = await fetchRedditText(t.url) }))
    }

    // ---------- Persist threads ----------
    if (threads.length > 0) {
      const rows = threads.map(t => ({
        run_id: runId,
        url: t.url,
        title: t.title,
        subreddit: t.subreddit,
        snippet: t.snippet,
        content: t.content || null,
        source: t.source,
        ranks_in_google: t.ranks_in_google,
        google_position: t.google_position,
        matched_phrase: t.matched_phrase,
        score: t.score ?? 0,
      }))
      const { error: tErr } = await sb.from('aeo_threads').insert(rows)
      if (tErr) throw tErr
    }

    // Subreddit tally, most threads first
    const subCounts = new Map<string, number>()
    for (const t of threads) {
      if (!t.subreddit) continue
      subCounts.set(t.subreddit, (subCounts.get(t.subreddit) || 0) + 1)
    }
    const subreddits = [...subCounts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)

    await sb.from('aeo_runs').update({
      status: 'done',
      google_queries_used: googleQueriesUsed,
      ahrefs_units_used: ahrefsUnitsUsed,
      warnings,
      updated_at: new Date().toISOString(),
    }).eq('id', runId)

    return Response.json({
      run_id: runId,
      threads_count: threads.length,
      threads,
      subreddits,
      warnings,
      google_limit_hit: googleLimitHit,
      ahrefs_floor_hit: ahrefsFloorHit,
      ahrefs_cap_hit: ahrefsCapHit,
      google_queries_used: googleQueriesUsed,
      ahrefs_units_used: ahrefsUnitsUsed,
    })
  } catch (err: any) {
    console.error('aeo/run error:', err)
    if (runId) await sb.from('aeo_runs').update({ status: 'error', updated_at: new Date().toISOString() }).eq('id', runId)
    return Response.json({ error: err.message || 'AEO run failed' }, { status: 500 })
  }
}
