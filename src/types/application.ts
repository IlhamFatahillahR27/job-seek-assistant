/**
 * Shared Job Application Tracking Contract (schemaVersion: 1)
 * 100% aligned with Job Seek Assistant Web Dashboard (Nuxt) appDataFolder JSON contract.
 */

import type { JobPlatform, WorkplaceType } from './job'
import type { MatchLevel, ImportanceLevel } from './analysis'
import type { DispatchOption } from './email'

export type ApplicationStatus =
  | 'applied'
  | 'screening'
  | 'interview'
  | 'technical_test'
  | 'offer'
  | 'rejected'
  | 'no_response'

export const APPLICATION_STATUSES: readonly ApplicationStatus[] = [
  'applied',
  'screening',
  'interview',
  'technical_test',
  'offer',
  'rejected',
  'no_response',
] as const

export type ApplicationMethod =
  | 'gmail_extension_direct'
  | 'gmail_extension_draft'
  | 'portal_extension'
  | 'manual_dashboard'

export interface ApplicationJobSnapshot {
  title: string
  company: string
  url?: string
  platform: JobPlatform
  location?: string
  workplaceType?: WorkplaceType
  recruiterEmail?: string
  descriptionSnippet?: string // Max ~1,500 chars
}

export interface ApplicationAnalysisSnapshot {
  score: number // 0 - 100
  matchLevel: MatchLevel
  summary: string
  matchedSkills: Array<{
    skill: string
    cvEvidenceSnippet: string
  }>
  missingSkills: Array<{
    missingRequirement: string
    importance: ImportanceLevel
    mitigationAdvice: string
  }>
  interviewTips: string[]
  analyzedAt: string
  cvFileName?: string
}

export interface ApplicationEmailDispatchSnapshot {
  recipientEmail: string
  subject: string
  action: DispatchOption
  messageId?: string
  draftId?: string
  attachmentName?: string
  dispatchedAt: string
}

export interface JobApplicationRecord {
  id: string // UUID v4
  schemaVersion: 1
  appliedAt: string // ISO 8601 UTC timestamp
  appliedDateLocal: string // "YYYY-MM-DD" in user's local timezone (Heatmap key)
  timezone: string // e.g. "Asia/Jakarta"
  status: ApplicationStatus
  statusUpdatedAt: string // ISO 8601 UTC
  method: ApplicationMethod
  source: 'extension' | 'dashboard'
  dedupeKey: string // Normalized URL or "company::title"

  job: ApplicationJobSnapshot
  analysis?: ApplicationAnalysisSnapshot
  emailDispatch?: ApplicationEmailDispatchSnapshot

  extensionVersion?: string // e.g. "1.3.0"
  notes?: string
  followUpDate?: string // "YYYY-MM-DD"
  createdAt: string // ISO 8601 UTC
  updatedAt: string // ISO 8601 UTC (conflict merge key)
  deletedAt?: string | null // Soft delete for safe cross-client sync
}

/**
 * Local-only Demo Mode record (never uploaded to Google Drive)
 */
export interface LocalDemoApplicationRecord extends JobApplicationRecord {
  isDemo: true
}

export interface ApplicationsYearFile {
  schemaVersion: 1
  year: number
  updatedAt: string
  records: JobApplicationRecord[]
}

export interface DedupeIndexEntry {
  applicationId: string
  appliedDateLocal: string
  status: ApplicationStatus
  year: number
}

export interface ApplicationSummaryIndex {
  schemaVersion: 1
  updatedAt: string
  years: number[] // e.g. [2026, 2025]
  totalApplications: number // Active records count (deletedAt == null)
  dailyCounts: Record<string, number> // Key: "YYYY-MM-DD" -> count
  statusCounts: Record<ApplicationStatus, number>
  dedupeMap: Record<string, DedupeIndexEntry>
}

export interface ApplicationSyncQueueItem {
  record: JobApplicationRecord
  enqueuedAt: string
  retryCount: number
  lastError?: string
}

export type ApplicationSyncPhase =
  | 'idle'
  | 'syncing'
  | 'synced'
  | 'offline'
  | 'needs_reauth'
  | 'error'

export interface ApplicationSyncState {
  status: ApplicationSyncPhase
  lastSyncedAt?: string
  lastError?: string
  needsReconsent?: boolean
  pendingCount: number
}
