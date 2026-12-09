import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import pkg from '../../package.json' with { type: 'json' }
import { setupChromeMock } from '../mocks/chrome'
import { storageService, STORAGE_KEYS } from '@/services/storage'
import { DriveAppDataService } from '@/services/driveAppData'
import {
  ApplicationSyncService,
  SUMMARY_INDEX_FILENAME,
  getYearFilename,
} from '@/services/applicationSync'
import { DEFAULT_SETTINGS } from '@/types/settings'
import type { JobDetails } from '@/types/job'
import type { GroundedAnalysisResult } from '@/types/analysis'
import type {
  ApplicationsYearFile,
  ApplicationSummaryIndex,
  ApplicationSyncQueueItem,
  ApplicationSyncState,
  JobApplicationRecord,
  LocalDemoApplicationRecord,
} from '@/types/application'

function createSampleJob(overrides: Partial<JobDetails> = {}): JobDetails {
  return {
    id: 'job_test_001',
    url: 'https://www.linkedin.com/jobs/collections/recommended/?currentJobId=4012345678&utm_source=share&trk=public_jobs',
    title: 'Senior Frontend Engineer',
    company: 'PT Teknologi Nusantara',
    location: 'Jakarta Selatan',
    workplaceType: 'Hybrid',
    description: 'Membangun aplikasi Vue 3 & TypeScript skala besar.',
    recruiterEmail: 'hr@teknologinusantara.id',
    platform: 'linkedin',
    extractedAt: '2026-12-07T01:00:00.000Z',
    ...overrides,
  }
}

function createSampleAnalysis(
  overrides: Partial<GroundedAnalysisResult> = {}
): GroundedAnalysisResult {
  return {
    id: 'analysis_001',
    jobId: 'job_test_001',
    jobTitle: 'Senior Frontend Engineer',
    companyName: 'PT Teknologi Nusantara',
    score: 86,
    matchLevel: 'High',
    summary: 'Pengalaman Vue 3 dan TypeScript sangat cocok dengan kebutuhan posisi ini.',
    matchedSkills: [
      {
        skill: 'Vue 3',
        cvEvidenceSnippet: 'Memimpin pengembangan SaaS dengan Vue 3 dan TypeScript',
        isGrounded: true,
      },
    ],
    missingSkills: [
      {
        missingRequirement: 'Kubernetes',
        importance: 'Preferred',
        mitigationAdvice: 'Tekankan pengalaman Docker & CI/CD yang relevan.',
      },
    ],
    interviewTips: ['Siapkan studi kasus optimasi bundle Vite sebesar 30%.'],
    analyzedAt: '2026-12-07T01:05:00.000Z',
    isDemo: false,
    isGrounded: true,
    ...overrides,
  }
}

describe('ApplicationSyncService & DriveAppDataService Unit Tests', () => {
  beforeEach(async () => {
    setupChromeMock()
    DriveAppDataService.retryBaseDelayMs = 1
    Object.defineProperty(navigator, 'onLine', {
      value: true,
      configurable: true,
      writable: true,
    })

    await storageService.set(STORAGE_KEYS.SETTINGS, {
      ...DEFAULT_SETTINGS,
      googleAuthStatus: 'connected',
      googleAccessToken: 'live_valid_token_xyz',
      googleTokenExpiresAt: Date.now() + 3600_000,
      useDemoDriveMode: false,
      isDemoActive: false,
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe('1. dedupeKey Normalization (FR-EXT-03)', () => {
    it('should normalize LinkedIn URLs by preserving currentJobId and stripping utm/trk/hash', () => {
      const k1 = ApplicationSyncService.normalizeDedupeKey({
        url: 'https://WWW.LinkedIn.com/jobs/collections/recommended/?currentJobId=4012345678&utm_source=abc&trk=public_jobs#details',
      })
      const k2 = ApplicationSyncService.normalizeDedupeKey({
        url: 'https://www.linkedin.com/jobs/collections/recommended?currentJobId=4012345678&refId=999',
      })

      expect(k1).toBe(k2)
      expect(k1).toBe('url:www.linkedin.com/jobs/collections/recommended?currentjobid=4012345678')
    })

    it('should preserve Indeed jk query parameter and drop tracking parameters', () => {
      const k1 = ApplicationSyncService.normalizeDedupeKey({
        url: 'https://id.indeed.com/viewjob?jk=abc123def&utm_campaign=job_alerts&from=serp',
      })
      const k2 = ApplicationSyncService.normalizeDedupeKey({
        url: 'https://id.indeed.com/viewjob/?jk=abc123def',
      })

      expect(k1).toBe(k2)
      expect(k1).toContain('jk=abc123def')
      expect(k1).not.toContain('utm_campaign')
    })

    it('should fall back to normalized company::title when URL is missing or invalid', () => {
      const k1 = ApplicationSyncService.normalizeDedupeKey({
        url: '',
        company: '  PT   Teknologi Bangsa ',
        title: 'Senior Frontend   Engineer',
      })
      const k2 = ApplicationSyncService.normalizeDedupeKey({
        url: 'not-a-valid-url',
        company: 'pt teknologi bangsa',
        title: 'senior frontend engineer',
      })

      expect(k1).toBe('pt teknologi bangsa::senior frontend engineer')
      expect(k1).toBe(k2)
    })
  })

  describe('2. Local Date Formatting & Record Building (FR-EXT-01 & FR-EXT-02)', () => {
    it('should compute appliedDateLocal accurately across timezones (UTC vs Asia/Jakarta)', () => {
      // 2026-12-07 18:30:00 UTC is already 2026-12-08 01:30:00 in Asia/Jakarta (+07:00)
      const utcDate = new Date('2026-12-07T18:30:00.000Z')
      expect(ApplicationSyncService.getLocalDateString(utcDate, 'UTC')).toBe('2026-12-07')
      expect(ApplicationSyncService.getLocalDateString(utcDate, 'Asia/Jakarta')).toBe('2026-12-08')
    })

    it('should build record WITHOUT AI analysis when user has not run analysis', () => {
      const job = createSampleJob()
      const record = ApplicationSyncService.buildApplicationRecord({
        job,
        method: 'portal_extension',
        analysis: null,
        now: new Date('2026-12-07T02:00:00.000Z'),
        timezone: 'Asia/Jakarta',
      })

      expect(record.schemaVersion).toBe(1)
      expect(record.status).toBe('applied')
      expect(record.method).toBe('portal_extension')
      expect(record.source).toBe('extension')
      expect(record.extensionVersion).toBe(pkg.version)
      expect(record.appliedDateLocal).toBe('2026-12-07')
      expect(record.timezone).toBe('Asia/Jakarta')
      expect(record.job.title).toBe('Senior Frontend Engineer')
      expect(record.job.company).toBe('PT Teknologi Nusantara')
      expect(record.analysis).toBeUndefined()
    })

    it('should build record WITH full AI analysis when matching analysis exists', () => {
      const job = createSampleJob()
      const analysis = createSampleAnalysis()

      const record = ApplicationSyncService.buildApplicationRecord({
        job,
        method: 'portal_extension',
        analysis,
        cvFileName: 'Resume_2026.pdf',
      })

      expect(record.analysis).toBeDefined()
      expect(record.analysis?.score).toBe(86)
      expect(record.analysis?.matchLevel).toBe('High')
      expect(record.analysis?.matchedSkills).toHaveLength(1)
      expect(record.analysis?.missingSkills).toHaveLength(1)
      expect(record.analysis?.interviewTips).toHaveLength(1)
      expect(record.analysis?.cvFileName).toBe('Resume_2026.pdf')
    })

    it('should omit AI analysis when analysis jobId does not match or demo analysis is used on live account', () => {
      const job = createSampleJob({ id: 'job_live_1' })
      const mismatched = createSampleAnalysis({ jobId: 'job_other_2' })
      const demoAnalysis = createSampleAnalysis({ jobId: 'job_live_1', isDemo: true })

      const r1 = ApplicationSyncService.buildApplicationRecord({
        job,
        method: 'portal_extension',
        analysis: mismatched,
        isDemo: false,
      })
      const r2 = ApplicationSyncService.buildApplicationRecord({
        job,
        method: 'portal_extension',
        analysis: demoAnalysis,
        isDemo: false,
      })

      expect(r1.analysis).toBeUndefined()
      expect(r2.analysis).toBeUndefined()
    })

    it('should attach emailDispatch metadata and truncate long descriptions to <= 1500 chars', () => {
      const longDesc = 'A'.repeat(2500)
      const job = createSampleJob({ description: longDesc })

      const record = ApplicationSyncService.buildApplicationRecord({
        job,
        method: 'gmail_extension_direct',
        emailDispatch: {
          recipientEmail: 'hr@teknologinusantara.id',
          subject: 'Lamaran Senior Frontend Engineer',
          action: 'direct',
          messageId: 'msg_12345',
          attachmentName: 'CV_2026.pdf',
          dispatchedAt: '2026-12-07T02:10:00.000Z',
        },
      })

      expect(record.job.descriptionSnippet?.length).toBeLessThanOrEqual(1500)
      expect(record.emailDispatch?.messageId).toBe('msg_12345')
      expect(record.emailDispatch?.action).toBe('direct')
      expect(record.emailDispatch?.attachmentName).toBe('CV_2026.pdf')
    })
  })

  describe('3. Optimistic Conflict Merge & Summary Index Rebuild', () => {
    it('should merge records using Last-Write-Wins by updatedAt including soft-deletes', () => {
      const base = ApplicationSyncService.buildApplicationRecord({
        job: createSampleJob(),
        method: 'portal_extension',
        now: new Date('2026-12-01T01:00:00.000Z'),
      })

      const remoteUpdated: JobApplicationRecord = {
        ...base,
        status: 'interview',
        notes: 'Jadwal interview besok jam 10',
        statusUpdatedAt: '2026-12-03T05:00:00.000Z',
        updatedAt: '2026-12-03T05:00:00.000Z',
      }

      const softDeletedLocal: JobApplicationRecord = {
        ...base,
        id: 'rec_deleted',
        deletedAt: '2026-12-04T00:00:00.000Z',
        updatedAt: '2026-12-04T00:00:00.000Z',
      }

      const staleRemoteDeleted: JobApplicationRecord = {
        ...softDeletedLocal,
        deletedAt: null,
        updatedAt: '2026-12-02T00:00:00.000Z',
      }

      const merged = ApplicationSyncService.mergeRecords(
        [base, softDeletedLocal],
        [remoteUpdated, staleRemoteDeleted]
      )

      const mergedMain = merged.find((r) => r.id === base.id)
      const mergedDel = merged.find((r) => r.id === 'rec_deleted')

      expect(mergedMain?.status).toBe('interview')
      expect(mergedMain?.notes).toBe('Jadwal interview besok jam 10')
      expect(mergedDel?.deletedAt).toBe('2026-12-04T00:00:00.000Z')

      const index = ApplicationSyncService.rebuildSummaryIndex(merged)
      expect(index.totalApplications).toBe(1) // soft-deleted excluded
      expect(index.statusCounts.interview).toBe(1)
      expect(index.statusCounts.applied).toBe(0)
      expect(index.dedupeMap[base.dedupeKey]?.status).toBe('interview')
    })
  })

  describe('4. Drive appDataFolder Sync, Offline Queue, Backoff Retry & v1.2.0 Re-consent', () => {
    it('should create yearly file & summary index in appDataFolder when online and clear queue', async () => {
      const uploadedPayloads: Record<string, any> = {}

      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
          // findFile -> none exist initially
          if (url.includes('/drive/v3/files?spaces=appDataFolder')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({ files: [] }),
            }
          }
          // createJson multipart upload
          if (url.includes('/upload/drive/v3/files?uploadType=multipart') && init?.method === 'POST') {
            const bodyStr = String(init.body || '')
            const parts = bodyStr.split('\r\n\r\n')
            const meta = JSON.parse(parts[1].split('\r\n--')[0])
            const content = JSON.parse(parts[2].split('\r\n--')[0])
            uploadedPayloads[meta.name] = content
            return {
              ok: true,
              status: 200,
              json: async () => ({
                id: `drive_id_${meta.name}`,
                name: meta.name,
                modifiedTime: new Date().toISOString(),
              }),
            }
          }
          return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({}) }
        })
      )

      const job = createSampleJob()
      const res = await ApplicationSyncService.markAsApplied({
        job,
        method: 'portal_extension',
        analysis: createSampleAnalysis(),
        now: new Date('2026-12-07T03:00:00.000Z'),
        timezone: 'Asia/Jakarta',
      })

      expect(res.synced).toBe(true)
      expect(res.queued).toBe(false)
      expect(res.isDemo).toBe(false)
      expect(res.needsReconsent).toBe(false)

      const yearFile: ApplicationsYearFile = uploadedPayloads[getYearFilename(2026)]
      const summaryFile: ApplicationSummaryIndex = uploadedPayloads[SUMMARY_INDEX_FILENAME]

      expect(yearFile).toBeDefined()
      expect(yearFile.year).toBe(2026)
      expect(yearFile.records).toHaveLength(1)
      expect(yearFile.records[0].analysis?.score).toBe(86)

      expect(summaryFile).toBeDefined()
      expect(summaryFile.totalApplications).toBe(1)
      expect(summaryFile.dailyCounts['2026-12-07']).toBe(1)
      expect(summaryFile.dedupeMap[res.record.dedupeKey]).toBeDefined()

      const queueAfter = await storageService.get<ApplicationSyncQueueItem[]>(
        STORAGE_KEYS.APPLIED_SYNC_QUEUE,
        []
      )
      expect(queueAfter).toHaveLength(0)
    })

    it('should queue locally when offline and auto-flush with merge once connection recovers', async () => {
      // Simulate offline
      Object.defineProperty(navigator, 'onLine', { value: false, configurable: true, writable: true })

      const job = createSampleJob()
      const offlineRes = await ApplicationSyncService.markAsApplied({
        job,
        method: 'portal_extension',
        now: new Date('2026-12-07T04:00:00.000Z'),
        timezone: 'Asia/Jakarta',
      })

      expect(offlineRes.synced).toBe(false)
      expect(offlineRes.queued).toBe(true)

      // Local cache must already detect duplicate immediately (<100ms)
      const cachedIndex = await ApplicationSyncService.getCachedSummaryIndex(false)
      const duplicate = ApplicationSyncService.findDuplicateInIndex(cachedIndex, job)
      expect(duplicate).not.toBeNull()
      expect(duplicate?.status).toBe('applied')

      const pendingQueue = await ApplicationSyncService.getSyncQueue()
      expect(pendingQueue).toHaveLength(1)

      // Now reconnect and verify flushQueue merges with existing remote 2026 file
      Object.defineProperty(navigator, 'onLine', { value: true, configurable: true, writable: true })

      const remoteExistingRecord = ApplicationSyncService.buildApplicationRecord({
        job: createSampleJob({
          id: 'job_remote_existing',
          url: 'https://glints.com/id/opportunities/jobs/999',
          title: 'Backend Engineer',
          company: 'PT Cloud Jaya',
          platform: 'glints',
        }),
        method: 'manual_dashboard',
        now: new Date('2026-12-05T02:00:00.000Z'),
        timezone: 'Asia/Jakarta',
      })

      let patchedYearPayload: ApplicationsYearFile | null = null
      let patchedSummaryPayload: ApplicationSummaryIndex | null = null

      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
          if (url.includes('spaces=appDataFolder') && url.includes('jsa-applications-2026.v1.json')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                files: [{ id: 'file_2026', name: 'jsa-applications-2026.v1.json' }],
              }),
            }
          }
          if (url.includes('spaces=appDataFolder') && url.includes('jsa-summary-index.v1.json')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                files: [{ id: 'file_index', name: 'jsa-summary-index.v1.json' }],
              }),
            }
          }
          if (url.includes('/files/file_2026?alt=media')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                schemaVersion: 1,
                year: 2026,
                updatedAt: '2026-12-05T02:00:00.000Z',
                records: [remoteExistingRecord],
              }),
            }
          }
          if (url.includes('/files/file_index?alt=media')) {
            return {
              ok: true,
              status: 200,
              json: async () => ApplicationSyncService.rebuildSummaryIndex([remoteExistingRecord]),
            }
          }
          if (url.includes('/upload/drive/v3/files/file_2026') && init?.method === 'PATCH') {
            patchedYearPayload = JSON.parse(String(init.body))
            return { ok: true, status: 200, json: async () => ({ id: 'file_2026' }) }
          }
          if (url.includes('/upload/drive/v3/files/file_index') && init?.method === 'PATCH') {
            patchedSummaryPayload = JSON.parse(String(init.body))
            return { ok: true, status: 200, json: async () => ({ id: 'file_index' }) }
          }
          return { ok: false, status: 404, json: async () => ({}) }
        })
      )

      const flushRes = await ApplicationSyncService.flushQueue()
      expect(flushRes.status).toBe('synced')
      expect(flushRes.syncedCount).toBe(1)
      expect(flushRes.remainingCount).toBe(0)
      expect(patchedYearPayload?.records).toHaveLength(2)
      expect(patchedSummaryPayload?.totalApplications).toBe(2)
    })

    it('should retry on HTTP 429/503 with exponential backoff and succeed', async () => {
      let attempts = 0
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async () => {
          attempts += 1
          if (attempts < 3) {
            return {
              ok: false,
              status: 429,
              statusText: 'Too Many Requests',
              json: async () => ({ error: { message: 'Rate limit exceeded' } }),
            }
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ files: [{ id: 'found_after_retry', name: SUMMARY_INDEX_FILENAME }] }),
          }
        })
      )

      const meta = await DriveAppDataService.findFile('live_token', SUMMARY_INDEX_FILENAME)
      expect(attempts).toBe(3)
      expect(meta?.id).toBe('found_after_retry')
    })

    it('should preserve local queue and flag needsReconsent on 403 insufficientPermissions (v1.2.0 migration)', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 403,
          statusText: 'Forbidden',
          json: async () => ({
            error: {
              message: 'Request had insufficient authentication scopes.',
              errors: [{ reason: 'insufficientPermissions' }],
            },
          }),
        })
      )

      const res = await ApplicationSyncService.markAsApplied({
        job: createSampleJob(),
        method: 'portal_extension',
      })

      expect(res.synced).toBe(false)
      expect(res.queued).toBe(true)
      expect(res.needsReconsent).toBe(true)

      const queue = await ApplicationSyncService.getSyncQueue()
      expect(queue).toHaveLength(1) // Data safely preserved in local queue

      const syncState = await storageService.get<ApplicationSyncState | null>(
        STORAGE_KEYS.APPLIED_LAST_SYNC,
        null
      )
      expect(syncState?.status).toBe('needs_reauth')
      expect(syncState?.needsReconsent).toBe(true)
    })

    it('should pull updated status from Dashboard via pullSummaryIndex for duplicate detection', async () => {
      const job = createSampleJob()
      const dedupeKey = ApplicationSyncService.normalizeDedupeKey(job)
      const remoteIndex: ApplicationSummaryIndex = {
        schemaVersion: 1,
        updatedAt: '2026-12-08T01:00:00.000Z',
        years: [2026],
        totalApplications: 1,
        dailyCounts: { '2026-12-07': 1 },
        statusCounts: {
          applied: 0,
          screening: 0,
          interview: 1,
          technical_test: 0,
          offer: 0,
          rejected: 0,
          no_response: 0,
        },
        dedupeMap: {
          [dedupeKey]: {
            applicationId: 'app_dash_updated',
            appliedDateLocal: '2026-12-07',
            status: 'interview',
            year: 2026,
          },
        },
      }

      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (url: string) => {
          if (url.includes('spaces=appDataFolder')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({ files: [{ id: 'summary_1', name: SUMMARY_INDEX_FILENAME }] }),
            }
          }
          if (url.includes('/files/summary_1?alt=media')) {
            return { ok: true, status: 200, json: async () => remoteIndex }
          }
          return { ok: false, status: 404, json: async () => ({}) }
        })
      )

      const pulled = await ApplicationSyncService.pullSummaryIndex()
      expect(pulled.status).toBe('synced')
      const dup = ApplicationSyncService.findDuplicateInIndex(pulled.index, job)
      expect(dup?.status).toBe('interview')
    })
  })

  describe('5. Isolated Demo Mode (FR-EXT-06)', () => {
    it('should save locally with isDemo=true and never invoke network fetch to Google Drive', async () => {
      await storageService.set(STORAGE_KEYS.SETTINGS, {
        ...DEFAULT_SETTINGS,
        isDemoActive: true,
        useDemoDriveMode: true,
        googleAuthStatus: 'connected',
        googleAccessToken: 'demo_mock_token_12345',
      })

      const fetchSpy = vi.fn()
      vi.stubGlobal('fetch', fetchSpy)

      const job = createSampleJob()
      const res = await ApplicationSyncService.markAsApplied({
        job,
        method: 'portal_extension',
        analysis: createSampleAnalysis({ isDemo: true }),
      })

      expect(res.isDemo).toBe(true)
      expect(res.synced).toBe(false)
      expect(res.queued).toBe(false)
      expect(fetchSpy).not.toHaveBeenCalled()

      const demoRecords = await storageService.get<LocalDemoApplicationRecord[]>(
        STORAGE_KEYS.DEMO_APPLIED_RECORDS,
        []
      )
      expect(demoRecords).toHaveLength(1)
      expect(demoRecords[0].isDemo).toBe(true)
      expect(demoRecords[0].analysis?.score).toBe(86)

      // Ensure live sync queue stays completely untouched
      const liveQueue = await ApplicationSyncService.getSyncQueue()
      expect(liveQueue).toHaveLength(0)

      const demoIndex = await ApplicationSyncService.getCachedSummaryIndex(true)
      expect(ApplicationSyncService.findDuplicateInIndex(demoIndex, job)).not.toBeNull()
    })
  })
})
