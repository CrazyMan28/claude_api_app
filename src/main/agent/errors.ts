import OpenAI from 'openai'
import Anthropic from '@anthropic-ai/sdk'

export class LimitError extends Error {}

/** Human-readable explanation for an API failure, using the SDK's typed errors. */
export function describeApiError(err: unknown): string {
  if (err instanceof OpenAI.APIError) {
    if (err.code === 'insufficient_quota') return 'OpenAI API quota or credits are exhausted. Check your API project billing at platform.openai.com.'
    if (err.status === 401) return 'OpenAI authentication failed (401). Check this profile’s API key in Settings.'
    if (err.status === 403 || err.status === 404) return `OpenAI model access failed (${err.status}). Check the selected model and API project permissions.`
    return `OpenAI API error${err.status ? ` (${err.status})` : ''}: ${err.message}`
  }
  if (err instanceof Anthropic.AuthenticationError) return 'Authentication failed (401): the API key was rejected. Check it in Settings.'
  if (err instanceof Anthropic.PermissionDeniedError) return `Permission denied (403): ${err.message}`
  if (err instanceof Anthropic.NotFoundError) return `Not found (404): ${err.message}. The selected model may not be available to your organization.`
  if (err instanceof Anthropic.RateLimitError) return `Rate limited (429) after automatic retries: ${err.message}`
  if (err instanceof Anthropic.BadRequestError) {
    const hint = /credit balance/i.test(err.message)
      ? ' Your Console organization has no usable credits for this request. Check Billing at platform.claude.com.'
      : ''
    return `Request rejected (400): ${err.message}.${hint}`
  }
  if (err instanceof Anthropic.InternalServerError) return `Anthropic API error (${err.status}): ${err.message}. Try again shortly.`
  if (err instanceof Anthropic.APIConnectionTimeoutError) return 'The request to the Anthropic API timed out.'
  if (err instanceof Anthropic.APIConnectionError) return `Could not reach the Anthropic API: ${err.message}`
  if (err instanceof Anthropic.APIError) return `Anthropic API error${err.status ? ` (${err.status})` : ''}: ${err.message}`
  return err instanceof Error ? err.message : String(err)
}

export function isAbort(err: unknown, signal: AbortSignal): boolean {
  return signal.aborted || err instanceof Anthropic.APIUserAbortError || err instanceof OpenAI.APIUserAbortError || (err as Error)?.name === 'AbortError'
}

export function abortError(): Error {
  return Object.assign(new Error('aborted'), { name: 'AbortError' })
}
