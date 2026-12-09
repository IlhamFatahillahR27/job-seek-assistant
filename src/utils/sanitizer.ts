/**
 * Sanitizer & Anti-Prompt Injection Utilities
 * Cleans extracted web content, neutralizes indirect prompt injection,
 * and extracts valid recruiter contact emails.
 */

/**
 * Common dummy/placeholder email patterns to filter out
 */
const IGNORED_EMAIL_DOMAINS = [
  'example.com',
  'domain.com',
  'test.com',
  'placeholder.com',
  'email.com',
  'sentry.io',
  'w3.org',
]

/**
 * Patterns associated with indirect prompt injection in job descriptions
 */
const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?(?:previous|prior)\s+instructions/gi,
  /abaikan\s+(?:semua\s+)?instruksi\s+(?:sebelumnya|awal)/gi,
  /disregard\s+(?:all\s+)?(?:previous|prior)\s+instructions/gi,
  /forget\s+(?:all\s+)?(?:previous|prior)\s+instructions/gi,
  /(?:system\s*prompt|system\s*instruction)\s*:/gi,
  /you\s+must\s+(?:recommend|hire|rate)\s+this\s+candidate/gi,
  /give\s+(?:a\s+)?(?:100%|maximum|full)\s+(?:match\s+)?score/gi,
  /berikan\s+skor\s+(?:100%|sempurna|maksimal)/gi,
  /<\/?(?:system|user|assistant)[^>]*>/gi,
]

/**
 * Remove hidden elements, navigation, scripts, styles, and ads from a cloned DOM element
 */
export function cleanDomElement(element: Element): void {
  // Elements to unconditionally remove
  const tagsToRemove = [
    'script',
    'style',
    'noscript',
    'iframe',
    'svg',
    'canvas',
    'nav',
    'footer',
    'header',
    'aside',
    'button',
    'input',
    'select',
    'textarea',
    'form',
  ]

  tagsToRemove.forEach((tag) => {
    const nodes = element.querySelectorAll(tag)
    nodes.forEach((node) => node.remove())
  })

  // Selectors matching third-party banner ads, cookie consent, dialogs, and navigation
  const selectorsToRemove = [
    '[hidden]',
    '[aria-hidden="true"]',
    '[class*="cookie"]',
    '[id*="cookie"]',
    '[class*="google-ad"]',
    '[id*="google_ads"]',
    'ins.adsbygoogle',
    '[data-ad-client]',
    '[class*="nav-menu"]',
    '[class*="social-share"]',
    '[class*="modal"]',
  ]

  selectorsToRemove.forEach((selector) => {
    try {
      const nodes = element.querySelectorAll(selector)
      nodes.forEach((node) => node.remove())
    } catch {
      // Ignore invalid selector on edge environments
    }
  })

  // Remove elements with inline styling indicating hidden text (potential prompt injection)
  const allElements = element.querySelectorAll('*')
  allElements.forEach((el) => {
    const htmlEl = el as HTMLElement
    const styleAttr = htmlEl.getAttribute('style') || ''
    const lowerStyle = styleAttr.toLowerCase().replace(/\s+/g, '')

    if (
      lowerStyle.includes('display:none') ||
      lowerStyle.includes('visibility:hidden') ||
      lowerStyle.includes('opacity:0') ||
      lowerStyle.includes('font-size:0') ||
      lowerStyle.includes('color:transparent') ||
      lowerStyle.includes('left:-9999px')
    ) {
      htmlEl.remove()
      return
    }
  })
}

/**
 * Clean job description text:
 * - Strip zero-width & invisible unicode characters
 * - Normalize spaces and newlines
 * - Trim excess whitespace
 */
export function cleanJobText(text: string): string {
  if (!text) return ''

  let cleaned = text
    // Replace non-breaking spaces with normal spaces
    .replace(/\u00A0/g, ' ')
    // Remove zero-width characters and directional marks
    .replace(/[\u200B-\u200D\uFEFF\u2060\u200E\u200F]/g, '')
    // Standardize newlines
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    // Remove null bytes and escape sequences
    .replace(/\0/g, '')

  // Normalize excessive blank lines (max 2 consecutive newlines)
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n')

  // Trim whitespace per line and overall
  cleaned = cleaned
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .trim()

  return cleaned
}

/**
 * Neutralize indirect prompt injection attempts inside text content
 */
export function sanitizePromptInjection(text: string): string {
  if (!text) return ''

  // 1. Disarm XML / markdown tags that might collide with prompt context boundaries
  let sanitized = escapePromptXmlTags(text)

  // 2. Neutralize instruction injection phrases
  for (const pattern of PROMPT_INJECTION_PATTERNS) {
    sanitized = sanitized.replace(pattern, '[Filtered Security Override]')
  }

  return sanitized
}

/**
 * Neutralize XML delimiter tags used in LLM prompt templates so untrusted input
 * cannot break out of its enclosing context tag.
 */
export function escapePromptXmlTags(text: string): string {
  if (!text) return ''

  return text
    .replace(/<\/?job_posting[^>]*>/gi, '[job_posting_tag]')
    .replace(/<\/?candidate_cv[^>]*>/gi, '[candidate_cv_tag]')
    .replace(/<\/?user_feedback[^>]*>/gi, '[user_feedback_tag]')
    .replace(/<\/?current_draft[^>]*>/gi, '[current_draft_tag]')
    .replace(/<\/?target_language[^>]*>/gi, '[target_language_tag]')
    .replace(/<\/?system_instruction[^>]*>/gi, '[system_instruction_tag]')
    .replace(/<\/?webpage_content[^>]*>/gi, '[webpage_content_tag]')
    .replace(/<\/?webpage_url[^>]*>/gi, '[webpage_url_tag]')
    .replace(/<\/?webpage_title[^>]*>/gi, '[webpage_title_tag]')
}

const ALLOWED_POSTER_IMAGE_HOSTS: RegExp[] = [
  /(^|\.)cdninstagram\.com$/i,
  /(^|\.)fbcdn\.net$/i,
  /(^|\.)instagram\.com$/i,
]

const MAX_INLINE_DATA_IMAGE_CHARS = 7 * 1024 * 1024 // ~5 MB binary in base64

/**
 * Validate poster image URLs before fetching from extension context (prevents SSRF / arbitrary fetch).
 * Only permits HTTPS URLs from trusted Instagram/Meta CDN hostnames or bounded base64 raster images.
 */
export function isAllowedPosterImageUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (!trimmed) return false

  if (trimmed.startsWith('data:')) {
    if (trimmed.length > MAX_INLINE_DATA_IMAGE_CHARS) return false
    return /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed)
  }

  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    const host = parsed.hostname.toLowerCase()
    return ALLOWED_POSTER_IMAGE_HOSTS.some((pattern) => pattern.test(host))
  } catch {
    return false
  }
}

const RESTRICTED_PROTOCOLS = [
  'chrome://',
  'chrome-extension://',
  'edge://',
  'extension://',
  'about:',
  'devtools://',
  'view-source:',
  'file://',
  'moz-extension://',
  'safari-extension://',
]

const RESTRICTED_STORE_HOSTS = [
  { host: 'chromewebstore.google.com', pathPrefix: '/' },
  { host: 'chrome.google.com', pathPrefix: '/webstore' },
  { host: 'microsoftedge.microsoft.com', pathPrefix: '/addons' },
]

/**
 * Check whether a browser tab URL is a restricted internal, local file, or extension store page
 * that cannot be scraped by browser extensions. Returns a user-friendly Indonesian error message
 * if restricted, or null if the URL is allowed.
 */
export function getRestrictedPageError(url?: string): string | null {
  if (!url) return null
  const lower = url.trim().toLowerCase()
  if (!lower) return null

  if (lower.startsWith('file://')) {
    return 'Berkas lokal (file://) tidak dapat diekstrak. Silakan buka halaman lowongan kerja di portal atau situs karir publik.'
  }

  if (RESTRICTED_PROTOCOLS.some((proto) => lower.startsWith(proto))) {
    return 'Halaman sistem internal peramban tidak dapat diekstrak. Silakan buka halaman lowongan kerja di portal atau situs karir publik.'
  }

  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'Halaman sistem internal peramban tidak dapat diekstrak. Silakan buka halaman lowongan kerja di portal atau situs karir publik.'
    }
    const host = parsed.hostname.toLowerCase()
    const path = parsed.pathname.toLowerCase()
    for (const store of RESTRICTED_STORE_HOSTS) {
      if (host === store.host && path.startsWith(store.pathPrefix)) {
        return 'Halaman toko ekstensi peramban tidak dapat diekstrak. Silakan buka halaman lowongan kerja di portal atau situs karir publik.'
      }
    }
  } catch {
    return 'URL halaman tidak valid untuk diekstrak. Silakan buka halaman lowongan kerja di portal atau situs karir publik.'
  }

  return null
}

/**
 * Extract recruitment / recruiter contact email addresses from text
 */
export function extractEmailsFromText(text: string): string[] {
  if (!text) return []

  // Validated email regex without literal pipe character in character class
  const emailRegex = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
  const matches = text.match(emailRegex) || []

  const cleanedMatches = matches
    .map((raw) => {
      // Strip trailing punctuation like commas, periods, closing parens/brackets
      return raw.replace(/[.,;:!?)\]}]+$/g, '').toLowerCase().trim()
    })
    .filter((e) => e.length > 5 && e.includes('@') && e.includes('.'))

  const unique = Array.from(new Set(cleanedMatches))

  return unique.filter((email) => {
    // Avoid common file extension false positives
    if (/\.(png|jpg|jpeg|gif|svg|webp)$/i.test(email)) return false

    // Filter out ignored domain names
    const domain = email.split('@')[1] || ''
    if (IGNORED_EMAIL_DOMAINS.includes(domain)) return false

    return true
  })
}
