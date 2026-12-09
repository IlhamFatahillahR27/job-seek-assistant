// Background Service Worker (Manifest V3)
// Configures extension behavior and handles privileged cross-context messages

import { GoogleAuthService } from '@/services/googleAuth'
import { GoogleDriveService, GoogleDriveError } from '@/services/googleDrive'
import { MimeBuilderService, type MimeAttachment } from '@/services/mimeBuilder'
import { GmailClientService, GmailClientError } from '@/services/gmailClient'
import { storageService, STORAGE_KEYS } from '@/services/storage'
import { getRestrictedPageError } from '@/utils/sanitizer'
import type { ExtensionMessage } from '@/types/messages'
import type { EmailDispatchResult, EmailDispatchHistoryItem } from '@/types/email'

async function configureSidePanelBehavior(): Promise<void> {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    try {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
    } catch (error) {
      console.warn('[JobSeekAssistant] Failed to set side panel behavior:', error)
    }
  }
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onInstalled) {
  chrome.runtime.onInstalled.addListener(async () => {
    await configureSidePanelBehavior()
  })
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onStartup) {
  chrome.runtime.onStartup.addListener(async () => {
    await configureSidePanelBehavior()
  })
}

async function withTokenRefresh<T>(
  action: (token: string) => Promise<T>,
  contextDesc = 'operasi Google Workspace'
): Promise<T> {
  const token = await GoogleAuthService.getValidToken(false)
  if (!token) {
    throw new Error('Google Workspace belum terhubung. Silakan hubungkan akun Google di tab Pengaturan.')
  }

  try {
    return await action(token)
  } catch (err: any) {
    const isAuthError =
      (err instanceof GoogleDriveError && err.isAuthError) ||
      (err instanceof GmailClientError && err.isAuthError) ||
      err?.status === 401 ||
      err?.message?.includes('401') ||
      err?.message?.includes('kedaluwarsa')

    if (isAuthError && token !== 'demo_mock_token_12345') {
      console.warn(`[Background] 401 Auth Error during ${contextDesc}. Attempting silent token refresh...`)
      await GoogleAuthService.invalidateToken(token)
      const freshToken = await GoogleAuthService.getValidToken(false)
      if (freshToken) {
        return await action(freshToken)
      } else {
        const settings = await storageService.get<any>(STORAGE_KEYS.SETTINGS, {})
        await storageService.set(STORAGE_KEYS.SETTINGS, {
          ...settings,
          googleAuthStatus: 'disconnected',
          googleAccessToken: '',
          googleTokenExpiresAt: 0,
        })
        throw new Error('Sesi Google Workspace telah berakhir. Silakan klik tombol "Hubungkan Akun Google" di tab Pengaturan.')
      }
    }
    throw err
  }
}

export function isPrivilegedSender(sender: chrome.runtime.MessageSender): boolean {
  // Sender must explicitly match this extension's own runtime ID
  if (!sender.id || !chrome.runtime?.id || sender.id !== chrome.runtime.id) {
    return false
  }
  // Content scripts running inside web pages always have sender.tab defined.
  // Internal extension UI (Sidepanel) has no sender.tab.
  if (sender.tab) {
    return false
  }
  return true
}

const PRIVILEGED_MESSAGE_TYPES = new Set([
  'SCRAPE_JOB_PAGE',
  'SEND_GMAIL_REQUEST',
])

// Listen for cross-context messages from internal Side Panel UI
if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message: ExtensionMessage, sender, sendResponse) => {
  if (!message || typeof message !== 'object' || typeof (message as any).type !== 'string') {
    return false
  }

  const messageType = message.type

  const handleMessage = async () => {
    try {
      if (PRIVILEGED_MESSAGE_TYPES.has(messageType) && !isPrivilegedSender(sender)) {
        throw new Error('Akses ditolak: Operasi istimewa ini hanya dapat dipanggil dari antarmuka internal ekstensi.')
      }

      switch (message.type) {
        case 'SCRAPE_JOB_PAGE': {
          const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true })
          if (!activeTab || !activeTab.id) {
            throw new Error('Tidak ada tab aktif yang ditemukan.')
          }

          const restrictedError = getRestrictedPageError(activeTab.url)
          if (restrictedError) {
            throw new Error(restrictedError)
          }

          try {
            return await chrome.tabs.sendMessage(activeTab.id, { type: 'SCRAPE_JOB_PAGE' })
          } catch (tabErr) {
            // Auto-inject content script if receiving end does not exist (e.g. extension reload)
            if (chrome.scripting && chrome.runtime?.getManifest) {
              try {
                const manifest = chrome.runtime.getManifest()
                const scriptFiles = manifest.content_scripts?.[0]?.js
                if (scriptFiles && scriptFiles.length > 0) {
                  await chrome.scripting.executeScript({
                    target: { tabId: activeTab.id },
                    files: scriptFiles,
                  })
                  await new Promise((r) => setTimeout(r, 200))
                  return await chrome.tabs.sendMessage(activeTab.id, { type: 'SCRAPE_JOB_PAGE' })
                }
              } catch (injectErr) {
                console.warn('[Background] Dynamic script injection attempt failed:', injectErr)
              }
            }
            throw tabErr
          }
        }

        case 'SEND_GMAIL_REQUEST': {
          const payload = message.payload
          if (!payload || typeof payload !== 'object') {
            throw new Error('Payload permintaan pengiriman email tidak valid.')
          }
          if (payload.action !== 'draft' && payload.action !== 'direct') {
            throw new Error('Tindakan pengiriman Gmail tidak valid (harus "draft" atau "direct").')
          }

          const recipientClean = payload.recipientEmail?.trim()
          if (!recipientClean) {
            throw new Error('Alamat email penerima tidak boleh kosong.')
          }
          if (/[\r\n]/.test(recipientClean) || /[\r\n]/.test(payload.subject || '')) {
            throw new Error('Format email atau subjek tidak valid (karakter baris baru tidak diizinkan).')
          }
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientClean)) {
            throw new Error('Format alamat email penerima tidak valid.')
          }
          if (!payload.subject?.trim()) {
            throw new Error('Subjek email tidak boleh kosong.')
          }
          if (!payload.body?.trim()) {
            throw new Error('Isi email tidak boleh kosong.')
          }

          const subjectClean = payload.subject.trim()
          const bodyText = payload.body

          const dispatchResult = await withTokenRefresh(async (activeToken) => {
            let attachment: MimeAttachment | undefined
            if (payload.attachmentFileId) {
              try {
                const downloadedPdf = await GoogleDriveService.downloadFileAsPdf(
                  activeToken,
                  payload.attachmentFileId,
                  payload.attachmentMimeType,
                  payload.attachmentFileName || 'CV_Resume.pdf'
                )
                attachment = {
                  filename: downloadedPdf.fileName,
                  mimeType: 'application/pdf',
                  data: downloadedPdf.content,
                }
              } catch (attachErr: any) {
                console.warn('[Background] Failed to download PDF attachment:', attachErr)
                throw new Error(`Gagal melampirkan berkas CV dari Google Drive: ${attachErr.message}`)
              }
            }

            const rawBase64Url = MimeBuilderService.buildRfc2822Base64Url({
              to: recipientClean,
              subject: subjectClean,
              body: bodyText,
              attachment,
            })

            let res: any
            if (payload.action === 'draft') {
              res = await GmailClientService.createDraft(activeToken, rawBase64Url)
            } else if (payload.action === 'direct') {
              res = await GmailClientService.sendMessage(activeToken, rawBase64Url)
            } else {
              throw new Error('Tindakan pengiriman Gmail tidak valid.')
            }
            return { res, attachment }
          }, 'pengiriman Gmail')

          const successResult: EmailDispatchResult = {
            success: true,
            action: payload.action,
            draftId: dispatchResult.res.draftId,
            messageId: dispatchResult.res.messageId,
            dispatchedAt: new Date().toISOString(),
          }

          // Persist to email dispatch history
          try {
            const history = await storageService.get<EmailDispatchHistoryItem[]>(
              STORAGE_KEYS.EMAIL_DRAFTS,
              []
            )
            const historyItem: EmailDispatchHistoryItem = {
              id: `dispatch_${Date.now()}`,
              recipientEmail: recipientClean,
              subject: subjectClean,
              action: payload.action,
              status: 'success',
              draftId: dispatchResult.res.draftId,
              messageId: dispatchResult.res.messageId,
              attachmentIncluded: !!dispatchResult.attachment,
              attachmentName: dispatchResult.attachment?.filename,
              dispatchedAt: successResult.dispatchedAt,
            }
            await storageService.set(STORAGE_KEYS.EMAIL_DRAFTS, [historyItem, ...history].slice(0, 15))
          } catch (histErr) {
            console.warn('[Background] Failed to save dispatch history:', histErr)
          }

          return {
            type: 'SEND_GMAIL_SUCCESS',
            payload: successResult,
          }
        }

        default:
          return null
      }
    } catch (error: any) {
      console.error(`[Background] Error handling message "${messageType}":`, error)
      return {
        type: 'API_ERROR',
        error: error?.message || 'Terjadi kesalahan internal',
      }
    }
  }

  handleMessage().then(sendResponse)
  return true // Indicates async response
  })
}
