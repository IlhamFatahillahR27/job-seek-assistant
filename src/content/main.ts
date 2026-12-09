/**
 * Content Script Entry Point (Manifest V3)
 * Injected into web pages to extract job postings on demand when requested
 * by the Side Panel or Background Service Worker.
 */

import { extractJobFromDocument } from './scrapers'
import type { ExtensionMessage } from '@/types/messages'

const CONTENT_SCRIPT_GUARD_KEY = '__JSA_CONTENT_SCRIPT_REGISTERED__'

// Singleton guard: prevents duplicate message listeners when dynamically re-injected
if (!(globalThis as any)[CONTENT_SCRIPT_GUARD_KEY]) {
  ;(globalThis as any)[CONTENT_SCRIPT_GUARD_KEY] = true

  // Listen for scrape requests from Side Panel or Background Worker
  chrome.runtime.onMessage.addListener((message: ExtensionMessage, _sender, sendResponse) => {
    if (message && typeof message === 'object' && message.type === 'SCRAPE_JOB_PAGE') {
      try {
        const jobDetails = extractJobFromDocument(document, window.location.href)
        sendResponse({
          type: 'SCRAPE_JOB_SUCCESS',
          payload: jobDetails,
        })
      } catch (error: any) {
        console.error('[JobSeekAssistant ContentScript] Extraction error:', error)
        sendResponse({
          type: 'API_ERROR',
          error: error?.message || 'Gagal mengekstrak data lowongan dari halaman ini.',
        })
      }
    }

    // Return false/undefined since extraction is synchronous
    return false
  })
}
