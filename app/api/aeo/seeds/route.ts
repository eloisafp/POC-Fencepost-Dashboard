import { NextRequest } from 'next/server'
import fs from 'fs'
import path from 'path'
import { callClaude } from '../../../../lib/keyword-pipeline/server'

// POST { niche } -> { seeds: string[] }
// Turns a free-text niche into 6 editable question-style search phrases.
// This is the only AI/OpenRouter touch in the whole AEO pipeline.
export const maxDuration = 60

export async function POST(req: NextRequest) {
  try {
    const { niche } = await req.json()
    if (!niche || !String(niche).trim()) {
      return Response.json({ error: 'niche is required' }, { status: 400 })
    }

    const prompt = fs.readFileSync(path.join(process.cwd(), 'lib/aeo/prompts', 'seed-generator.md'), 'utf-8')
    const result = await callClaude(prompt, JSON.stringify({ niche: String(niche).trim() }), 3000)

    // Prompt returns a bare JSON array; tolerate an accidental { seeds: [...] } wrapper too
    const arr: unknown = Array.isArray(result) ? result : result?.seeds
    const seeds = Array.isArray(arr)
      ? arr.map(s => String(s).trim()).filter(Boolean).slice(0, 8)
      : []
    if (seeds.length === 0) throw new Error('AI returned no seed phrases. Try again.')

    return Response.json({ seeds })
  } catch (err: any) {
    console.error('aeo/seeds error:', err)
    return Response.json({ error: err.message || 'Failed to generate seed phrases' }, { status: 500 })
  }
}
