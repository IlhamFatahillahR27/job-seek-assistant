/**
 * Job Application Tracking & Google Drive appDataFolder Sync Engine
 * Implements local-first persistence, dedupeKey normalization, optimistic Last-Write-Wins merge,
 * offline queue recovery, graceful v1.2.0->v1.3.0 re-consent detection, and isolated Demo Mode.
 */

import pkg from '../../package.json' with { type: 'json' }
import { storageService, STORAGE_KEYS } from './storage'
import { GoogleAuthService } from './googleAuth'
import { DriveAppDataService, DriveAppDataError } from './driveAppData'
import type { JobDetails } from '@/types/job'
import type { GroundedAnalysisResult } from '@/types/analysis'
import type { AppSettings } from '@/types/settings'
import {
  APPLICATION_STATUSES,
  type ApplicationMethod,
  type ApplicationStatus,
  type ApplicationEmailDispatchSnapshot,
  type ApplicationSummaryIndex,
  type ApplicationsYearFile,
  type ApplicationSyncQueueItem,
  type ApplicationSyncState,
  type DedupeIndexEntry,
  type JobApplicationRecord,
  type LocalDemoApplicationRecord,
} from '@/types/application'

export const SUMMARY_INDEX_FILENAME = 'jsa-summary-index.v1.json'
export const MAX_DESCRIPTION_SNIPPET_LENGTH = 1500

const PRESERVED_JOB_QUERY_PARAMS = new Set([
  'currentjobid',
  'jk',
  'vjk',
  'jobid',
  'job_id',
  'gh_jid',
  'ashby_jid',
  'id',
])

export interface BuildApplicationRecordInput {
  job: Pick<
    JobDetails,
    | 'id'
    | 'title'
    | 'company'
    | 'url'
    | 'platform'
    | 'location'
    | 'workplaceType'
    | 'recruiterEmail'
    | 'description'
  >
  method: ApplicationMethod
  analysis?: GroundedAnalysisResult | null
  cvFileName?: string
  emailDispatch?: ApplicationEmailDispatchSnapshot
  notes?: string
  isDemo?: boolean
  now?: Date
  timezone?: string
}

export interface MarkAsAppliedResult {
  record: JobApplicationRecord
  synced: boolean
  queued: boolean
  isDemo: boolean
  needsReconsent: boolean
  error?: string
}

export interface FlushQueueResult {
  syncedCount: number
  remainingCount: number
  status: ApplicationSyncState['status']
  needsReconsent: boolean
  error?: string
  summaryIndex?: ApplicationSummaryIndex
}

export function getYearFilename(year: number): string {
  return `jsa-applications-${year}.v1.json`
}

function generateUuidV4(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    const v = c === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

function normalizeTextSegment(value?: string): string {
  return (value || '').trim().toLowerCase().replace(/\s+/g, ' ')
}

function createZeroStatusCounts(): Record<ApplicationStatus, number> {
  const counts = {} as Record<ApplicationStatus, number>
  for (const status of APPLICATION_STATUSES) {
    counts[status] = 0
  }
  return counts
}

export class ApplicationSyncService {
  private static inFlightFlush: Promise<FlushQueueResult> | null = null

  /**
   * Create an empty v1 ApplicationSummaryIndex
   */
  static createEmptySummaryIndex(nowIso = new Date().toISOString()): ApplicationSummaryIndex {
    return {
      schemaVersion: 1,
      updatedAt: nowIso,
      years: [],
      totalApplications: 0,
      dailyCounts: {},
      statusCounts: createZeroStatusCounts(),
      dedupeMap: {},
    }
  }

  /**
   * Resolve user's local IANA timezone (e.g. "Asia/Jakarta")
   */
  static getLocalTimezone(): string {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    } catch {
      return 'UTC'
    }
  }

  /**
   * Format Date into "YYYY-MM-DD" in local (or specified) timezone using Intl.DateTimeFormat
   */
  static getLocalDateString(date = new Date(), timeZone?: string): string {
    try {
      const formatter = new Intl.DateTimeFormat('en-CA', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        ...(timeZone ? { timeZone } : {}),
      })
      const parts = formatter.formatToParts(date)
      const year = parts.find((p) => p.type === 'year')?.value
      const month = parts.find((p) => p.type === 'month')?.value
      const day = parts.find((p) => p.type === 'day')?.value
      if (year && month && day) {
        return `${year}-${month}-${day}`
      }
      const formatted = formatter.format(date)
      if (/^\d{4}-\d{2}-\d{2}$/.test(formatted)) {
        return formatted
      }
    } catch {
      // Fallback below
    }

    const y = date.getFullYear()
    const m = String(date.getMonth() + 1).padStart(2, '0')
    const d = String(date.getDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  }

  /**
   * Compute deterministic dedupeKey for duplicate application detection (FR-EXT-03)
   * 1. If valid HTTP/HTTPS URL: normalize host + pathname, drop tracking params & hash, keep core job ID params
   * 2. Otherwise: "lowercase(company)::lowercase(title)"
   */
  static normalizeDedupeKey(job: { url?: string; company?: string; title?: string }): string {
    const rawUrl = job.url?.trim()
    if (rawUrl) {
      try {
        const parsed = new URL(rawUrl)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          const host = parsed.hostname.toLowerCase()
          const pathname = parsed.pathname.toLowerCase().replace(/\/+$/, '') || '/'

          const preservedPairs: Array<[string, string]> = []
          parsed.searchParams.forEach((value, key) => {
            const lowerKey = key.toLowerCase()
            const trimmedVal = value.trim()
            if (PRESERVED_JOB_QUERY_PARAMS.has(lowerKey) && trimmedVal) {
              preservedPairs.push([lowerKey, trimmedVal])
            }
          })

          preservedPairs.sort((a, b) =>
            a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])
          )

          const querySuffix =
            preservedPairs.length > 0
              ? `?${preservedPairs
                  .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
                  .join('&')}`
              : ''

          return `url:${host}${pathname}${querySuffix}`
        }
      } catch {
        // Invalid URL -> fall back to company::title
      }
    }

    return `${normalizeTextSegment(job.company)}::${normalizeTextSegment(job.title)}`
  }

  /**
   * Build a schemaVersion: 1 JobApplicationRecord from current job, optional AI analysis, and optional email dispatch
   */
  static buildApplicationRecord(input: BuildApplicationRecordInput): JobApplicationRecord {
    const now = input.now || new Date()
    const nowIso = now.toISOString()
    const timezone = input.timezone || this.getLocalTimezone()
    const appliedDateLocal = this.getLocalDateString(now, timezone)

    const cleanDescription = input.job.description?.trim()
    const descriptionSnippet = cleanDescription
      ? cleanDescription.length > MAX_DESCRIPTION_SNIPPET_LENGTH
        ? `${cleanDescription.slice(0, MAX_DESCRIPTION_SNIPPET_LENGTH - 3).trimEnd()}...`
        : cleanDescription
      : undefined

    const record: JobApplicationRecord = {
      id: generateUuidV4(),
      schemaVersion: 1,
      appliedAt: nowIso,
      appliedDateLocal,
      timezone,
      status: 'applied',
      statusUpdatedAt: nowIso,
      method: input.method,
      source: 'extension',
      dedupeKey: this.normalizeDedupeKey(input.job),
      job: {
        title: input.job.title?.trim() || 'Posisi Pekerjaan',
        company: input.job.company?.trim() || 'Perusahaan',
        ...(input.job.url?.trim() ? { url: input.job.url.trim() } : {}),
        platform: input.job.platform || 'other',
        ...(input.job.location?.trim() ? { location: input.job.location.trim() } : {}),
        ...(input.job.workplaceType ? { workplaceType: input.job.workplaceType } : {}),
        ...(input.job.recruiterEmail?.trim()
          ? { recruiterEmail: input.job.recruiterEmail.trim() }
          : {}),
        ...(descriptionSnippet ? { descriptionSnippet } : {}),
      },
      extensionVersion: pkg.version,
      ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
      deletedAt: null,
    }

    // Attach AI analysis ONLY if it belongs to this exact job and respects live/demo boundary
    const analysis = input.analysis
    if (
      analysis &&
      analysis.jobId === input.job.id &&
      (Boolean(input.isDemo) || !analysis.isDemo)
    ) {
      record.analysis = {
        score: analysis.score,
        matchLevel: analysis.matchLevel,
        summary: analysis.summary,
        matchedSkills: (analysis.matchedSkills || []).map((m) => ({
          skill: m.skill,
          cvEvidenceSnippet: m.cvEvidenceSnippet,
        })),
        missingSkills: (analysis.missingSkills || []).map((g) => ({
          missingRequirement: g.missingRequirement,
          importance: g.importance,
          mitigationAdvice: g.mitigationAdvice,
        })),
        interviewTips: [...(analysis.interviewTips || [])],
        analyzedAt: analysis.analyzedAt,
        ...(input.cvFileName ? { cvFileName: input.cvFileName } : {}),
      }
    }

    if (input.emailDispatch) {
      record.emailDispatch = { ...input.emailDispatch }
    }

    return record
  }

  /**
   * Merge local and remote records using Last-Write-Wins per record ID (based on updatedAt)
   */
  static mergeRecords(
    localRecords: JobApplicationRecord[],
    remoteRecords: JobApplicationRecord[]
  ): JobApplicationRecord[] {
    const byId = new Map<string, JobApplicationRecord>()

    for (const remote of remoteRecords) {
      if (remote?.id) {
        byId.set(remote.id, remote)
      }
    }

    for (const local of localRecords) {
      if (!local?.id) continue
      const existing = byId.get(local.id)
      if (!existing) {
        byId.set(local.id, local)
        continue
      }

      const localTs = Date.parse(local.updatedAt || local.createdAt || '') || 0
      const remoteTs = Date.parse(existing.updatedAt || existing.createdAt || '') || 0

      if (localTs >= remoteTs) {
        byId.set(local.id, local)
      }
    }

    return Array.from(byId.values()).sort((a, b) => {
      const aTs = Date.parse(a.appliedAt || a.createdAt || '') || 0
      const bTs = Date.parse(b.appliedAt || b.createdAt || '') || 0
      return bTs - aTs
    })
  }

  /**
   * Rebuild ApplicationSummaryIndex deterministically from all known records across years
   */
  static rebuildSummaryIndex(
    records: JobApplicationRecord[],
    nowIso = new Date().toISOString()
  ): ApplicationSummaryIndex {
    const activeRecords = records.filter((r) => !r.deletedAt)
    const yearsSet = new Set<number>()
    const dailyCounts: Record<string, number> = {}
    const statusCounts = createZeroStatusCounts()
    const dedupeWithAppliedAt = new Map<string, { entry: DedupeIndexEntry; appliedTs: number }>()

    for (const record of activeRecords) {
      const year = Number(record.appliedDateLocal?.slice(0, 4)) || new Date(record.appliedAt).getUTCFullYear()
      if (!Number.isNaN(year)) {
        yearsSet.add(year)
      }

      if (record.appliedDateLocal) {
        dailyCounts[record.appliedDateLocal] = (dailyCounts[record.appliedDateLocal] || 0) + 1
      }

      if (record.status in statusCounts) {
        statusCounts[record.status] += 1
      } else {
        statusCounts.applied += 1
      }

      if (record.dedupeKey) {
        const appliedTs = Date.parse(record.appliedAt || record.createdAt || '') || 0
        const existing = dedupeWithAppliedAt.get(record.dedupeKey)
        if (!existing || appliedTs >= existing.appliedTs) {
          dedupeWithAppliedAt.set(record.dedupeKey, {
            appliedTs,
            entry: {
              applicationId: record.id,
              appliedDateLocal: record.appliedDateLocal,
              status: record.status,
              year,
            },
          })
        }
      }
    }

    const dedupeMap: Record<string, DedupeIndexEntry> = {}
    dedupeWithAppliedAt.forEach((val, key) => {
      dedupeMap[key] = val.entry
    })

    return {
      schemaVersion: 1,
      updatedAt: nowIso,
      years: Array.from(yearsSet).sort((a, b) => b - a),
      totalApplications: activeRecords.length,
      dailyCounts,
      statusCounts,
      dedupeMap,
    }
  }

  /**
   * Optimistically overlay a list of local records onto an existing summary index for instant UI response
   */
  static overlayRecordsOntoIndex(
    baseIndex: ApplicationSummaryIndex | null | undefined,
    recordsToOverlay: JobApplicationRecord[]
  ): ApplicationSummaryIndex {
    const base = baseIndex
      ? {
          ...baseIndex,
          years: [...(baseIndex.years || [])],
          dailyCounts: { ...(baseIndex.dailyCounts || {}) },
          statusCounts: { ...createZeroStatusCounts(), ...(baseIndex.statusCounts || {}) },
          dedupeMap: { ...(baseIndex.dedupeMap || {}) },
        }
      : this.createEmptySummaryIndex()

    const existingIds = new Set<string>(
      Object.values(base.dedupeMap).map((entry) => entry.applicationId)
    )

    for (const record of recordsToOverlay) {
      if (record.deletedAt) continue
      const year =
        Number(record.appliedDateLocal?.slice(0, 4)) || new Date(record.appliedAt).getUTCFullYear()

      if (!base.years.includes(year)) {
        base.years.push(year)
        base.years.sort((a, b) => b - a)
      }

      if (!existingIds.has(record.id)) {
        base.totalApplications += 1
        if (record.appliedDateLocal) {
          base.dailyCounts[record.appliedDateLocal] =
            (base.dailyCounts[record.appliedDateLocal] || 0) + 1
        }
        if (record.status in base.statusCounts) {
          base.statusCounts[record.status] += 1
        }
        existingIds.add(record.id)
      }

      if (record.dedupeKey) {
        base.dedupeMap[record.dedupeKey] = {
          applicationId: record.id,
          appliedDateLocal: record.appliedDateLocal,
          status: record.status,
          year,
        }
      }
    }

    base.updatedAt = new Date().toISOString()
    return base
  }

  /**
   * Read local cached summary index (Demo or Live)
   */
  static async getCachedSummaryIndex(isDemo = false): Promise<ApplicationSummaryIndex> {
    const key = isDemo ? STORAGE_KEYS.DEMO_APPLIED_INDEX_CACHE : STORAGE_KEYS.APPLIED_INDEX_CACHE
    const cached = await storageService.get<ApplicationSummaryIndex | null>(key, null)
    return cached || this.createEmptySummaryIndex()
  }

  /**
   * Read current offline sync queue
   */
  static async getSyncQueue(): Promise<ApplicationSyncQueueItem[]> {
    return storageService.get<ApplicationSyncQueueItem[]>(STORAGE_KEYS.APPLIED_SYNC_QUEUE, [])
  }

  /**
   * Read last sync status metadata
   */
  static async getLastSyncState(): Promise<ApplicationSyncState> {
    const [saved, queue] = await Promise.all([
      storageService.get<ApplicationSyncState | null>(STORAGE_KEYS.APPLIED_LAST_SYNC, null),
      this.getSyncQueue(),
    ])

    if (!saved) {
      return {
        status: queue.length > 0 ? 'offline' : 'idle',
        pendingCount: queue.length,
        needsReconsent: false,
      }
    }

    return {
      ...saved,
      pendingCount: queue.length,
    }
  }

  /**
   * Check whether a job has already been applied to based on the local index cache
   */
  static findDuplicateInIndex(
    index: ApplicationSummaryIndex | null | undefined,
    job: { url?: string; company?: string; title?: string } | null | undefined
  ): DedupeIndexEntry | null {
    if (!index || !job) return null
    if (!job.url?.trim() && !job.title?.trim() && !job.company?.trim()) return null

    const key = this.normalizeDedupeKey(job)
    return index.dedupeMap?.[key] || null
  }

  /**
   * Mark a job as Applied (Local-First).
   * - Demo mode: persists locally to isolated DEMO_APPLIED_* keys with isDemo: true.
   * - Live mode: immediately persists to queue & local index cache, then attempts Drive sync if online.
   */
  static async markAsApplied(input: BuildApplicationRecordInput): Promise<MarkAsAppliedResult> {
    const settings = await storageService.get<AppSettings>(STORAGE_KEYS.SETTINGS, {} as AppSettings)
    const isDemo =
      typeof input.isDemo === 'boolean'
        ? input.isDemo
        : Boolean(settings.isDemoActive || settings.useDemoDriveMode)

    const record = this.buildApplicationRecord({
      ...input,
      isDemo,
    })

    if (isDemo) {
      const demoRecord: LocalDemoApplicationRecord = {
        ...record,
        isDemo: true,
      }
      const existingDemoRecords = await storageService.get<LocalDemoApplicationRecord[]>(
        STORAGE_KEYS.DEMO_APPLIED_RECORDS,
        []
      )
      const mergedDemo = this.mergeRecords([demoRecord], existingDemoRecords) as LocalDemoApplicationRecord[]
      const demoIndex = this.rebuildSummaryIndex(mergedDemo)

      await Promise.all([
        storageService.set(STORAGE_KEYS.DEMO_APPLIED_RECORDS, mergedDemo),
        storageService.set(STORAGE_KEYS.DEMO_APPLIED_INDEX_CACHE, demoIndex),
      ])

      return {
        record: demoRecord,
        synced: false,
        queued: false,
        isDemo: true,
        needsReconsent: false,
      }
    }

    // Live Mode: Local-first write (<100ms)
    const [currentQueue, currentCache] = await Promise.all([
      this.getSyncQueue(),
      storageService.get<ApplicationSummaryIndex | null>(STORAGE_KEYS.APPLIED_INDEX_CACHE, null),
    ])

    const queueItem: ApplicationSyncQueueItem = {
      record,
      enqueuedAt: new Date().toISOString(),
      retryCount: 0,
    }
    const nextQueue = [...currentQueue, queueItem]
    const optimisticIndex = this.overlayRecordsOntoIndex(currentCache, [record])

    await Promise.all([
      storageService.set(STORAGE_KEYS.APPLIED_SYNC_QUEUE, nextQueue),
      storageService.set(STORAGE_KEYS.APPLIED_INDEX_CACHE, optimisticIndex),
    ])

    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false
    if (isOffline) {
      await storageService.set<ApplicationSyncState>(STORAGE_KEYS.APPLIED_LAST_SYNC, {
        status: 'offline',
        lastError: 'Tersimpan lokal (menunggu koneksi internet).',
        needsReconsent: false,
        pendingCount: nextQueue.length,
      })
      return {
        record,
        synced: false,
        queued: true,
        isDemo: false,
        needsReconsent: false,
      }
    }

    const flushRes = await this.flushQueue()
    return {
      record,
      synced: flushRes.status === 'synced' && flushRes.remainingCount === 0,
      queued: flushRes.remainingCount > 0,
      isDemo: false,
      needsReconsent: flushRes.needsReconsent,
      error: flushRes.error,
    }
  }

  /**
   * Flush all pending items in APPLIED_SYNC_QUEUE to Google Drive appDataFolder
   */
  static async flushQueue(): Promise<FlushQueueResult> {
    if (this.inFlightFlush) {
      return this.inFlightFlush
    }

    this.inFlightFlush = this.executeFlushQueue().finally(() => {
      this.inFlightFlush = null
    })

    return this.inFlightFlush
  }

  private static async executeFlushQueue(): Promise<FlushQueueResult> {
    const settings = await storageService.get<AppSettings>(STORAGE_KEYS.SETTINGS, {} as AppSettings)
    const queue = await this.getSyncQueue()

    if (settings.isDemoActive || settings.useDemoDriveMode) {
      return {
        syncedCount: 0,
        remainingCount: 0,
        status: 'idle',
        needsReconsent: false,
      }
    }

    if (queue.length === 0) {
      return {
        syncedCount: 0,
        remainingCount: 0,
        status: 'synced',
        needsReconsent: false,
      }
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      await storageService.set<ApplicationSyncState>(STORAGE_KEYS.APPLIED_LAST_SYNC, {
        status: 'offline',
        lastError: 'Koneksi internet terputus (offline).',
        needsReconsent: false,
        pendingCount: queue.length,
      })
      return {
        syncedCount: 0,
        remainingCount: queue.length,
        status: 'offline',
        needsReconsent: false,
      }
    }

    const token = await GoogleAuthService.getValidToken(false)
    if (!token || token === 'demo_mock_token_12345') {
      await storageService.set<ApplicationSyncState>(STORAGE_KEYS.APPLIED_LAST_SYNC, {
        status: 'needs_reauth',
        lastError: 'Sesi Google belum aktif. Hubungkan akun Google untuk menyinkronkan ke Dashboard.',
        needsReconsent: false,
        pendingCount: queue.length,
      })
      return {
        syncedCount: 0,
        remainingCount: queue.length,
        status: 'needs_reauth',
        needsReconsent: false,
      }
    }

    const prevSyncState = await storageService.get<ApplicationSyncState | null>(
      STORAGE_KEYS.APPLIED_LAST_SYNC,
      null
    )
    await storageService.set<ApplicationSyncState>(STORAGE_KEYS.APPLIED_LAST_SYNC, {
      ...prevSyncState,
      status: 'syncing',
      pendingCount: queue.length,
    })

    try {
      // Group queued records by year
      const recordsByYear = new Map<number, JobApplicationRecord[]>()
      for (const item of queue) {
        const year =
          Number(item.record.appliedDateLocal?.slice(0, 4)) ||
          new Date(item.record.appliedAt).getUTCFullYear()
        const bucket = recordsByYear.get(year) || []
        bucket.push(item.record)
        recordsByYear.set(year, bucket)
      }

      const mergedByYear = new Map<number, JobApplicationRecord[]>()
      const nowIso = new Date().toISOString()

      const rebuiltIndex = await GoogleAuthService.withTokenRefresh(async (activeToken) => {
        // Upsert each affected yearly file with Last-Write-Wins merge
        for (const [year, localYearRecords] of recordsByYear.entries()) {
          const fileName = getYearFilename(year)
          const existingFile = await DriveAppDataService.findFile(activeToken, fileName)

          if (existingFile) {
            const remoteYearFile = await DriveAppDataService.readJson<ApplicationsYearFile>(
              activeToken,
              existingFile.id
            )
            const merged = this.mergeRecords(localYearRecords, remoteYearFile?.records || [])
            const updatedFile: ApplicationsYearFile = {
              schemaVersion: 1,
              year,
              updatedAt: nowIso,
              records: merged,
            }
            await DriveAppDataService.updateJson(activeToken, existingFile.id, updatedFile)
            mergedByYear.set(year, merged)
          } else {
            const merged = this.mergeRecords(localYearRecords, [])
            const newFile: ApplicationsYearFile = {
              schemaVersion: 1,
              year,
              updatedAt: nowIso,
              records: merged,
            }
            await DriveAppDataService.createJson(activeToken, fileName, newFile)
            mergedByYear.set(year, merged)
          }
        }

        // Read existing summary index to discover any other untouched years so multi-year summary remains 100% accurate
        const summaryMeta = await DriveAppDataService.findFile(activeToken, SUMMARY_INDEX_FILENAME)
        let otherYears: number[] = []
        if (summaryMeta) {
          try {
            const remoteIndex = await DriveAppDataService.readJson<ApplicationSummaryIndex>(
              activeToken,
              summaryMeta.id
            )
            otherYears = (remoteIndex?.years || []).filter((y) => !mergedByYear.has(y))
          } catch {
            otherYears = []
          }
        }

        const allRecords: JobApplicationRecord[] = []
        mergedByYear.forEach((recs) => allRecords.push(...recs))

        for (const otherYear of otherYears) {
          try {
            const otherMeta = await DriveAppDataService.findFile(activeToken, getYearFilename(otherYear))
            if (otherMeta) {
              const otherFile = await DriveAppDataService.readJson<ApplicationsYearFile>(
                activeToken,
                otherMeta.id
              )
              if (Array.isArray(otherFile?.records)) {
                allRecords.push(...otherFile.records)
              }
            }
          } catch {
            // Non-fatal if an archival year file is missing
          }
        }

        const nextSummary = this.rebuildSummaryIndex(allRecords, nowIso)
        if (summaryMeta) {
          await DriveAppDataService.updateJson(activeToken, summaryMeta.id, nextSummary)
        } else {
          await DriveAppDataService.createJson(activeToken, SUMMARY_INDEX_FILENAME, nextSummary)
        }
        return nextSummary
      }, 'sinkronisasi antrean lamaran')

      // Remove synced records from latest queue (preserving any new items added during upload)
      const syncedIds = new Set(queue.map((item) => item.record.id))
      const latestQueue = await this.getSyncQueue()
      const remainingQueue = latestQueue.filter((item) => !syncedIds.has(item.record.id))

      const finalCachedIndex =
        remainingQueue.length > 0
          ? this.overlayRecordsOntoIndex(
              rebuiltIndex,
              remainingQueue.map((q) => q.record)
            )
          : rebuiltIndex

      await Promise.all([
        storageService.set(STORAGE_KEYS.APPLIED_SYNC_QUEUE, remainingQueue),
        storageService.set(STORAGE_KEYS.APPLIED_INDEX_CACHE, finalCachedIndex),
        storageService.set<ApplicationSyncState>(STORAGE_KEYS.APPLIED_LAST_SYNC, {
          status: 'synced',
          lastSyncedAt: nowIso,
          needsReconsent: false,
          pendingCount: remainingQueue.length,
        }),
      ])

      return {
        syncedCount: queue.length,
        remainingCount: remainingQueue.length,
        status: 'synced',
        needsReconsent: false,
        summaryIndex: finalCachedIndex,
      }
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : 'Gagal menyinkronkan ke Google Drive.'
      const isDriveErr = err instanceof DriveAppDataError
      // Re-read latest queue so items marked Applied while upload was in-flight are NEVER dropped (BUG-04)
      const latestQueue = await this.getSyncQueue()

      if (isDriveErr && err.isInsufficientPermissions) {
        await storageService.set<ApplicationSyncState>(STORAGE_KEYS.APPLIED_LAST_SYNC, {
          ...prevSyncState,
          status: 'needs_reauth',
          lastError: errorMsg,
          needsReconsent: true,
          pendingCount: latestQueue.length,
        })
        return {
          syncedCount: 0,
          remainingCount: latestQueue.length,
          status: 'needs_reauth',
          needsReconsent: true,
          error: errorMsg,
        }
      }

      if (isDriveErr && err.isAuthError) {
        await storageService.set<ApplicationSyncState>(STORAGE_KEYS.APPLIED_LAST_SYNC, {
          ...prevSyncState,
          status: 'needs_reauth',
          lastError: errorMsg,
          needsReconsent: false,
          pendingCount: latestQueue.length,
        })
        return {
          syncedCount: 0,
          remainingCount: latestQueue.length,
          status: 'needs_reauth',
          needsReconsent: false,
          error: errorMsg,
        }
      }

      if (isDriveErr && err.isOfflineError) {
        await storageService.set<ApplicationSyncState>(STORAGE_KEYS.APPLIED_LAST_SYNC, {
          ...prevSyncState,
          status: 'offline',
          lastError: errorMsg,
          needsReconsent: false,
          pendingCount: latestQueue.length,
        })
        return {
          syncedCount: 0,
          remainingCount: latestQueue.length,
          status: 'offline',
          needsReconsent: false,
          error: errorMsg,
        }
      }

      // Increment retry counter only on items that were part of the failed batch, preserving new mid-flight items
      const failedIds = new Set(queue.map((item) => item.record.id))
      const updatedQueue = latestQueue.map((item) =>
        failedIds.has(item.record.id)
          ? {
              ...item,
              retryCount: (item.retryCount || 0) + 1,
              lastError: errorMsg,
            }
          : item
      )
      await Promise.all([
        storageService.set(STORAGE_KEYS.APPLIED_SYNC_QUEUE, updatedQueue),
        storageService.set<ApplicationSyncState>(STORAGE_KEYS.APPLIED_LAST_SYNC, {
          ...prevSyncState,
          status: 'error',
          lastError: errorMsg,
          needsReconsent: false,
          pendingCount: updatedQueue.length,
        }),
      ])

      return {
        syncedCount: 0,
        remainingCount: updatedQueue.length,
        status: 'error',
        needsReconsent: false,
        error: errorMsg,
      }
    }
  }

  /**
   * Pull latest jsa-summary-index.v1.json from Drive appDataFolder so status updates
   * made in the Web Dashboard (e.g., Interview / Offer) reflect in Extension duplicate detection.
   */
  static async pullSummaryIndex(): Promise<{
    index: ApplicationSummaryIndex
    status: ApplicationSyncState['status']
    needsReconsent: boolean
    error?: string
  }> {
    const settings = await storageService.get<AppSettings>(STORAGE_KEYS.SETTINGS, {} as AppSettings)
    const isDemo = Boolean(settings.isDemoActive || settings.useDemoDriveMode)

    if (isDemo) {
      const demoIndex = await this.getCachedSummaryIndex(true)
      return { index: demoIndex, status: 'idle', needsReconsent: false }
    }

    const cached = await this.getCachedSummaryIndex(false)
    const queue = await this.getSyncQueue()

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { index: cached, status: 'offline', needsReconsent: false }
    }

    const token = await GoogleAuthService.getValidToken(false)
    if (!token || token === 'demo_mock_token_12345') {
      return { index: cached, status: 'idle', needsReconsent: false }
    }

    try {
      const nowIso = new Date().toISOString()
      const nextIndex = await GoogleAuthService.withTokenRefresh(async (activeToken) => {
        const summaryMeta = await DriveAppDataService.findFile(activeToken, SUMMARY_INDEX_FILENAME)

        if (summaryMeta) {
          const remoteIndex = await DriveAppDataService.readJson<ApplicationSummaryIndex>(
            activeToken,
            summaryMeta.id
          )
          return queue.length > 0
            ? this.overlayRecordsOntoIndex(
                remoteIndex,
                queue.map((q) => q.record)
              )
            : remoteIndex
        }
        return queue.length > 0
          ? this.overlayRecordsOntoIndex(
              this.createEmptySummaryIndex(nowIso),
              queue.map((q) => q.record)
            )
          : this.createEmptySummaryIndex(nowIso)
      }, 'menarik indeks lamaran')

      await Promise.all([
        storageService.set(STORAGE_KEYS.APPLIED_INDEX_CACHE, nextIndex),
        storageService.set<ApplicationSyncState>(STORAGE_KEYS.APPLIED_LAST_SYNC, {
          status: 'synced',
          lastSyncedAt: nowIso,
          needsReconsent: false,
          pendingCount: queue.length,
        }),
      ])

      return { index: nextIndex, status: 'synced', needsReconsent: false }
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : 'Gagal menarik indeks lamaran.'
      const isDriveErr = err instanceof DriveAppDataError

      if (isDriveErr && err.isInsufficientPermissions) {
        const prev = await storageService.get<ApplicationSyncState | null>(
          STORAGE_KEYS.APPLIED_LAST_SYNC,
          null
        )
        await storageService.set<ApplicationSyncState>(STORAGE_KEYS.APPLIED_LAST_SYNC, {
          ...prev,
          status: 'needs_reauth',
          lastError: errorMsg,
          needsReconsent: true,
          pendingCount: queue.length,
        })
        return {
          index: cached,
          status: 'needs_reauth',
          needsReconsent: true,
          error: errorMsg,
        }
      }

      return {
        index: cached,
        status: isDriveErr && err.isOfflineError ? 'offline' : 'error',
        needsReconsent: false,
        error: errorMsg,
      }
    }
  }
}
