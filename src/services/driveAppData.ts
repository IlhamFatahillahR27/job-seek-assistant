/**
 * Google Drive API v3 Client for Application Data Folder (spaces=appDataFolder)
 * Handles finding, reading, creating, and updating JSON files in the user's hidden appDataFolder
 * with truncated exponential backoff retry on 429/5xx and explicit 403 re-consent detection.
 */

export interface DriveAppDataFileMeta {
  id: string
  name: string
  modifiedTime?: string
  size?: string
}

export class DriveAppDataError extends Error {
  public status?: number
  public reason?: string
  public isAuthError: boolean
  public isInsufficientPermissions: boolean
  public isRateLimitOrServer: boolean
  public isOfflineError: boolean

  constructor(
    message: string,
    options: {
      status?: number
      reason?: string
      isOffline?: boolean
      isInsufficientPermissions?: boolean
    } = {}
  ) {
    super(message)
    this.name = 'DriveAppDataError'
    this.status = options.status
    this.reason = options.reason
    this.isOfflineError = Boolean(options.isOffline)
    this.isAuthError = options.status === 401

    const reasonLower = (options.reason || '').toLowerCase()
    const isRateLimitReason =
      reasonLower.includes('ratelimit') ||
      reasonLower.includes('quota') ||
      reasonLower.includes('backenderror')

    this.isRateLimitOrServer =
      options.status === 429 ||
      (typeof options.status === 'number' && options.status >= 500 && options.status < 600) ||
      (options.status === 403 && isRateLimitReason)

    this.isInsufficientPermissions =
      typeof options.isInsufficientPermissions === 'boolean'
        ? options.isInsufficientPermissions
        : options.status === 403 && !isRateLimitReason
  }
}

const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files'
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files'

export class DriveAppDataService {
  /**
   * Base delay for exponential backoff (ms). Configurable for fast unit tests.
   */
  static retryBaseDelayMs = 400

  private static checkOffline(): void {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new DriveAppDataError(
        'Koneksi internet terputus (offline). Data disimpan di antrean lokal untuk disinkronkan otomatis.',
        { isOffline: true }
      )
    }
  }

  private static wrapFetchError(err: unknown, actionDesc: string): never {
    if (err instanceof DriveAppDataError) {
      throw err
    }

    const e = err as { name?: string; message?: string } | null
    const isOffline =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      e?.name === 'TypeError' ||
      Boolean(e?.message?.includes('Failed to fetch')) ||
      Boolean(e?.message?.includes('NetworkError'))

    if (isOffline) {
      throw new DriveAppDataError(
        'Koneksi internet terputus (offline). Data disimpan di antrean lokal.',
        { isOffline: true }
      )
    }

    throw new DriveAppDataError(
      e?.message || `Gagal melakukan ${actionDesc} pada Google Drive appDataFolder.`
    )
  }

  private static async parseAndThrowResponseError(
    response: Response,
    actionDesc: string
  ): Promise<never> {
    const status = response.status
    let detail = response.statusText || 'Unknown Error'
    let reason = ''

    try {
      const errJson = await response.json()
      if (errJson?.error?.message) {
        detail = errJson.error.message
      }
      const firstError = errJson?.error?.errors?.[0]
      if (firstError?.reason) {
        reason = firstError.reason
      } else if (errJson?.error?.status) {
        reason = errJson.error.status
      }
    } catch {
      // Response body may not be JSON
    }

    if (status === 401) {
      throw new DriveAppDataError(
        'Sesi Google telah kedaluwarsa. Silakan hubungkan ulang akun Google Anda.',
        { status: 401, reason }
      )
    }

    if (status === 403) {
      const combined = `${reason} ${detail}`.toLowerCase()
      const isRateLimit =
        combined.includes('ratelimit') ||
        combined.includes('userratelimitexceeded') ||
        combined.includes('quota')

      if (isRateLimit) {
        throw new DriveAppDataError(`Batas kuota Google Drive tercapai (${detail}).`, {
          status: 403,
          reason: reason || 'rateLimitExceeded',
          isInsufficientPermissions: false,
        })
      }

      throw new DriveAppDataError(
        'Izin sinkronisasi Dashboard (drive.appdata) diperlukan. Silakan hubungkan ulang akun Google Anda.',
        {
          status: 403,
          reason: reason || 'insufficientPermissions',
          isInsufficientPermissions: true,
        }
      )
    }

    if (status === 429 || status >= 500) {
      throw new DriveAppDataError(`Server Google Drive sedang sibuk (${status}): ${detail}`, {
        status,
        reason,
      })
    }

    throw new DriveAppDataError(`Gagal ${actionDesc} (${status}): ${detail}`, {
      status,
      reason,
    })
  }

  /**
   * Execute an async operation with truncated exponential backoff + jitter on 429/5xx errors
   */
  static async withRetry<T>(operation: () => Promise<T>, maxAttempts = 3): Promise<T> {
    let lastError: unknown

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await operation()
      } catch (err) {
        lastError = err
        const isRetryable = err instanceof DriveAppDataError && err.isRateLimitOrServer
        if (!isRetryable || attempt >= maxAttempts) {
          throw err
        }

        const expDelay = this.retryBaseDelayMs * Math.pow(2, attempt - 1)
        const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(this.retryBaseDelayMs * 0.5)))
        const waitMs = Math.min(expDelay + jitter, 8000)
        await new Promise((resolve) => setTimeout(resolve, waitMs))
      }
    }

    throw lastError
  }

  /**
   * Find a JSON file by exact name inside spaces=appDataFolder
   */
  static async findFile(token: string, fileName: string): Promise<DriveAppDataFileMeta | null> {
    this.checkOffline()

    const escapedName = fileName.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
    const q = `name = '${escapedName}' and trashed = false`
    const fields = 'files(id, name, modifiedTime, size)'
    const url = `${DRIVE_FILES_API}?spaces=appDataFolder&q=${encodeURIComponent(
      q
    )}&orderBy=modifiedTime%20desc&pageSize=5&fields=${encodeURIComponent(fields)}`

    return this.withRetry(async () => {
      try {
        const response = await fetch(url, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
          },
        })

        if (!response.ok) {
          await this.parseAndThrowResponseError(response, `mencari file "${fileName}"`)
        }

        const data = await response.json()
        const files: DriveAppDataFileMeta[] = data?.files || []
        return files.length > 0 ? files[0] : null
      } catch (err) {
        this.wrapFetchError(err, `mencari file "${fileName}"`)
      }
    })
  }

  /**
   * Read and parse JSON content from a file in appDataFolder
   */
  static async readJson<T>(token: string, fileId: string): Promise<T> {
    this.checkOffline()

    const url = `${DRIVE_FILES_API}/${encodeURIComponent(fileId)}?alt=media`

    return this.withRetry(async () => {
      try {
        const response = await fetch(url, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
          },
        })

        if (!response.ok) {
          await this.parseAndThrowResponseError(response, `membaca file "${fileId}"`)
        }

        return (await response.json()) as T
      } catch (err) {
        this.wrapFetchError(err, `membaca file "${fileId}"`)
      }
    })
  }

  /**
   * Create a new JSON file inside appDataFolder using multipart upload
   */
  static async createJson<T>(
    token: string,
    fileName: string,
    data: T
  ): Promise<DriveAppDataFileMeta> {
    this.checkOffline()

    const boundary = `jsa_boundary_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
    const metadata = {
      name: fileName,
      parents: ['appDataFolder'],
      mimeType: 'application/json',
    }

    const body =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(data)}\r\n` +
      `--${boundary}--`

    const fields = 'id, name, modifiedTime, size'
    const url = `${DRIVE_UPLOAD_API}?uploadType=multipart&fields=${encodeURIComponent(fields)}`

    return this.withRetry(async () => {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': `multipart/related; boundary=${boundary}`,
          },
          body,
        })

        if (!response.ok) {
          await this.parseAndThrowResponseError(response, `membuat file "${fileName}"`)
        }

        return (await response.json()) as DriveAppDataFileMeta
      } catch (err) {
        this.wrapFetchError(err, `membuat file "${fileName}"`)
      }
    })
  }

  /**
   * Update an existing JSON file in appDataFolder via media upload
   */
  static async updateJson<T>(
    token: string,
    fileId: string,
    data: T
  ): Promise<DriveAppDataFileMeta> {
    this.checkOffline()

    const fields = 'id, name, modifiedTime, size'
    const url = `${DRIVE_UPLOAD_API}/${encodeURIComponent(
      fileId
    )}?uploadType=media&fields=${encodeURIComponent(fields)}`

    return this.withRetry(async () => {
      try {
        const response = await fetch(url, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json; charset=UTF-8',
          },
          body: JSON.stringify(data),
        })

        if (!response.ok) {
          await this.parseAndThrowResponseError(response, `memperbarui file "${fileId}"`)
        }

        return (await response.json()) as DriveAppDataFileMeta
      } catch (err) {
        this.wrapFetchError(err, `memperbarui file "${fileId}"`)
      }
    })
  }
}
