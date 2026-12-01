/**
 * Where a new account came from: the first visit's UTM tags, referrer and landing page.
 *
 * The marketing site's /attribution.js keeps the first visit's tags in the visitor's browser and adds
 * them to the sign-up and sign-in links (they point at the API's domain, so nothing else carries over).
 * The email form keeps them in hidden fields, and the account stores them once, when it's created.
 * Someone sent to sign in by an app connecting over OAuth is marked with that app's name.
 */
export interface Attribution {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_term?: string;
  utm_content?: string;
  /** The page that linked to the site: an external origin and path, no query. */
  referrer?: string;
  /** The first marketing page they saw, as a path. */
  landing_page?: string;
  /** The app (OAuth client) that sent them to sign in, if any. */
  oauth_client?: string;
}

export const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"] as const;
/** The form and link field names; utm_* keep their own names. */
export const ATTRIBUTION_FIELDS = [...UTM_KEYS, "ref", "landing"] as const;

/** Our own hosts never count as a referrer. */
const OWN_HOSTS = /(^|\.)whichsitesuse\.com$/i;

function clean(value: unknown, max = 200): string | undefined {
  if (typeof value !== "string") return undefined;
  // eslint-disable-next-line no-control-regex
  const v = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
  return v || undefined;
}

/** An external page as origin + path, without its query (which can hold personal details). */
export function cleanReferrer(value: unknown): string | undefined {
  const raw = clean(value, 1000);
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (OWN_HOSTS.test(url.hostname)) return undefined;
    return `${url.origin}${url.pathname}`.slice(0, 300);
  } catch {
    return undefined;
  }
}

/**
 * Reads attribution from the link or form fields, falling back to the browser's Referer header
 * for someone who came straight to the sign-up page from another site.
 */
export function attributionFrom(fields: Record<string, unknown>, refererHeader?: string): Attribution {
  const out: Attribution = {};
  for (const key of UTM_KEYS) {
    const v = clean(fields[key]);
    if (v) out[key] = v;
  }
  const referrer = cleanReferrer(fields.ref) ?? cleanReferrer(refererHeader);
  if (referrer) out.referrer = referrer;
  const landing = clean(fields.landing, 300);
  if (landing?.startsWith("/")) out.landing_page = landing;
  return out;
}

/** The hidden form fields that carry attribution from the sign-in page to the form post. */
export function attributionFields(a: Attribution): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const key of UTM_KEYS) if (a[key]) fields[key] = a[key]!;
  if (a.referrer) fields.ref = a.referrer;
  if (a.landing_page) fields.landing = a.landing_page;
  return fields;
}

export function isEmpty(a: Attribution | null | undefined): boolean {
  return !a || Object.keys(a).length === 0;
}

/**
 * The same attribution as PostHog properties: on an event as is, and as $set_once person
 * properties prefixed "initial_", so the first touch stays on the person for every later event.
 */
export function attributionProperties(a: Attribution | null | undefined): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  const initial: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a ?? {})) {
    if (v === undefined) continue;
    props[k] = v;
    initial[`initial_${k}`] = v;
  }
  if (Object.keys(initial).length) props.$set_once = initial;
  return props;
}
