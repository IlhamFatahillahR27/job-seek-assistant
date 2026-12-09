<script setup lang="ts">
import { computed } from 'vue'
import { Sparkles, Sun, Moon, LayoutDashboard, ExternalLink } from 'lucide-vue-next'
import { useAppSettings, useTheme } from '@/composables/useStorageState'
import { useApplicationTracker } from '@/composables/useApplicationTracker'
import pkg from '../../../package.json' with { type: 'json' }

const { settings } = useAppSettings()
const { toggleTheme } = useTheme()
const { pendingSyncCount, needsReconsent, isSyncing, openDashboard } = useApplicationTracker()

const isDark = computed(() => settings.value.theme === 'dark')

const dashboardTooltip = computed(() => {
  if (needsReconsent.value) {
    return 'Buka Dashboard Riwayat Lamaran (Perlu izin sinkronisasi ulang)'
  }
  if (pendingSyncCount.value > 0) {
    return `Buka Dashboard Riwayat Lamaran (${pendingSyncCount.value} menunggu sinkronisasi)`
  }
  if (isSyncing.value) {
    return 'Buka Dashboard Riwayat Lamaran (Sedang menyinkronkan...)'
  }
  return 'Buka Dashboard Riwayat Lamaran'
})
</script>

<template>
  <header class="sticky top-0 z-30 flex items-center justify-between border-b border-gray-200 bg-white/95 px-4 py-2.5 backdrop-blur dark:border-gray-800 dark:bg-gray-900/95">
    <!-- App Title & Logo -->
    <div class="flex items-center space-x-2 min-w-0">
      <div class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-indigo-600 text-white shadow-sm">
        <Sparkles class="h-4 w-4" />
      </div>
      <div class="flex items-center space-x-1.5 min-w-0">
        <h1 class="truncate text-sm font-semibold tracking-tight text-gray-900 dark:text-gray-100">
          Job Seek Assistant
        </h1>
        <span class="shrink-0 rounded bg-indigo-50 px-1 py-0.2 text-[9px] font-semibold text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300">
          v{{ pkg.version }}
        </span>
      </div>
    </div>

    <!-- Right Controls: Clean Riwayat Shortcut & Theme Switcher Only -->
    <div class="flex items-center space-x-1.5 shrink-0">
      <!-- Web Dashboard (Riwayat Lamaran) Shortcut Button -->
      <button
        type="button"
        @click="openDashboard"
        data-testid="open-dashboard-btn"
        class="relative inline-flex items-center space-x-1.5 rounded-lg border border-indigo-200 bg-indigo-50/80 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100 focus:outline-none focus:ring-2 focus:ring-indigo-500 dark:border-indigo-800/80 dark:bg-indigo-950/50 dark:text-indigo-300 dark:hover:bg-indigo-950/80 transition-colors"
        :title="dashboardTooltip"
        aria-label="Buka Dashboard Riwayat Lamaran"
      >
        <LayoutDashboard class="h-3.5 w-3.5 shrink-0" :class="{ 'animate-pulse': isSyncing }" />
        <span>Riwayat</span>
        <ExternalLink class="h-2.5 w-2.5 shrink-0 opacity-70" />
        <span
          v-if="pendingSyncCount > 0 || needsReconsent"
          data-testid="pending-sync-dot"
          class="absolute -right-1 -top-1 flex h-2.5 w-2.5 rounded-full ring-2 ring-white dark:ring-gray-900"
          :class="needsReconsent ? 'bg-rose-500' : 'bg-amber-500'"
        />
      </button>

      <!-- Theme Switcher Button -->
      <button
        type="button"
        @click="toggleTheme"
        class="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-700 focus:outline-none focus:ring-2 focus:ring-indigo-500 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-200 transition-colors"
        :title="isDark ? 'Beralih ke Mode Terang' : 'Beralih ke Mode Gelap'"
        aria-label="Ubah Tema Tampilan"
      >
        <Sun v-if="isDark" class="h-4 w-4" />
        <Moon v-else class="h-4 w-4" />
      </button>
    </div>
  </header>
</template>
