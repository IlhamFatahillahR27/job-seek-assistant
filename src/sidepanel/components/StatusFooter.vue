<script setup lang="ts">
import { computed } from 'vue'
import { Key, FileCheck, FileX, Cloud, CloudOff } from 'lucide-vue-next'
import {
  useAppSettings,
  useCVProfile,
  useNavigation,
  useSession,
} from '@/composables/useStorageState'

const { settings } = useAppSettings()
const { cvProfile } = useCVProfile()
const { setActiveTab } = useNavigation()
const { isDemo } = useSession()

const hasApiKey = computed(() => !!settings.value.geminiApiKey?.trim())
const hasCV = computed(() => !!cvProfile.value?.rawText?.trim())
const isGoogleConnected = computed(
  () => settings.value.googleAuthStatus === 'connected' && !isDemo.value
)
</script>

<template>
  <footer
    data-testid="status-footer"
    class="shrink-0 border-t border-gray-200 bg-white/95 px-3 py-1.5 backdrop-blur dark:border-gray-800 dark:bg-gray-900/95"
  >
    <div class="flex items-center justify-between gap-1.5">
      <!-- Google Workspace Status Badge -->
      <button
        type="button"
        @click="setActiveTab('settings')"
        class="flex flex-1 min-w-0 items-center justify-center space-x-1 rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors hover:opacity-85"
        :class="
          isGoogleConnected || isDemo
            ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400'
            : 'bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400'
        "
        :title="
          isDemo
            ? 'Google Workspace: Mode Simulasi Demo'
            : isGoogleConnected
              ? `Google Workspace Terhubung: ${settings.googleUserEmail}`
              : 'Google Workspace Belum Terhubung (Klik untuk atur)'
        "
      >
        <Cloud v-if="isGoogleConnected || isDemo" class="h-3 w-3 shrink-0" />
        <CloudOff v-else class="h-3 w-3 shrink-0" />
        <span class="truncate">{{ isDemo ? 'Demo Sync' : isGoogleConnected ? 'Google' : 'No Sync' }}</span>
      </button>

      <!-- Gemini API Key Status Badge -->
      <button
        type="button"
        @click="setActiveTab('settings')"
        class="flex flex-1 min-w-0 items-center justify-center space-x-1 rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors hover:opacity-85"
        :class="
          hasApiKey
            ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400'
            : 'bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400'
        "
        :title="
          hasApiKey
            ? 'Gemini API Key Aktif'
            : 'Gemini API Key Belum Dikonfigurasi (Klik untuk atur)'
        "
      >
        <Key class="h-3 w-3 shrink-0" />
        <span class="truncate">{{ hasApiKey ? 'AI Siap' : 'No Key' }}</span>
      </button>

      <!-- CV Loaded Status Badge -->
      <button
        type="button"
        @click="setActiveTab('cv')"
        class="flex flex-1 min-w-0 items-center justify-center space-x-1 rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors hover:opacity-85"
        :class="
          hasCV
            ? 'bg-blue-50 text-blue-700 dark:bg-blue-950/40 dark:text-blue-400'
            : 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400'
        "
        :title="
          hasCV
            ? `CV Tersedia: ${cvProfile?.fileName}`
            : 'CV Belum Dimuat (Klik untuk unggah/pilih CV)'
        "
      >
        <component :is="hasCV ? FileCheck : FileX" class="h-3 w-3 shrink-0" />
        <span class="truncate">{{ hasCV ? 'CV Ada' : 'No CV' }}</span>
      </button>
    </div>
  </footer>
</template>
