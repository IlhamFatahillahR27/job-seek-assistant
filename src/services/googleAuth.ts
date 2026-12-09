/**
 * Google Workspace Authentication Service
 * Manages OAuth2 tokens using chrome.identity with auto-refresh,
 * user profile retrieval, revocation, and demo mode support.
 */

import { storageService, STORAGE_KEYS, SESSION_STORAGE_KEYS } from './storage'
import { DEFAULT_SETTINGS, type AppSettings, type GoogleAuthStatus } from '@/types/settings'

export interface GoogleUserProfile {
  id: string
  email: string
  name: string
  picture?: string
}

export interface AuthResult {
  token: string
  profile: GoogleUserProfile
}

interface StoredGoogleAuthSession {
  token: string
  expiresAt: number
  source: 'web_auth_flow' | 'get_auth_token'
}

export class GoogleAuthError extends Error {
  public status?: number
  public isAuthError: boolean
  public isOfflineError: boolean

  constructor(message: string, options?: { status?: number; isAuthError?: boolean; isOfflineError?: boolean }) {
    super(message)
    this.name = 'GoogleAuthError'
    this.status = options?.status
    this.isAuthError = Boolean(options?.isAuthError || options?.status === 401)
    this.isOfflineError = Boolean(options?.isOfflineError)
  }
}

// Default TTL (50 minutes) for OAuth tokens when Google does not provide expires_in (e.g. getAuthToken)
const DEFAULT_TOKEN_TTL_MS = 50 * 60 * 1000
// Small clock-skew buffer so tokens refresh slightly before actual expiration
const TOKEN_EXPIRY_BUFFER_MS = 60 * 1000

const GOOGLE_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/drive.appdata',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/gmail.compose',
].join(' ')

function generateCsprngStateToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(24)
    crypto.getRandomValues(bytes)
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  }
  throw new Error('Web Crypto API (crypto.getRandomValues) tidak tersedia untuk menghasilkan state OAuth yang aman.')
}

export class GoogleAuthService {
  private static cachedToken: string | null = null

  /**
   * Check whether chrome.identity API is accessible in current context
   */
  private static isIdentityAvailable(): boolean {
    return (
      typeof chrome !== 'undefined' &&
      !!chrome.identity &&
      !!chrome.identity.getAuthToken
    )
  }

  /**
   * Read the ephemeral session token (migrating and scrubbing any legacy plaintext token from local storage)
   */
  private static async readSessionToken(settings: AppSettings): Promise<StoredGoogleAuthSession | null> {
    const session = await storageService.getSession<StoredGoogleAuthSession | null>(
      SESSION_STORAGE_KEYS.GOOGLE_AUTH_SESSION,
      null
    )

    // Migrate & scrub legacy token previously stored in chrome.storage.local
    if (settings.googleAccessToken) {
      const legacyToken = settings.googleAccessToken
      const legacyExpiresAt =
        settings.googleTokenExpiresAt || Date.now() + DEFAULT_TOKEN_TTL_MS

      await storageService.set(STORAGE_KEYS.SETTINGS, {
        ...DEFAULT_SETTINGS,
        ...settings,
        googleAccessToken: '',
      })

      if (!session?.token && legacyToken !== 'demo_mock_token_12345') {
        const migrated: StoredGoogleAuthSession = {
          token: legacyToken,
          expiresAt: legacyExpiresAt,
          source: 'web_auth_flow',
        }
        await storageService.setSession(SESSION_STORAGE_KEYS.GOOGLE_AUTH_SESSION, migrated)
        return migrated
      }
    }

    return session?.token ? session : null
  }

  /**
   * Retrieve active token or refresh silently if available
   */
  static async getValidToken(interactive = false): Promise<string | null> {
    const settings = await storageService.get<AppSettings>(
      STORAGE_KEYS.SETTINGS,
      {} as AppSettings
    )

    // Check if demo mode is enabled
    if (settings.useDemoDriveMode) {
      return 'demo_mock_token_12345'
    }

    // Check ephemeral access token stored in chrome.storage.session
    const session = await this.readSessionToken(settings)
    if (session?.token) {
      const isExpired = session.expiresAt > 0 && Date.now() >= session.expiresAt
      if (isExpired) {
        if (session.source === 'web_auth_flow') {
          console.warn('[GoogleAuthService] Custom OAuth token expired, re-auth needed.')
          await this.invalidateToken(session.token)
          return null
        }

        // getAuthToken flow: drop stale cached token and attempt silent refresh below
        if (this.isIdentityAvailable()) {
          await new Promise<void>((resolve) => {
            chrome.identity.removeCachedAuthToken({ token: session.token }, () => resolve())
          }).catch(() => {})
        }
        await storageService.removeSession(SESSION_STORAGE_KEYS.GOOGLE_AUTH_SESSION)
        this.cachedToken = null
      } else {
        this.cachedToken = session.token
        return session.token
      }
    }

    if (!this.isIdentityAvailable()) {
      console.warn('[GoogleAuthService] chrome.identity is not available in this environment.')
      return null
    }

    try {
      const token = await new Promise<string | null>((resolve, reject) => {
        chrome.identity.getAuthToken({ interactive }, (res: any) => {
          if (chrome.runtime.lastError) {
            const err = chrome.runtime.lastError.message || 'Authentication error'
            if (!interactive) {
              // Non-interactive silent failure is normal when user is not signed in
              resolve(null)
            } else {
              reject(new Error(err))
            }
          } else {
            const tokenStr = typeof res === 'string' ? res : res?.token || null
            resolve(tokenStr)
          }
        })
      })

      if (token) {
        this.cachedToken = token
        await storageService.setSession<StoredGoogleAuthSession>(
          SESSION_STORAGE_KEYS.GOOGLE_AUTH_SESSION,
          {
            token,
            expiresAt: Date.now() + DEFAULT_TOKEN_TTL_MS,
            source: 'get_auth_token',
          }
        )
      }
      return token
    } catch (error) {
      console.error('[GoogleAuthService] Error in getValidToken:', error)
      throw error
    }
  }

  /**
   * Execute a Google API operation with automatic single-retry silent token refresh on HTTP 401.
   */
  static async withTokenRefresh<T>(
    action: (token: string) => Promise<T>,
    contextDesc = 'operasi Google Workspace'
  ): Promise<T> {
    const token = await this.getValidToken(false)
    if (!token) {
      throw new GoogleAuthError(
        'Sesi Google Workspace belum aktif atau telah berakhir. Silakan masuk kembali.',
        { status: 401, isAuthError: true }
      )
    }

    try {
      return await action(token)
    } catch (err: any) {
      const isAuthErr =
        err?.isAuthError === true ||
        err?.status === 401 ||
        err?.message?.includes('401') ||
        err?.message?.includes('kedaluwarsa') ||
        err?.message?.includes('Unauthorized')

      if (isAuthErr && token !== 'demo_mock_token_12345') {
        console.warn(`[GoogleAuthService] 401 during ${contextDesc}. Attempting silent token refresh...`)
        const session = await storageService.getSession<StoredGoogleAuthSession | null>(
          SESSION_STORAGE_KEYS.GOOGLE_AUTH_SESSION,
          null
        )

        if (session?.source === 'get_auth_token' && this.isIdentityAvailable()) {
          await new Promise<void>((resolve) => {
            chrome.identity.removeCachedAuthToken({ token }, () => resolve())
          }).catch(() => {})
          await storageService.removeSession(SESSION_STORAGE_KEYS.GOOGLE_AUTH_SESSION)
          this.cachedToken = null

          const freshToken = await this.getValidToken(false)
          if (freshToken && freshToken !== token) {
            return await action(freshToken)
          }
        }

        await this.invalidateToken(token)
      }
      throw err
    }
  }

  /**
   * Fetch user profile from Google UserInfo API using an access token
   */
  static async fetchUserProfile(token: string): Promise<GoogleUserProfile> {
    if (token === 'demo_mock_token_12345') {
      return {
        id: 'demo_user_001',
        email: 'test.user@example.com',
        name: 'Test User (Demo)',
        picture: 'https://lh3.googleusercontent.com/a/default-user=s96-c',
      }
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      throw new GoogleAuthError(
        'Koneksi offline: Tidak dapat memverifikasi profil Google saat terputus dari internet.',
        { isOfflineError: true }
      )
    }

    try {
      const response = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      })

      if (!response.ok) {
        if (response.status === 401) {
          // Token might have expired, invalidate cached token
          await this.invalidateToken(token)
          throw new GoogleAuthError(
            'Sesi Google telah kedaluwarsa. Silakan hubungkan ulang akun Anda.',
            { status: 401, isAuthError: true }
          )
        }
        throw new GoogleAuthError(`Gagal mengambil profil pengguna: ${response.statusText}`, {
          status: response.status,
          isAuthError: response.status === 403,
        })
      }

      const data = await response.json()
      return {
        id: data.id,
        email: data.email,
        name: data.name || data.email,
        picture: data.picture,
      }
    } catch (err: any) {
      if (err instanceof GoogleAuthError) {
        throw err
      }
      if (
        (typeof navigator !== 'undefined' && !navigator.onLine) ||
        err?.name === 'TypeError' ||
        err?.message?.includes('Failed to fetch') ||
        err?.message?.includes('NetworkError')
      ) {
        throw new GoogleAuthError(
          'Koneksi internet terputus (offline). Gagal menghubungkan profil Google.',
          { isOfflineError: true }
        )
      }
      throw err
    }
  }

  /**
   * Get the exact extension redirect URI for Google Cloud Console configuration
   */
  static getRedirectUrl(): string {
    if (typeof chrome !== 'undefined' && chrome.identity?.getRedirectURL) {
      return chrome.identity.getRedirectURL()
    }
    return 'https://<extension-id>.chromiumapp.org/'
  }

  /**
   * Check if a default Google Client ID is configured via .env or manifest
   */
  static getDefaultClientId(): string | null {
    if (typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_GOOGLE_CLIENT_ID) {
      const envId = ((import.meta as any).env.VITE_GOOGLE_CLIENT_ID || '').trim()
      if (envId) return envId
    }
    if (typeof chrome !== 'undefined' && chrome.runtime?.getManifest) {
      const manifestClientId = chrome.runtime.getManifest()?.oauth2?.client_id
      if (manifestClientId && !manifestClientId.includes('pjobseekassistantclient')) {
        return manifestClientId.trim()
      }
    }
    return null
  }

  /**
   * Check whether the user configured a custom OAuth Client ID that differs from the app's official default Client ID.
   */
  static isUsingCustomClientId(settings?: Partial<AppSettings> | null): boolean {
    const customId = settings?.googleClientId?.trim()
    if (!customId) return false
    const defaultId = this.getDefaultClientId()
    if (!defaultId) return true
    return customId !== defaultId
  }

  /**
   * Interactive Login Flow
   */
  static async login(customClientId?: string): Promise<AuthResult> {
    const settings = await storageService.get<AppSettings>(
      STORAGE_KEYS.SETTINGS,
      {} as AppSettings
    )

    // If demo mode is explicitly active, return demo auth result
    if (settings.useDemoDriveMode) {
      const demoProfile: GoogleUserProfile = {
        id: 'demo_user_001',
        email: 'test.user@example.com',
        name: 'Test User (Demo)',
        picture: 'https://lh3.googleusercontent.com/a/default-user=s96-c',
      }

      await this.saveAuthSuccess('demo_mock_token_12345', demoProfile)
      return { token: 'demo_mock_token_12345', profile: demoProfile }
    }

    // 1. Check if custom client ID is provided or stored
    let clientId = customClientId?.trim() || settings.googleClientId?.trim()

    // 2. Check if configured in build-time .env
    if (!clientId) {
      const defaultId = this.getDefaultClientId()
      if (defaultId) {
        clientId = defaultId
      }
    }

    // If client ID is available, use launchWebAuthFlow (standard across all browsers and unpacked extensions)
    if (
      clientId &&
      clientId.length > 0 &&
      typeof chrome !== 'undefined' &&
      typeof chrome.identity?.launchWebAuthFlow === 'function'
    ) {
      return await this.loginWithCustomClientId(clientId)
    }

    // Try Chrome Extension getAuthToken if in a signed-in Chrome profile
    try {
      const token = await this.getValidToken(true)
      if (token) {
        const profile = await this.fetchUserProfile(token)
        await this.saveAuthSuccess(
          token,
          profile,
          undefined,
          Date.now() + DEFAULT_TOKEN_TTL_MS,
          'get_auth_token'
        )
        return { token, profile }
      }
    } catch (err: any) {
      console.warn('[GoogleAuthService] getAuthToken failed:', err)
      if (!clientId) {
        throw new Error(
          'OAuth Client ID belum dikonfigurasi. Masukkan Google Client ID Anda pada kolom di bawah atau centang Mode Simulasi (Demo).'
        )
      }
      throw err
    }

    throw new Error(
      'OAuth Client ID belum dikonfigurasi. Masukkan Google Client ID Anda pada kolom di bawah atau centang Mode Simulasi (Demo).'
    )
  }

  /**
   * Validate Google OAuth Client ID format before launching authentication window
   */
  static validateClientId(clientId?: string): { valid: boolean; error?: string } {
    if (!clientId || !clientId.trim()) {
      return {
        valid: false,
        error: 'OAuth Client ID belum diisi. Masukkan Google Client ID Anda atau jalankan Mode Simulasi (Demo).',
      }
    }

    const trimmed = clientId.trim()

    // Common mistake: user enters Gemini/Google API Key (AIzaSy...) instead of OAuth Client ID
    if (trimmed.startsWith('AIza')) {
      return {
        valid: false,
        error: 'Kunci yang dimasukkan adalah API Key (berawalan "AIza"), bukan Google OAuth Client ID. OAuth Client ID berakhiran ".apps.googleusercontent.com".',
      }
    }

    // Must end with .apps.googleusercontent.com or contain .googleusercontent.com
    if (!trimmed.endsWith('.apps.googleusercontent.com') && !trimmed.includes('.googleusercontent.com')) {
      return {
        valid: false,
        error: 'Format Client ID tidak valid. Google OAuth Client ID harus berakhiran ".apps.googleusercontent.com". Periksa kembali OAuth 2.0 Client ID Anda di Google Cloud Console.',
      }
    }

    // Check for illegal characters (spaces, line breaks, quotes)
    if (/[\s\r\n"']/.test(trimmed)) {
      return {
        valid: false,
        error: 'Client ID memuat karakter spasi atau tanda kutip yang tidak diperbolehkan.',
      }
    }

    return { valid: true }
  }

  /**
   * Login using launchWebAuthFlow for custom GCP Client IDs
   */
  private static async loginWithCustomClientId(clientId: string): Promise<AuthResult> {
    const formatCheck = this.validateClientId(clientId)
    if (!formatCheck.valid) {
      throw new Error(formatCheck.error)
    }

    const redirectUrl = this.getRedirectUrl()
    const scopes = encodeURIComponent(GOOGLE_OAUTH_SCOPES)
    const stateToken = generateCsprngStateToken()
    // Note: Google Web Application OAuth clients require a client_secret for Authorization Code
    // exchange, which cannot be safely embedded in a client-side browser extension.
    // Using launchWebAuthFlow with strict CSPRNG state verification and ephemeral chrome.storage.session
    // token storage provides cross-browser (Chrome & Edge) support without a backend server.
    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(
      clientId
    )}&response_type=token&redirect_uri=${encodeURIComponent(
      redirectUrl
    )}&scope=${scopes}&state=${encodeURIComponent(stateToken)}&prompt=consent`

    return new Promise((resolve, reject) => {
      let settled = false

      // Safety timeout: 45 seconds to prevent indefinite pending state
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          reject(
            new Error(
              'Batas waktu otentikasi Google berakhir (timeout 45 detik). Jika jendela Google menampilkan error "invalid_client", periksa kembali OAuth Client ID dan Authorized redirect URIs di Google Cloud Console.'
            )
          )
        }
      }, 45000)

      chrome.identity.launchWebAuthFlow(
        { url: authUrl, interactive: true },
        async (responseUrl) => {
          if (settled) return
          settled = true
          clearTimeout(timer)

          if (chrome.runtime.lastError || !responseUrl) {
            const rawMsg = chrome.runtime.lastError?.message || 'Login Google dibatalkan.'
            if (rawMsg.includes('canceled') || rawMsg.includes('user cancelled')) {
              return reject(new Error('Login dibatalkan oleh pengguna.'))
            }
            if (rawMsg.includes('bad_client_id') || rawMsg.includes('invalid_client')) {
              return reject(new Error('Client ID tidak valid atau tidak terdaftar di Google Cloud Console.'))
            }
            if (rawMsg.includes('Authorization page could not be loaded')) {
              return reject(new Error('Halaman Google OAuth tidak dapat dimuat. Periksa koneksi internet Anda atau keabsahan Client ID.'))
            }
            return reject(new Error(`Login Google gagal: ${rawMsg}`))
          }

          try {
            const url = new URL(responseUrl)
            const hashParams = new URLSearchParams(url.hash ? url.hash.substring(1) : '')
            const searchParams = url.searchParams

            const errorDesc =
              hashParams.get('error_description') ||
              hashParams.get('error') ||
              searchParams.get('error_description') ||
              searchParams.get('error')

            if (errorDesc) {
              return reject(new Error(`Google OAuth error: ${decodeURIComponent(errorDesc)}`))
            }

            const accessToken = hashParams.get('access_token') || searchParams.get('access_token')
            const expiresIn = hashParams.get('expires_in') || searchParams.get('expires_in')
            const returnedState = hashParams.get('state') || searchParams.get('state')

            if (!returnedState || returnedState !== stateToken) {
              return reject(new Error('Validasi OAuth gagal (state parameter hilang atau tidak cocok).'))
            }

            if (!accessToken) {
              return reject(new Error('Format respons Google OAuth tidak memuat token akses.'))
            }

            const expiresInSec = expiresIn ? Number(expiresIn) : 0
            const expiresAt =
              expiresInSec > 0
                ? Date.now() + Math.max(expiresInSec * 1000 - TOKEN_EXPIRY_BUFFER_MS, 60_000)
                : Date.now() + DEFAULT_TOKEN_TTL_MS
            const profile = await this.fetchUserProfile(accessToken)

            await this.saveAuthSuccess(accessToken, profile, clientId, expiresAt, 'web_auth_flow')
            resolve({ token: accessToken, profile })
          } catch (err) {
            reject(err)
          }
        }
      )
    })
  }

  /**
   * Invalidate/remove cached token locally, in storage, and remotely
   */
  static async invalidateToken(token: string): Promise<void> {
    if (this.isIdentityAvailable() && token && token !== 'demo_mock_token_12345') {
      try {
        await new Promise<void>((resolve) => {
          chrome.identity.removeCachedAuthToken({ token }, () => resolve())
        })
      } catch (err) {
        console.warn('[GoogleAuthService] Failed to remove cached auth token:', err)
      }
    }
    this.cachedToken = null

    // Clear ephemeral session token
    try {
      const session = await storageService.getSession<StoredGoogleAuthSession | null>(
        SESSION_STORAGE_KEYS.GOOGLE_AUTH_SESSION,
        null
      )
      if (!token || !session || session.token === token) {
        await storageService.removeSession(SESSION_STORAGE_KEYS.GOOGLE_AUTH_SESSION)
      }
    } catch (err) {
      console.warn('[GoogleAuthService] Failed to clear session token:', err)
    }

    // Clear auth status and any legacy local token to prevent 401 loop
    try {
      const settings = await storageService.get<AppSettings>(
        STORAGE_KEYS.SETTINGS,
        { ...DEFAULT_SETTINGS }
      )
      await storageService.set(STORAGE_KEYS.SETTINGS, {
        ...DEFAULT_SETTINGS,
        ...settings,
        googleAuthStatus: 'disconnected',
        googleAccessToken: '',
        googleTokenExpiresAt: 0,
      })
    } catch (err) {
      console.warn('[GoogleAuthService] Failed to clear token from storage:', err)
    }
  }

  /**
   * Logout flow: revoke token and clean storage state
   */
  static async logout(): Promise<void> {
    const settings = await storageService.get<AppSettings>(
      STORAGE_KEYS.SETTINGS,
      {} as AppSettings
    )
    const session = await storageService.getSession<StoredGoogleAuthSession | null>(
      SESSION_STORAGE_KEYS.GOOGLE_AUTH_SESSION,
      null
    )

    const token = this.cachedToken || session?.token || settings.googleAccessToken

    if (token && token !== 'demo_mock_token_12345') {
      try {
        // Revoke token remotely via POST body (never expose token in URL query string)
        await fetch('https://oauth2.googleapis.com/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token }).toString(),
        }).catch(() => {})
      } catch {
        // Non-fatal if offline
      }
      await this.invalidateToken(token)
    } else {
      await storageService.removeSession(SESSION_STORAGE_KEYS.GOOGLE_AUTH_SESSION)
      this.cachedToken = null
    }

    // Reset settings state
    await storageService.set(STORAGE_KEYS.SETTINGS, {
      ...settings,
      googleAuthStatus: 'disconnected' as GoogleAuthStatus,
      googleUserEmail: '',
      googleUserName: '',
      googleUserAvatar: '',
      googleAccessToken: '',
      googleTokenExpiresAt: 0,
    })
  }

  /**
   * Verify current connection status and refresh user state if connected.
   * Preserves local session when offline or experiencing transient network errors (BUG-01).
   */
  static async checkAuthStatus(): Promise<{
    status: GoogleAuthStatus
    profile?: GoogleUserProfile
    offline?: boolean
  }> {
    const settings = await storageService.get<AppSettings>(
      STORAGE_KEYS.SETTINGS,
      {} as AppSettings
    )

    if (settings.useDemoDriveMode) {
      return {
        status: 'connected',
        profile: {
          id: 'demo_user_001',
          email: 'test.user@example.com',
          name: 'Test User (Demo)',
          picture: 'https://lh3.googleusercontent.com/a/default-user=s96-c',
        },
      }
    }

    // Offline guard: do NOT clear token or force logout while offline
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (settings.googleAuthStatus === 'connected') {
        return {
          status: 'connected',
          offline: true,
          profile: {
            id: 'offline_cached_user',
            email: settings.googleUserEmail || '',
            name: settings.googleUserName || settings.googleUserEmail || 'Akun Google',
            picture: settings.googleUserAvatar,
          },
        }
      }
      return { status: 'disconnected', offline: true }
    }

    try {
      const token = await this.getValidToken(false)
      if (!token) {
        if (settings.googleAuthStatus === 'connected') {
          await storageService.set(STORAGE_KEYS.SETTINGS, {
            ...settings,
            googleAuthStatus: 'disconnected',
            googleAccessToken: '',
            googleTokenExpiresAt: 0,
          })
        }
        return { status: 'disconnected' }
      }

      const profile = await this.fetchUserProfile(token)
      const session = await storageService.getSession<StoredGoogleAuthSession | null>(
        SESSION_STORAGE_KEYS.GOOGLE_AUTH_SESSION,
        null
      )
      await this.saveAuthSuccess(
        token,
        profile,
        undefined,
        session?.expiresAt || settings.googleTokenExpiresAt || Date.now() + DEFAULT_TOKEN_TTL_MS,
        session?.source || 'get_auth_token'
      )
      return { status: 'connected', profile }
    } catch (err: any) {
      const isOfflineOrTransient =
        (err instanceof GoogleAuthError && (err.isOfflineError || (!err.isAuthError && (err.status || 0) >= 500))) ||
        (typeof navigator !== 'undefined' && navigator.onLine === false) ||
        err?.name === 'TypeError' ||
        err?.message?.includes('Failed to fetch') ||
        err?.message?.includes('NetworkError') ||
        err?.message?.includes('offline')

      if (isOfflineOrTransient && settings.googleAuthStatus === 'connected') {
        return {
          status: 'connected',
          offline: true,
          profile: {
            id: 'offline_cached_user',
            email: settings.googleUserEmail || '',
            name: settings.googleUserName || settings.googleUserEmail || 'Akun Google',
            picture: settings.googleUserAvatar,
          },
        }
      }

      if (settings.googleAuthStatus === 'connected') {
        await storageService.set(STORAGE_KEYS.SETTINGS, {
          ...settings,
          googleAuthStatus: 'disconnected',
          googleAccessToken: '',
          googleTokenExpiresAt: 0,
        })
      }
      return { status: 'disconnected' }
    }
  }

  /**
   * Persist successful authentication state: profile & expiry metadata in local settings,
   * sensitive OAuth access token strictly in ephemeral chrome.storage.session.
   */
  private static async saveAuthSuccess(
    token: string,
    profile: GoogleUserProfile,
    clientId?: string,
    expiresAt?: number,
    source: 'web_auth_flow' | 'get_auth_token' = 'web_auth_flow'
  ): Promise<void> {
    const current = await storageService.get<AppSettings>(
      STORAGE_KEYS.SETTINGS,
      { ...DEFAULT_SETTINGS }
    )

    const effectiveExpiresAt =
      token === 'demo_mock_token_12345'
        ? 0
        : expiresAt || current.googleTokenExpiresAt || Date.now() + DEFAULT_TOKEN_TTL_MS

    if (token && token !== 'demo_mock_token_12345') {
      await storageService.setSession<StoredGoogleAuthSession>(
        SESSION_STORAGE_KEYS.GOOGLE_AUTH_SESSION,
        {
          token,
          expiresAt: effectiveExpiresAt,
          source,
        }
      )
    }

    const updated: AppSettings = {
      ...DEFAULT_SETTINGS,
      ...current,
      googleAuthStatus: 'connected',
      googleUserEmail: profile.email,
      googleUserName: profile.name,
      googleUserAvatar: profile.picture,
      googleAccessToken: '', // Never persist real OAuth access token in chrome.storage.local
      googleTokenExpiresAt: effectiveExpiresAt,
    }

    if (clientId) {
      updated.googleClientId = clientId
    }

    await storageService.set(STORAGE_KEYS.SETTINGS, updated)
    this.cachedToken = token
  }
}
