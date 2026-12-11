/**
 * Provider errors: one machine-readable code per kind of failure, and the
 * plain-words sentence shown to the user for each.
 *
 * Pure (no browser APIs) so it can be shared by the service worker, the
 * in-page UI and the popup, and unit-tested.
 */

export type DetectionErrorCode =
  /** No AI is set up (or the on-device model is not downloaded) */
  | 'no_provider'
  /** The vendor rejected the API key */
  | 'bad_key'
  /** The account has no credit, or hit a spend/quota cap */
  | 'no_credit'
  /** Too many requests in a short time */
  | 'rate_limit'
  /** The request took too long */
  | 'timeout'
  /** The request never reached the vendor (offline, DNS, blocked) */
  | 'network'
  /** The vendor does not know the model name */
  | 'model_not_found'
  /** The vendor is overloaded or failing */
  | 'provider_down'
  /** The model answered, but not with usable JSON */
  | 'bad_response'
  | 'unknown';

/** A detection failure as it travels between background, page and popup */
export interface DetectionProblem {
  code: DetectionErrorCode;
  /** Who failed, in display form: "OpenAI", "Chrome's built-in AI", ... */
  vendor?: string;
  /** The technical message, for the console and for `unknown` errors */
  detail?: string;
}

export const CHROME_AI_LABEL = "Chrome's built-in AI";

export class ProviderError extends Error {
  readonly code: DetectionErrorCode;
  readonly vendor?: string;
  /** HTTP status, when the failure was an HTTP response */
  readonly status?: number;

  constructor(code: DetectionErrorCode, message: string, vendor?: string, status?: number) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.vendor = vendor;
    this.status = status;
  }
}

/**
 * Map an HTTP error to a code. `detail` is the vendor's error text plus any
 * type/code fields from the body: status alone is not enough, because the
 * vendors disagree (Google answers a bad key with 400, OpenAI answers an
 * empty account with 429, Anthropic answers one with 400).
 */
export function classifyHttpStatus(status: number, detail = ''): DetectionErrorCode {
  const text = detail.toLowerCase();

  // An organisation setting that blocks browser requests: arrives as 401 but
  // is not a key problem, so let the vendor's own message through.
  if (text.includes('cors requests are not allowed')) return 'unknown';

  if (/api[ _-]?key not valid|api_key_invalid|invalid api key|incorrect api key/.test(text)) {
    return 'bad_key';
  }
  if (status === 402) return 'no_credit';
  if (
    (status === 400 || status === 403 || status === 429) &&
    /insufficient_quota|credit balance|billing_error|payment_required|spend[ _]limit|spend cap|prepay|quota_exceeded/.test(
      text
    )
  ) {
    return 'no_credit';
  }
  if (status === 401 || status === 403) return 'bad_key';
  if (status === 404) return 'model_not_found';
  if (status === 429) return 'rate_limit';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500) return 'provider_down';
  return 'unknown';
}

/** Turn whatever a provider threw into a ProviderError */
export function toProviderError(error: unknown, vendor?: string): ProviderError {
  if (error instanceof ProviderError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new ProviderError('timeout', message, vendor);
  }
  return new ProviderError('unknown', message, vendor);
}

/** Codes that fix themselves: worth trying again without the user doing anything */
const SELF_HEALING: ReadonlySet<DetectionErrorCode> = new Set<DetectionErrorCode>([
  'no_provider',
  'rate_limit',
  'timeout',
  'network',
  'provider_down',
  'bad_response',
  'unknown',
]);

/** False when only the user can fix it (bad key, empty account, wrong model name) */
export function isSelfHealing(code: DetectionErrorCode): boolean {
  return SELF_HEALING.has(code);
}

const DETAIL_MAX = 140;

/** The sentence shown to the user. No jargon, no status codes. */
export function describeProblem(problem: DetectionProblem): string {
  const who = problem.vendor || 'The AI provider';
  switch (problem.code) {
    case 'no_provider':
      return 'The AI that reads comments is not set up yet.';
    case 'bad_key':
      return `${who} rejected your API key. Check the key in the Product Detector popup.`;
    case 'no_credit':
      return `Your account with ${who} has no credit or quota left. Top it up, or switch to Chrome's built-in AI in the popup.`;
    case 'rate_limit':
      return `${who} is receiving requests faster than your account allows. Product Detector will try again shortly.`;
    case 'timeout':
      return `${who} took too long to answer. Product Detector will try again shortly.`;
    case 'network':
      return `Could not reach ${who}. Check your internet connection.`;
    case 'model_not_found':
      return `${who} does not recognise the model name. If you typed one in the popup, check it or clear it to use the default.`;
    case 'provider_down':
      return `${who} is having trouble right now. Product Detector will try again shortly.`;
    case 'bad_response':
      return `${who} gave an answer that could not be understood. Product Detector will try again shortly.`;
    default: {
      const detail = problem.detail?.trim();
      if (!detail) return 'Something went wrong while reading the comments.';
      const short = detail.length > DETAIL_MAX ? `${detail.slice(0, DETAIL_MAX)}…` : detail;
      return `Something went wrong while reading the comments. ${who} said: "${short}"`;
    }
  }
}
