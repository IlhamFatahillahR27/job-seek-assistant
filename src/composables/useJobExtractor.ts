import { ref } from 'vue'
import { useCurrentJob, useAppSettings } from './useStorageState'
import { GeminiClientService } from '@/services/geminiClient'
import { extractJobFromDocument } from '@/content/scrapers'
import { getRestrictedPageError, isAllowedPosterImageUrl } from '@/utils/sanitizer'
import type { JobDetails } from '@/types/job'
import type { ExtensionMessage } from '@/types/messages'

const MAX_POSTER_IMAGE_BYTES = 5 * 1024 * 1024 // 5 MB
const POSTER_FETCH_TIMEOUT_MS = 10000

export function useJobExtractor() {
  const { currentJob, saveCurrentJob, clearCurrentJob } = useCurrentJob()
  const { settings } = useAppSettings()
  const isExtracting = ref(false)
  const isExtractingAi = ref(false)
  const extractionError = ref<string | null>(null)
  const successMessage = ref<string | null>(null)

  /**
   * Extract job posting from the currently active browser tab.
   * If forceAi is true or if DOM extraction produces incomplete text,
   * it seamlessly falls back to Gemini AI extraction.
   */
  const extractFromActiveTab = async (options?: { forceAi?: boolean }): Promise<JobDetails> => {
    isExtracting.value = true
    if (options?.forceAi) isExtractingAi.value = true
    extractionError.value = null
    successMessage.value = null

    try {
      if (typeof chrome === 'undefined' || !chrome.tabs) {
        throw new Error('Chrome Extension Tabs API tidak tersedia di lingkungan ini.')
      }

      // 1. Get the currently focused active tab
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
      const activeTab = tabs[0]

      if (!activeTab || !activeTab.id) {
        throw new Error('Tidak dapat mendeteksi tab browser yang sedang aktif.')
      }

      const url = activeTab.url || ''
      const restrictedError = getRestrictedPageError(url)
      if (restrictedError) {
        throw new Error(restrictedError)
      }

      // 2. Send SCRAPE_JOB_PAGE message to the content script in active tab
      let response: any
      try {
        response = await chrome.tabs.sendMessage(activeTab.id, {
          type: 'SCRAPE_JOB_PAGE',
        } as ExtensionMessage)
      } catch (sendErr: any) {
        console.warn('[useJobExtractor] Direct message failed, attempting dynamic injection or bridge:', sendErr)

        const tryDynamicInject = async () => {
          if (chrome.scripting && chrome.runtime?.getManifest) {
            const manifest = chrome.runtime.getManifest()
            const scriptFiles = manifest.content_scripts?.[0]?.js
            if (scriptFiles && scriptFiles.length > 0) {
              await chrome.scripting.executeScript({
                target: { tabId: activeTab.id! },
                files: scriptFiles,
              })
              // Short breather for the listener to bind
              await new Promise((r) => setTimeout(r, 200))
              return await chrome.tabs.sendMessage(activeTab.id!, {
                type: 'SCRAPE_JOB_PAGE',
              } as ExtensionMessage)
            }
          }
          return null
        }

        // Self-contained fallback for custom career sites (outside static content_scripts matches):
        // reads page HTML via chrome.scripting.executeScript({ func }) without requiring web_accessible_resources,
        // then parses it inside an inert DOMParser document in the Side Panel.
        const tryInlineDomExtraction = async () => {
          if (!chrome.scripting?.executeScript || typeof DOMParser === 'undefined') return null
          const results = await chrome.scripting.executeScript({
            target: { tabId: activeTab.id! },
            func: () => ({
              html: document.documentElement?.outerHTML?.slice(0, 1_500_000) || '',
              title: document.title || '',
              url: window.location.href || '',
            }),
          })
          const snapshot = results?.[0]?.result
          if (!snapshot || !snapshot.html) return null

          const inertDoc = new DOMParser().parseFromString(snapshot.html, 'text/html')
          if (!inertDoc.title && snapshot.title) {
            inertDoc.title = snapshot.title
          }
          const jobDetails = extractJobFromDocument(inertDoc, snapshot.url || url)
          return {
            type: 'SCRAPE_JOB_SUCCESS',
            payload: jobDetails,
          }
        }

        // Auto-recovery: dynamically inject on demand using chrome.scripting API
        try {
          response = await tryDynamicInject()
        } catch (injectErr) {
          console.warn('[useJobExtractor] Initial dynamic injection failed:', injectErr)
        }

        if (!response) {
          try {
            response = await tryInlineDomExtraction()
          } catch (inlineErr) {
            console.warn('[useJobExtractor] Inline extraction before permission prompt failed:', inlineErr)
          }
        }

        // If on a custom HTTPS career page without pre-granted host permission, request per-origin permission on user gesture
        if (!response && url && typeof chrome.permissions?.request === 'function') {
          try {
            const parsedOrigin = new URL(url)
            if (parsedOrigin.protocol === 'https:') {
              const originPattern = `${parsedOrigin.origin}/*`
              const granted = await chrome.permissions.request({ origins: [originPattern] })
              if (granted) {
                try {
                  response = await tryDynamicInject()
                } catch {
                  // Fall back to self-contained inline snapshot extraction
                }
                if (!response) {
                  response = await tryInlineDomExtraction()
                }
              }
            }
          } catch (permErr) {
            console.warn('[useJobExtractor] Optional host permission request failed:', permErr)
          }
        }

        if (!response) {
          try {
            response = await chrome.runtime.sendMessage({
              type: 'SCRAPE_JOB_PAGE',
            } as ExtensionMessage)
          } catch {
            if (!url) {
              throw new Error(
                'Ekstensi tidak memiliki izin membaca halaman ini (halaman sistem peramban atau tab berpindah). Buka halaman lowongan kerja publik lalu klik ikon ekstensi kembali.'
              )
            }
            throw new Error(
              'Ekstensi belum tersambung ke halaman ini. Silakan muat ulang (refresh/F5) halaman lowongan kerja tersebut atau berikan izin akses situs lalu coba lagi.'
            )
          }
        }
      }

      if (!response) {
        throw new Error('Tidak menerima respons dari halaman lowongan.')
      }

      if (response.type === 'API_ERROR' || response.error) {
        throw new Error(response.error || 'Terjadi kesalahan saat mengekstrak halaman.')
      }

      if (response.type === 'SCRAPE_JOB_SUCCESS' && response.payload) {
        let jobData = response.payload as JobDetails
        if (!jobData.url || jobData.url === 'about:blank') {
          jobData.url = url
        }

        const isInstagram =
          jobData.platform === 'instagram' ||
          (() => {
            try {
              const parsed = new URL(url)
              return /(^|\.)instagram\.com$/i.test(parsed.hostname)
            } catch {
              return false
            }
          })()
        const hasPosterImages = !!(jobData.posterImages && jobData.posterImages.length > 0)
        const isDescIncomplete =
          !jobData.description ||
          jobData.description.trim().length < 50 ||
          jobData.description.includes('tidak ditemukan')

        const shouldRunAi = options?.forceAi || isInstagram || hasPosterImages || (isDescIncomplete && !!jobData.rawPageText)

        if (shouldRunAi) {
          try {
            isExtractingAi.value = true
            const hasApiKey = !!settings.value.geminiApiKey?.trim()

            // Prepare images if extracting from Instagram or page with poster images
            const imagesForAi: Array<{ data: string; mimeType: string }> = []

            if (hasPosterImages && jobData.posterImages) {
              for (const imgUrl of jobData.posterImages.slice(0, 3)) {
                if (!isAllowedPosterImageUrl(imgUrl)) {
                  console.warn('[useJobExtractor] Blocked disallowed poster image URL:', imgUrl)
                  continue
                }

                if (imgUrl.startsWith('data:')) {
                  const mime = imgUrl.substring(imgUrl.indexOf(':') + 1, imgUrl.indexOf(';')) || 'image/jpeg'
                  const b64 = imgUrl.split(',')[1]
                  if (b64) imagesForAi.push({ data: b64, mimeType: mime })
                } else {
                  // Fetch validated HTTPS CDN image without credentials and with strict size/type bounds
                  const controller = new AbortController()
                  const timeoutId = setTimeout(() => controller.abort(), POSTER_FETCH_TIMEOUT_MS)
                  try {
                    const res = await fetch(imgUrl, {
                      credentials: 'omit',
                      signal: controller.signal,
                    })
                    clearTimeout(timeoutId)

                    if (res.ok) {
                      const contentLength = Number(res.headers?.get?.('content-length') || 0)
                      if (contentLength > MAX_POSTER_IMAGE_BYTES) {
                        console.warn('[useJobExtractor] Skipped oversized poster image:', contentLength)
                        continue
                      }

                      const contentType = (res.headers?.get?.('content-type') || '').toLowerCase()
                      if (contentType && !contentType.startsWith('image/')) {
                        console.warn('[useJobExtractor] Skipped non-image poster response:', contentType)
                        continue
                      }

                      const blob = await res.blob()
                      if (blob.size > MAX_POSTER_IMAGE_BYTES) {
                        console.warn('[useJobExtractor] Skipped oversized poster blob:', blob.size)
                        continue
                      }
                      if (blob.type && !blob.type.toLowerCase().startsWith('image/')) {
                        console.warn('[useJobExtractor] Skipped non-image poster blob:', blob.type)
                        continue
                      }

                      const b64 = await new Promise<string | null>((resolve) => {
                        const reader = new FileReader()
                        reader.onloadend = () => {
                          const resStr = reader.result as string
                          resolve(resStr ? resStr.split(',')[1] || null : null)
                        }
                        reader.onerror = () => resolve(null)
                        reader.readAsDataURL(blob)
                      })
                      if (b64) {
                        imagesForAi.push({ data: b64, mimeType: blob.type || 'image/jpeg' })
                      }
                    }
                  } catch (fetchErr) {
                    clearTimeout(timeoutId)
                    console.warn('[useJobExtractor] Could not fetch poster image URL:', imgUrl, fetchErr)
                  }
                }
              }
            }

            // If on Instagram and direct image download was empty/blocked, capture visible tab as seamless fallback
            if (isInstagram && imagesForAi.length === 0) {
              try {
                if (chrome.tabs && chrome.tabs.captureVisibleTab) {
                  const dataUrl = await chrome.tabs.captureVisibleTab(activeTab.windowId || (null as any), {
                    format: 'jpeg',
                    quality: 85,
                  })
                  if (dataUrl) {
                    const b64 = dataUrl.split(',')[1]
                    if (b64) {
                      imagesForAi.push({ data: b64, mimeType: 'image/jpeg' })
                    }
                  }
                }
              } catch (captureErr) {
                console.warn('[useJobExtractor] captureVisibleTab fallback encountered an issue:', captureErr)
              }
            }

            const aiJob = await GeminiClientService.extractJobWithAI({
              apiKey: settings.value.geminiApiKey || '',
              model: settings.value.geminiModel,
              pageText: jobData.rawPageText || jobData.description || '',
              url: jobData.url,
              pageTitle: activeTab.title,
              images: imagesForAi.length > 0 ? imagesForAi : undefined,
              forceDemo: !hasApiKey,
            })

            jobData = {
              ...aiJob,
              id: jobData.id || aiJob.id,
              url: jobData.url,
              platform: jobData.platform || aiJob.platform,
              title:
                aiJob.title && aiJob.title !== 'Posisi Lowongan'
                  ? aiJob.title
                  : jobData.title || aiJob.title,
              company:
                aiJob.company && aiJob.company !== 'Perusahaan'
                  ? aiJob.company
                  : jobData.company || aiJob.company,
              posterImages: jobData.posterImages,
              extractionMethod: 'ai',
            }

            await saveCurrentJob(jobData)
            const methodLabel = imagesForAi.length > 0 ? 'Gemini AI Vision ✨' : 'Gemini AI ✨'
            successMessage.value = `Berhasil mengekstrak "${jobData.title}" dari ${jobData.company} menggunakan ${methodLabel}`
            return jobData
          } catch (aiErr: any) {
            console.warn('[useJobExtractor] AI extraction encountered an issue, keeping DOM data:', aiErr)
            if (options?.forceAi) {
              throw aiErr
            }
            if (isDescIncomplete && jobData.rawPageText && jobData.rawPageText.length > 50) {
              // Graceful fallback to raw visible text from page if AI fails
              jobData.description = jobData.rawPageText.slice(0, 2000).trim()
            }
          } finally {
            isExtractingAi.value = false
          }
        }

        await saveCurrentJob(jobData)
        successMessage.value = `Berhasil mengekstrak "${jobData.title}" dari ${jobData.company}`
        return jobData
      }

      throw new Error('Format respons ekstraksi tidak dikenali.')
    } catch (err: any) {
      const msg = err.message || 'Gagal mengekstrak data lowongan kerja'
      extractionError.value = msg
      throw err
    } finally {
      isExtracting.value = false
      isExtractingAi.value = false
    }
  }

  /**
   * Update and save current job details
   */
  const updateJob = async (updated: JobDetails) => {
    await saveCurrentJob(updated)
    successMessage.value = 'Data lowongan berhasil disimpan.'
  }

  /**
   * Remove stored job
   */
  const resetJob = async () => {
    await clearCurrentJob()
    extractionError.value = null
    successMessage.value = null
  }

  /**
   * Create an empty job template for manual input
   */
  const createEmptyJob = (): JobDetails => {
    return {
      id: `manual_${Date.now()}`,
      url: '',
      title: '',
      company: '',
      location: '',
      workplaceType: 'Unspecified',
      description: '',
      requirements: '',
      recruiterEmail: '',
      platform: 'custom',
      extractedAt: new Date().toISOString(),
    }
  }

  /**
   * Dedicated helper to explicitly extract via Gemini AI
   */
  const extractWithAI = () => extractFromActiveTab({ forceAi: true })

  return {
    currentJob,
    isExtracting,
    isExtractingAi,
    extractionError,
    successMessage,
    extractFromActiveTab,
    extractWithAI,
    updateJob,
    resetJob,
    createEmptyJob,
  }
}
