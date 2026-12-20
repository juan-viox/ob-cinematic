import { NextResponse } from 'next/server'
import { requireSession } from '@/lib/api-auth'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  CAMPAIGN_SENDER_HELP,
  campaignFrom,
  campaignReplyTo,
  recipientsForTag,
  seedRecipients,
  skipReason,
  type CampaignRecipient,
} from '@/lib/campaign'
import { requestOrigin, sendCampaignBatch } from '@/lib/campaign-send'

/**
 * One message to everyone carrying a tag, merged per recipient.
 *
 * Sent in small batches that the caller walks with an offset, rather than in
 * one request. A serverless function has a wall clock; a list of three
 * hundred would hit it halfway through and leave nobody able to say who had
 * already been written to. Batching keeps every invocation short, gives the
 * screen a real progress bar, and makes a resume after a failure a matter of
 * calling again with the same offset.
 *
 * Two rules are enforced here rather than in the UI, because the UI is not
 * the only thing that can call this: a contact who opted out is never sent
 * to, and every message carries a working unsubscribe link.
 */

/** GET: who would receive this, without sending anything. */
export async function GET(request: Request) {
  const session = await requireSession()
  if (!session.ok) return session.response
  const { ctx } = session

  const tagId = new URL(request.url).searchParams.get('tagId')
  if (!tagId) return NextResponse.json({ error: 'tagId is required' }, { status: 400 })

  const supabase = createAdminClient()
  let recipients: CampaignRecipient[]
  try {
    recipients = await recipientsForTag(supabase, ctx.organizationId, tagId)
  } catch (err) {
    console.error('[campaign:audience]', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Could not read the audience' }, { status: 500 })
  }

  // Our own inboxes, org-wide rather than intersected with this tag: a test
  // proves the campaign by delivering a real prospect's copy to us, so a tag
  // made purely of strangers is still testable.
  let seeds: CampaignRecipient[] = []
  try {
    seeds = (await seedRecipients(supabase, ctx.organizationId)).filter((c) => skipReason(c) === null)
  } catch {
    seeds = []
  }

  const sendable = recipients.filter((c) => skipReason(c) === null)
  return NextResponse.json({
    total: recipients.length,
    sendable: sendable.length,
    testCount: seeds.length,
    testEmails: seeds.map((c) => c.email).filter(Boolean),
    optedOut: recipients.filter((c) => skipReason(c) === 'opted_out').length,
    noEmail: recipients.filter((c) => skipReason(c) === 'no_email').length,
    // The screen shows this as a blocker before anyone writes a draft,
    // rather than letting them find out at the moment they press send.
    senderReady: campaignFrom() !== null,
    senderHelp: campaignFrom() === null ? CAMPAIGN_SENDER_HELP : null,
    // Shown before sending: the From subdomain has no mailbox, so where a
    // reply lands is worth seeing rather than assuming.
    from: campaignFrom(),
    replyTo: campaignReplyTo(),
    // Enough of each to preview a merge and to show who is being skipped.
    recipients: recipients.map((c) => ({
      id: c.id,
      first_name: c.first_name,
      last_name: c.last_name,
      email: c.email,
      job_title: c.job_title,
      company: c.company?.name ?? null,
      skip: skipReason(c),
    })),
  })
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
  const offset = Number.isInteger(body.offset) ? (body.offset as number) : 0
  // A test send is the same audience, merge and code path, intersected down
  // to the seed addresses. A test through different code proves nothing.
  const testOnly = body.testOnly === true

  if (!tagId) return NextResponse.json({ error: 'tagId is required' }, { status: 400 })
  if (!subject) return NextResponse.json({ error: 'A subject is required' }, { status: 400 })
  if (!messageBody) return NextResponse.json({ error: 'A message is required' }, { status: 400 })
  if (offset < 0) return NextResponse.json({ error: 'offset must not be negative' }, { status: 400 })

  const result = await sendCampaignBatch({
    supabase: createAdminClient(),
    organizationId: ctx.organizationId,
    userId: ctx.userId,
    tagId,
    subject,
    body: messageBody,
    offset,
    testOnly,
    origin: requestOrigin(request),
  })

  if (!result.ok) {
    const { status, ok: _ok, ...rest } = result
    void _ok
    return NextResponse.json(rest, { status })
  }
  return NextResponse.json(result)
}
