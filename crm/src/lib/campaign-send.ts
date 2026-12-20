import type { SupabaseClient } from '@supabase/supabase-js'
import {
  CAMPAIGN_SENDER_HELP,
  campaignFrom,
  campaignHtml,
  campaignReplyTo,
  campaignText,
  missingMergeFields,
  recipientsForTag,
  renderMerge,
  seedRecipients,
  skipReason,
  TEST_TAG,
  unsubscribeUrl,
  type CampaignRecipient,
} from '@/lib/campaign'

/**
 * One batch of a campaign send.
 *
 * Shared by the Campaigns screen (POST /api/v1/email/campaign) and by the
 * scheduled-send cron, so a campaign that goes out at 9am on Tuesday is sent
 * by exactly the code that sent its test. Two senders would be two places for
 * the opt-out rule or the merge check to drift apart.
 */

/** Small enough to finish well inside the function's wall clock. */
export const BATCH = 25
/** Resend's published rate limit is well above this; we stay politely under. */
const GAP_MS = 150

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** The public origin a request arrived on, for building unsubscribe links. */
export function requestOrigin(request: Request): string {
  const h = request.headers
  const host = h.get('x-forwarded-host') ?? h.get('host')
  const proto = h.get('x-forwarded-proto') ?? 'https'
  if (host) return `${proto}://${host}`
  return new URL(request.url).origin
}

export interface Unresolved {
  name: string | null
  email: string | null
  missing: string[]
}

export interface SendBatchInput {
  supabase: SupabaseClient
  organizationId: string
  /** Who the activity rows are logged against. Null when nobody is known. */
  userId: string | null
  tagId: string
  subject: string
  body: string
  offset: number
  testOnly: boolean
  /** Where unsubscribe links point. */
  origin: string
  /** Set by the scheduler, so the timeline shows which rows it wrote. */
  scheduledId?: string
}

export type SendBatchResult =
  | {
      ok: true
      testOnly: boolean
      total: number
      processed: number
      done: boolean
      nextOffset: number | null
      sent: number
      skipped: number
      failures: Array<{ id: string; email: string | null; reason: string }>
    }
  | {
      ok: false
      status: number
      error: string
      unresolved?: Unresolved[]
      unresolvedTotal?: number
    }

/**
 * Who on the tag would get a message with this broken merge, if anyone.
 *
 * Refused for the whole send rather than skipped per contact: half a list
 * delivered and half withheld is worse to unpick than nothing sent at all,
 * and the fix is usually one missing column in the import rather than one
 * unlucky person.
 */
export function mergeProblems(
  recipients: CampaignRecipient[],
  subject: string,
  body: string
): { error: string; unresolved: Unresolved[]; unresolvedTotal: number } | null {
  const template = `${subject}\n${body}`
  const broken = recipients
    .filter((c) => skipReason(c) === null)
    .map((c) => ({ c, missing: missingMergeFields(template, c) }))
    .filter((x) => x.missing.length > 0)
  if (broken.length === 0) return null

  return {
    error:
      `${broken.length} ${broken.length === 1 ? 'contact has' : 'contacts have'} no value stored for a ` +
      `placeholder this message uses, and would receive it with the braces still in the text. ` +
      `Fill those fields in, or take the placeholder out of the message. Nothing was sent.`,
    unresolved: broken.slice(0, 8).map((x) => ({
      name: [x.c.first_name, x.c.last_name].filter(Boolean).join(' ') || x.c.email,
      email: x.c.email,
      missing: x.missing,
    })),
    unresolvedTotal: broken.length,
  }
}

export async function sendCampaignBatch(input: SendBatchInput): Promise<SendBatchResult> {
  const { supabase, organizationId, userId, tagId, subject, body, offset, testOnly, origin, scheduledId } = input

  const resendKey = process.env.RESEND_API_KEY?.trim()
  if (!resendKey) {
    return { ok: false, status: 503, error: 'Email is not set up: RESEND_API_KEY is missing. Nothing was sent.' }
  }

  // Refused, not fallen back: see campaignFrom(). Cold outreach over the
  // transactional address is the one mistake here that is expensive and
  // slow to undo.
  const from = campaignFrom()
  if (!from) return { ok: false, status: 503, error: CAMPAIGN_SENDER_HELP }

  let audience: CampaignRecipient[]
  try {
    audience = await recipientsForTag(supabase, organizationId, tagId)
  } catch (err) {
    console.error('[campaign:send]', err instanceof Error ? err.message : err)
    return { ok: false, status: 500, error: 'Could not read the audience' }
  }

  const realRecipients = audience.filter((c) => skipReason(c) === null)

  // Checked over the whole audience even on a test, so a test genuinely
  // clears the run that follows it rather than only the three seeds.
  const problems = mergeProblems(realRecipients, subject, body)
  if (problems) return { ok: false, status: 400, ...problems }

  // A test delivers to our own inboxes but renders a real prospect's copy.
  //
  // Rendering the seed contact's own record instead would prove the pipeline
  // works while showing nobody what the campaign actually says, which is the
  // half that matters. The seed still supplies the address, the unsubscribe
  // token and the activity row, so a click on the footer can never opt a real
  // prospect out of a campaign they have not been sent yet.
  let targets = realRecipients
  let samples: CampaignRecipient[] = []
  if (testOnly) {
    try {
      targets = (await seedRecipients(supabase, organizationId)).filter((c) => skipReason(c) === null)
    } catch (err) {
      console.error('[campaign:seeds]', err instanceof Error ? err.message : err)
      return { ok: false, status: 500, error: 'Could not read the test inboxes' }
    }
    if (targets.length === 0) {
      return {
        ok: false,
        status: 400,
        error: `No contact carries the "${TEST_TAG}" tag, so there is no inbox to test with. Nothing was sent.`,
      }
    }
    if (realRecipients.length === 0) {
      return {
        ok: false,
        status: 400,
        error: 'Nobody on this tag can receive email, so there is nothing to show in a test. Nothing was sent.',
      }
    }
    samples = realRecipients
  }

  // The From subdomain has no mailbox; a reply to it would bounce, and the
  // replies are the entire point of the campaign.
  const replyTo = campaignReplyTo()
  const batch = targets.slice(offset, offset + BATCH)

  let sent = 0
  let skipped = 0
  const failures: Array<{ id: string; email: string | null; reason: string }> = []

  for (let i = 0; i < batch.length; i++) {
    const contact = batch[i]

    if (skipReason(contact) !== null) {
      skipped++
      continue
    }

    // On a test the address is ours and the words are a real prospect's.
    // Rotating the sample means three seeds show three different merges
    // rather than the same one three times.
    const mergeFrom = testOnly ? samples[(offset + i) % samples.length] : contact

    const unsubUrl = unsubscribeUrl(origin, contact.unsubscribe_token)
    const mergedSubject = testOnly
      ? `[TEST] ${renderMerge(subject, mergeFrom)}`
      : renderMerge(subject, mergeFrom)
    const mergedBody = renderMerge(body, mergeFrom)

    let ok = false
    let failure = 'send failed'
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from,
          ...(replyTo ? { reply_to: replyTo } : {}),
          to: [contact.email],
          subject: mergedSubject,
          html: campaignHtml(mergedBody, unsubUrl),
          text: campaignText(mergedBody, unsubUrl),
          // RFC 8058: lets Gmail and Outlook show their own unsubscribe
          // button, which recipients use instead of the spam button.
          headers: {
            'List-Unsubscribe': `<${unsubUrl}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          },
        }),
        signal: AbortSignal.timeout(15_000),
      })
      if (res.ok) {
        ok = true
      } else {
        const detail = (await res.json().catch(() => null)) as { message?: unknown } | null
        failure = typeof detail?.message === 'string' ? detail.message : `HTTP ${res.status}`
        console.error('[campaign] Resend refused:', res.status, failure)
      }
    } catch (err) {
      failure = err instanceof Error ? err.message : 'send failed'
      console.error('[campaign] Resend error:', failure)
    }

    // Logged either way: a message that did not go out is exactly the thing
    // somebody needs to find later, and the timeline is where they look.
    await supabase.from('activities').insert({
      organization_id: organizationId,
      contact_id: contact.id,
      user_id: userId,
      type: 'email',
      title: ok ? `Campaign: ${mergedSubject}` : `Campaign not sent: ${mergedSubject}`,
      description: `To: ${contact.email}\n\n${mergedBody.substring(0, 500)}`,
      status: 'completed',
      completed_at: new Date().toISOString(),
      metadata: {
        to: contact.email,
        subject: mergedSubject,
        campaign: true,
        tagId,
        sent: ok,
        ...(scheduledId ? { scheduledCampaignId: scheduledId } : {}),
        // Marked so the real campaign's numbers are not inflated by proof
        // copies, and so the row is legible to whoever reads it later.
        ...(testOnly ? { test: true, renderedFor: mergeFrom.id } : {}),
        ...(ok ? {} : { reason: failure }),
      },
    })

    if (ok) sent++
    else failures.push({ id: contact.id, email: contact.email, reason: failure })

    if (i < batch.length - 1) await wait(GAP_MS)
  }

  const nextOffset = offset + batch.length
  const done = nextOffset >= targets.length
  return {
    ok: true,
    testOnly,
    total: targets.length,
    processed: nextOffset,
    done,
    nextOffset: done ? null : nextOffset,
    sent,
    skipped,
    failures,
  }
}
