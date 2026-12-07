/**
 * Composable for Job Application Tracking & Dashboard Sync
 * Provides reactive duplicate detection, local-first "Mark as Applied" actions,
 * offline queue indicators, graceful v1.2.0->v1.3.0 re-consent, and Dashboard shortcut.
 */

import { ref, computed, onMounted, getCurrentInstance } from 'vue'
import { storageService, STORAGE_KEYS } from '@/services/storage'
import {
  ApplicationSyncService,
  type BuildApplicationRecordInput,
  type MarkAsAppliedResult,
} from '@/services/applicationSync'
import { useCurrentJob, useGoogleAuth, useSession } from '@/composables/useStorageState'
import type {
  ApplicationStatus,
  ApplicationSummaryIndex,
  ApplicationSyncQueueItem,
  ApplicationSyncState,
  DedupeIndexEntry,
} from '@/types/application'

const DEFAULT_DASHBOARD_URL = 'https://jobseekassistant.pages.dev/dashboard'

const STATUS_LABELS: Record<ApplicationStatus, string> = {
  applied: 'Applied',
  screening: 'Screening',
  interview: 'Interview',
  technical_test: 'Technical Test',
  offer: 'Offer',
  rejected: 'Rejected',
  no_response: 'No Response',
}

const SHORT_MONTHS_ID = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'Mei',
  'Jun',
  'Jul',
  'Agu',
  'Sep',
  'Okt',
  'Nov',
  'Des',
]

function onMountedSafe(callback: () => Promise<void> | void) {
  if (getCurrentInstance()) {
    onMounted(callback)
  } else {
    callback()
  }
}

// Shared singleton state across Side Panel components
const liveSummaryIndexState = ref<ApplicationSummaryIndex>(
  ApplicationSyncService.createEmptySummaryIndex()
)
const demoSummaryIndexState = ref<ApplicationSummaryIndex>(
  ApplicationSyncService.createEmptySummaryIndex()
)
const syncQueueState = ref<ApplicationSyncQueueItem[]>([])
const syncStateRef = ref<ApplicationSyncState>({
  status: 'idle',
  pendingCount: 0,
  needsReconsent: false,
})
const isMarkingAppliedState = ref(false)
const isSyncingState = ref(false)
const trackerErrorState = ref<string | null>(null)
const isInitialized = ref(false)
let storageListenerRegistered = false

export function getDashboardUrl(): string {
  const envUrl =
    typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_DASHBOARD_URL
      ? String((import.meta as any).env.VITE_DASHBOARD_URL).trim()
      : ''
  return envUrl || DEFAULT_DASHBOARD_URL
}

export function formatApplicationStatus(status: ApplicationStatus): string {
  return STATUS_LABELS[status] || status
}

export function formatAppliedDateLocal(dateLocal?: string): string {
  if (!dateLocal) return ''
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateLocal.trim())
  if (!match) return dateLocal
  const year = Number(match[1])
  const monthIdx = Number(match[2]) - 1
  const day = Number(match[3])
  const monthLabel = SHORT_MONTHS_ID[monthIdx] || match[2]
  return `${day} ${monthLabel} ${year}`
}

export function useApplicationTracker() {
  const { currentJob } = useCurrentJob()
  const { isDemo, isGoogleConnected } = useSession()
  const { login } = useGoogleAuth()

  const activeSummaryIndex = computed(() =>
    isDemo.value ? demoSummaryIndexState.value : liveSummaryIndexState.value
  )

  const pendingSyncCount = computed(() => (isDemo.value ? 0 : syncQueueState.value.length))

  const needsReconsent = computed(
    () => !isDemo.value && Boolean(syncStateRef.value.needsReconsent)
  )

  const totalApplications = computed(() => activeSummaryIndex.value.totalApplications || 0)

  const dashboardUrl = computed(() => getDashboardUrl())

  const refreshLocalState = async () => {
    const [liveIndex, demoIndex, queue, lastSync] = await Promise.all([
      ApplicationSyncService.getCachedSummaryIndex(false),
      ApplicationSyncService.getCachedSummaryIndex(true),
      ApplicationSyncService.getSyncQueue(),
      ApplicationSyncService.getLastSyncState(),
    ])

    liveSummaryIndexState.value = liveIndex
    demoSummaryIndexState.value = demoIndex
    syncQueueState.value = queue
    syncStateRef.value = {
      ...lastSync,
      pendingCount: queue.length,
    }
  }

  const registerStorageSync = () => {
    if (storageListenerRegistered) return
    storageListenerRegistered = true

    storageService.addChangeListener((changes) => {
      if (changes[STORAGE_KEYS.APPLIED_INDEX_CACHE]) {
        liveSummaryIndexState.value =
          changes[STORAGE_KEYS.APPLIED_INDEX_CACHE].newValue ||
          ApplicationSyncService.createEmptySummaryIndex()
      }
      if (changes[STORAGE_KEYS.DEMO_APPLIED_INDEX_CACHE]) {
        demoSummaryIndexState.value =
          changes[STORAGE_KEYS.DEMO_APPLIED_INDEX_CACHE].newValue ||
          ApplicationSyncService.createEmptySummaryIndex()
      }
      if (changes[STORAGE_KEYS.APPLIED_SYNC_QUEUE]) {
        const nextQueue = changes[STORAGE_KEYS.APPLIED_SYNC_QUEUE].newValue || []
        syncQueueState.value = nextQueue
        syncStateRef.value = {
          ...syncStateRef.value,
          pendingCount: nextQueue.length,
        }
      }
      if (changes[STORAGE_KEYS.APPLIED_LAST_SYNC]) {
        const nextSync = changes[STORAGE_KEYS.APPLIED_LAST_SYNC].newValue
        if (nextSync) {
          syncStateRef.value = {
            ...nextSync,
            pendingCount: syncQueueState.value.length,
          }
        }
      }
    })
  }

  const syncNow = async (): Promise<void> => {
    if (isDemo.value) {
      await refreshLocalState()
      return
    }

    isSyncingState.value = true
    trackerErrorState.value = null
    try {
      const queue = await ApplicationSyncService.getSyncQueue()
      if (queue.length > 0) {
        const flushRes = await ApplicationSyncService.flushQueue()
        if (flushRes.error) {
          trackerErrorState.value = flushRes.error
        }
      } else {
        const pullRes = await ApplicationSyncService.pullSummaryIndex()
        if (pullRes.error) {
          trackerErrorState.value = pullRes.error
        }
      }
      await refreshLocalState()
    } catch (err: any) {
      trackerErrorState.value = err?.message || 'Gagal menyinkronkan riwayat lamaran.'
    } finally {
      isSyncingState.value = false
    }
  }

  const initTracker = async (triggerBackgroundSync = false): Promise<void> => {
    registerStorageSync()
    await refreshLocalState()
    isInitialized.value = true

    if (
      triggerBackgroundSync &&
      isGoogleConnected.value &&
      !isDemo.value &&
      (typeof navigator === 'undefined' || navigator.onLine !== false)
    ) {
      // Run background sync silently without blocking UI
      void syncNow()
    }
  }

  onMountedSafe(async () => {
    if (!isInitialized.value) {
      await initTracker(false)
    }
  })

  const getExistingApplication = (
    job?: { url?: string; company?: string; title?: string } | null
  ): DedupeIndexEntry | null => {
    return ApplicationSyncService.findDuplicateInIndex(activeSummaryIndex.value, job)
  }

  const existingApplication = computed<DedupeIndexEntry | null>(() =>
    getExistingApplication(currentJob.value)
  )

  const isAppliedForCurrentJob = computed(() => Boolean(existingApplication.value))

  const markAsApplied = async (
    params: Omit<BuildApplicationRecordInput, 'isDemo'>
  ): Promise<MarkAsAppliedResult> => {
    isMarkingAppliedState.value = true
    trackerErrorState.value = null

    try {
      const result = await ApplicationSyncService.markAsApplied({
        ...params,
        isDemo: isDemo.value,
      })
      await refreshLocalState()
      if (result.error && !result.needsReconsent && !result.queued) {
        trackerErrorState.value = result.error
      }
      return result
    } catch (err: any) {
      trackerErrorState.value = err?.message || 'Gagal mencatat lamaran sebagai Applied.'
      throw err
    } finally {
      isMarkingAppliedState.value = false
    }
  }

  const reconsentAndSync = async (): Promise<void> => {
    trackerErrorState.value = null
    await login()
    await storageService.set<ApplicationSyncState>(STORAGE_KEYS.APPLIED_LAST_SYNC, {
      ...syncStateRef.value,
      needsReconsent: false,
      status: 'idle',
      lastError: undefined,
    })
    await refreshLocalState()
    await syncNow()
  }

  const openDashboard = () => {
    const url = dashboardUrl.value
    if (typeof chrome !== 'undefined' && chrome.tabs?.create) {
      chrome.tabs.create({ url })
    } else if (typeof window !== 'undefined') {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  }

  return {
    summaryIndex: activeSummaryIndex,
    syncQueue: syncQueueState,
    syncState: syncStateRef,
    isMarkingApplied: isMarkingAppliedState,
    isSyncing: isSyncingState,
    pendingSyncCount,
    needsReconsent,
    totalApplications,
    trackerError: trackerErrorState,
    dashboardUrl,
    existingApplication,
    isAppliedForCurrentJob,
    initTracker,
    refreshLocalState,
    getExistingApplication,
    markAsApplied,
    syncNow,
    reconsentAndSync,
    openDashboard,
    formatStatusLabel: formatApplicationStatus,
    formatAppliedDate: formatAppliedDateLocal,
  }
}
