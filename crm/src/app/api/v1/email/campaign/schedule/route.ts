import { NextResponse } from 'next/server'
import { requireSession } from '@/lib/api-auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { CAMPAIGN_SENDER_HELP, campaignFrom, recipientsForTag, skipReason } from '@/lib/campaign'
import { mergeProblems, requestOrigin } from '@/lib/campaign-send'

/**
 * Campaigns queued for later.
 *
 *   GET     the org's scheduled sends, soonest first
 *   POST    { tagId, subject, body, sendAt }  queue one
 *   DELETE  ?id=...  cancel one that has not started
 *
 * Everything that would stop the send on the day is checked now, while the
 * person scheduling it is still looking at the screen: a broken merge, an
 * empty tag, no sending address. Finding out at 9am on the day, with nobody
 * watching, is how a wave silently never goes out.
 *
 * The sending itself is the cron at /api/v1/cron/campaigns.
 */

const COLUMNS =
  'id, tag_id, tag_name, subject, send_at, status, sent_count, failed_count, last_error, started_at, finished_at, created_at'

export async function GET() {
  const session = await requireSession()
  if (!session.ok) return session.response
  const { ctx } = session

  const { data, error } = await createAdminClient()
    .from('scheduled_campaigns')
    .select(COLUMNS)
    .eq('organization_id', ctx.organizationId)
    .order('send_at', { ascending: true })
    .limit(100)
  if (error) {
    console.error('[campaign:schedule:list]', error.message)
    return NextResponse.json({ error: 'Could not read the scheduled sends' }, { status: 500 })
  }
  return NextResponse.json({ scheduled: data ?? [] })
}

export async function POST(request: Request) {
  const session = await requireSession()
  if (!session.ok) return session.response
  const { ctx } = session

  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const tagId = typeof body.tagId === 'string' ? body.tagId : null
  const subject = typeof body.subject === 'string' ? body.subject.trim() : ''
  const messageBody = typeof body.body === 'string' ? body.body.trim() : ''
  const sendAt = typeof body.sendAt === 'string' ? new Date(body.sendAt) : null

  if (!tagId) return NextResponse.json({ error: 'Pick who this is going to' }, { status: 400 })
  if (!subject) return NextResponse.json({ error: 'A subject is required' }, { status: 400 })
  if (!messageBody) return NextResponse.json({ error: 'A message is required' }, { status: 400 })
  if (!sendAt || Number.isNaN(sendAt.getTime())) {
    return NextResponse.json({ error: 'Pick a date and time to send it' }, { status: 400 })
  }
  // A minute of slack for the time it takes to press the button.
  if (sendAt.getTime() < Date.now() - 60_000) {
    return NextResponse.json({ error: 'That time has already passed. Pick a time in the future.' }, { status: 400 })
  }
  if (sendAt.getTime() > Date.now() + 366 * 24 * 60 * 60 * 1000) {
    return NextResponse.json({ error: 'Pick a time within the next year.' }, { status: 400 })
  }

  if (!campaignFrom()) return NextResponse.json({ error: CAMPAIGN_SENDER_HELP }, { status: 503 })

  const supabase = createAdminClient()

  const { data: tag } = await supabase
    .from('tags')
    .select('id, name')
    .eq('id', tagId)
    .eq('organization_id', ctx.organizationId)
    .maybeSingle()
  if (!tag) return NextResponse.json({ error: 'That tag no longer exists' }, { status: 404 })

  let recipients
  try {
    recipients = await recipientsForTag(supabase, ctx.organizationId, tagId)
  } catch (err) {
    console.error('[campaign:schedule]', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Could not read the audience' }, { status: 500 })
  }
  const sendable = recipients.filter((c) => skipReason(c) === null)
  if (sendable.length === 0) {
    return NextResponse.json(
      { error: 'Nobody on this tag can receive email, so there is nothing to schedule.' },
      { status: 400 }
    )
  }

  const problems = mergeProblems(sendable, subject, messageBody)
  if (problems) {
    return NextResponse.json(
      { ...problems, error: problems.error.replace('Nothing was sent.', 'Nothing was scheduled.') },
      { status: 400 }
    )
  }

  const { data, error } = await supabase
    .from('scheduled_campaigns')
    .insert({
      organization_id: ctx.organizationId,
      tag_id: tag.id,
      tag_name: tag.name,
      subject,
      body: messageBody,
      send_at: sendAt.toISOString(),
      origin: requestOrigin(request),
      created_by: ctx.userId,
    })
    .select(COLUMNS)
    .single()
  if (error) {
    console.error('[campaign:schedule:insert]', error.message)
    return NextResponse.json({ error: 'Could not save the scheduled send' }, { status: 500 })
  }

  return NextResponse.json({ scheduled: data, recipients: sendable.length })
}

export async function DELETE(request: Request) {
  const session = await requireSession()
  if (!session.ok) return session.response
  const { ctx } = session

  const id = new URL(request.url).searchParams.get('id')
  if (!id) return NextResponse.json({ error: 'id is required' }, { status: 400 })

  // Only one that has not started. Once the first batch is out, cancelling
  // the rest would leave half a wave written to with nobody sure which half.
  const { data, error } = await createAdminClient()
    .from('scheduled_campaigns')
    .update({ status: 'canceled', updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('organization_id', ctx.organizationId)
    .eq('status', 'scheduled')
    .select('id')
  if (error) {
    console.error('[campaign:schedule:cancel]', error.message)
    return NextResponse.json({ error: 'Could not cancel it' }, { status: 500 })
  }
  if (!data || data.length === 0) {
    return NextResponse.json({ error: 'It has already started sending, so it can no longer be canceled.' }, { status: 409 })
  }
  return NextResponse.json({ ok: true })
}
