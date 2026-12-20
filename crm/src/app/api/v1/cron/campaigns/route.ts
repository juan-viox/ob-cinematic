import { NextResponse } from 'next/server'
import { safeEqualStrings } from '@/lib/ingest'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendCampaignBatch } from '@/lib/campaign-send'

/**
 * GET /api/v1/cron/campaigns
 *
 * Sends the scheduled campaigns that have come due. Vercel runs it every five
 * minutes (vercel.json), so a send goes out within five minutes of the time
 * it was scheduled for.
 *
 * Each due campaign is claimed before anything is sent, so two runs that
 * overlap cannot both write to the same list. It is sent in the same batches
 * as the Campaigns screen, and how far it got is saved after every batch: a
 * run that hits its time limit stops cleanly, and the next run carries on
 * from the next person rather than from the top.
 */

// Long enough for a few batches; the loop stops itself well before this.
export const maxDuration = 60

/** Stop starting new batches after this, leaving room to save progress. */
const BUDGET_MS = 40_000
/** A claim older than this belongs to a run that died, and can be taken over. */
const STALE_CLAIM_MS = 4 * 60 * 1000

/**
 * Only a caller holding a secret gets in, as for the ElevenLabs cron: Vercel
 * sends `Authorization: Bearer $CRON_SECRET`, and the site key is accepted
 * for triggering a run by hand.
 */
function authorized(request: Request): boolean {
  const cronSecret = process.env.CRON_SECRET?.trim()
  if (cronSecret) {
    const header = request.headers.get('authorization') ?? ''
    const bearer = header.startsWith('Bearer ') ? header.slice(7) : ''
    if (bearer && safeEqualStrings(bearer, cronSecret)) return true
  }

  const siteKey = process.env.SITE_API_KEY?.trim()
  const provided = request.headers.get('x-api-key')
  if (siteKey && provided && safeEqualStrings(provided, siteKey)) return true

  return false
}

interface Due {
  id: string
  organization_id: string
  tag_id: string
  subject: string
  body: string
  origin: string
  next_offset: number
  sent_count: number
  failed_count: number
  started_at: string | null
  created_by: string | null
}

export async function GET(request: Request) {
  if (!authorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const startedAt = Date.now()
  const supabase = createAdminClient()

  const { data: due, error } = await supabase
    .from('scheduled_campaigns')
    .select('id, organization_id, tag_id, subject, body, origin, next_offset, sent_count, failed_count, started_at, created_by')
    .in('status', ['scheduled', 'sending'])
    .lte('send_at', new Date().toISOString())
    .order('send_at', { ascending: true })
    .limit(10)
  if (error) {
    console.error('[cron:campaigns]', error.message)
    return NextResponse.json({ error: 'Could not read the schedule' }, { status: 500 })
  }

  const report: Array<{ id: string; outcome: string; sent: number }> = []

  for (const row of (due ?? []) as Due[]) {
    if (Date.now() - startedAt > BUDGET_MS) break

    // Claim it. The filter is the lock: only a row nobody holds, or one whose
    // holder has gone quiet, updates, and only one run's update can win.
    const now = new Date()
    const stale = new Date(now.getTime() - STALE_CLAIM_MS).toISOString()
    const { data: claimed } = await supabase
      .from('scheduled_campaigns')
      .update({
        status: 'sending',
        claimed_at: now.toISOString(),
        updated_at: now.toISOString(),
        ...(row.started_at ? {} : { started_at: now.toISOString() }),
      })
      .eq('id', row.id)
      .in('status', ['scheduled', 'sending'])
      .or(`claimed_at.is.null,claimed_at.lt."${stale}"`)
      .select('id')
    if (!claimed || claimed.length === 0) {
      report.push({ id: row.id, outcome: 'held by another run', sent: 0 })
      continue
    }

    let offset = row.next_offset
    let sent = row.sent_count
    let failed = row.failed_count
    let outcome = 'paused'

    while (true) {
      if (Date.now() - startedAt > BUDGET_MS) {
        // Out of time: let go, so the next run picks it straight up.
        await supabase
          .from('scheduled_campaigns')
          .update({ claimed_at: null, updated_at: new Date().toISOString() })
          .eq('id', row.id)
        outcome = 'paused, continues next run'
        break
      }

      const result = await sendCampaignBatch({
        supabase,
        organizationId: row.organization_id,
        userId: row.created_by,
        tagId: row.tag_id,
        subject: row.subject,
        body: row.body,
        offset,
        testOnly: false,
        origin: row.origin,
        scheduledId: row.id,
      })

      if (!result.ok) {
        // Refused before anything went out in this batch (no sender, a merge
        // that broke since it was scheduled). Retrying every five minutes
        // would not fix it, so it stops and says why on the Campaigns screen.
        await supabase
          .from('scheduled_campaigns')
          .update({
            status: 'failed',
            last_error: result.error,
            claimed_at: null,
            finished_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq('id', row.id)
        console.error('[cron:campaigns] refused', row.id, result.error)
        outcome = `failed: ${result.error}`
        break
      }

      sent += result.sent
      failed += result.failures.length
      offset = result.processed

      const finished = result.done
      await supabase
        .from('scheduled_campaigns')
        .update({
          next_offset: offset,
          sent_count: sent,
          failed_count: failed,
          ...(result.failures.length > 0
            ? { last_error: `${failed} could not be delivered. See each contact's timeline.` }
            : {}),
          ...(finished
            ? { status: 'sent', claimed_at: null, finished_at: new Date().toISOString() }
            : { claimed_at: new Date().toISOString() }),
          updated_at: new Date().toISOString(),
        })
        .eq('id', row.id)

      if (finished) {
        outcome = 'sent'
        break
      }
    }

    report.push({ id: row.id, outcome, sent: sent - row.sent_count })
  }

  return NextResponse.json({ ok: true, due: due?.length ?? 0, report })
}
