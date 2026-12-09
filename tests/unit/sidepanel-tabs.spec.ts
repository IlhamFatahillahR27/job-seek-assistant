import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import TabNav from '@/sidepanel/components/TabNav.vue'
import Header from '@/sidepanel/components/Header.vue'
import StatusFooter from '@/sidepanel/components/StatusFooter.vue'
import SettingsView from '@/sidepanel/views/SettingsView.vue'
import { setupChromeMock } from '../mocks/chrome'
import { useAppSettings, useNavigation } from '@/composables/useStorageState'
import { useApplicationTracker } from '@/composables/useApplicationTracker'
import { storageService, STORAGE_KEYS } from '@/services/storage'
import { ApplicationSyncService } from '@/services/applicationSync'

describe('SidePanel Components Unit Tests', () => {
  let chromeMock: any

  beforeEach(() => {
    chromeMock = setupChromeMock()
    chromeMock.tabs.create = vi.fn()
  })

  it('TabNav should render all 4 main navigation tabs', () => {
    const wrapper = mount(TabNav)
    const buttons = wrapper.findAll('button')

    expect(buttons.length).toBe(4)
    const buttonTexts = buttons.map((b) => b.text())
    expect(buttonTexts).toContain('Analisa')
    expect(buttonTexts).toContain('Email')
    expect(buttonTexts).toContain('Profil CV')
    expect(buttonTexts).toContain('Pengaturan')
  })

  it('clicking a tab should update activeTab in navigation composable', async () => {
    const wrapper = mount(TabNav)
    const { activeTab } = useNavigation()

    const emailButton = wrapper.findAll('button').find((b) => b.text().includes('Email'))
    expect(emailButton).toBeDefined()

    await emailButton!.trigger('click')
    expect(activeTab.value).toBe('email')

    const settingsButton = wrapper.findAll('button').find((b) => b.text().includes('Pengaturan'))
    await settingsButton!.trigger('click')
    expect(activeTab.value).toBe('settings')
  })

  it('Header should render clean title, Riwayat shortcut button, and theme switcher without status clutter', async () => {
    const wrapper = mount(Header)
    expect(wrapper.text()).toContain('Job Seek Assistant')
    expect(wrapper.text()).toContain('Riwayat')
    // Status badges now live in StatusFooter instead of Header
    expect(wrapper.text()).not.toContain('No Key')
    expect(wrapper.text()).not.toContain('No CV')

    const dashBtn = wrapper.find('[data-testid="open-dashboard-btn"]')
    expect(dashBtn.exists()).toBe(true)

    await dashBtn.trigger('click')
    expect(chromeMock.tabs.create).toHaveBeenCalledWith({
      url: expect.stringContaining('/dashboard'),
    })
  })

  it('Header should display pending sync indicator dot when offline queue has items', async () => {
    const record = ApplicationSyncService.buildApplicationRecord({
      job: {
        id: 'job_pending_1',
        url: 'https://linkedin.com/jobs/view/12345',
        title: 'Frontend Engineer',
        company: 'Acme',
        platform: 'linkedin',
        description: '',
      },
      method: 'portal_extension',
    })

    await storageService.set(STORAGE_KEYS.APPLIED_SYNC_QUEUE, [
      { record, enqueuedAt: new Date().toISOString(), retryCount: 0 },
    ])

    const tracker = useApplicationTracker()
    await tracker.refreshLocalState()

    const wrapper = mount(Header)
    expect(wrapper.find('[data-testid="pending-sync-dot"]').exists()).toBe(true)
  })

  it('StatusFooter should render Google Workspace, Gemini API Key, and CV status badges and navigate on click', async () => {
    const wrapper = mount(StatusFooter)
    const { activeTab } = useNavigation()

    expect(wrapper.text()).toContain('No Sync')
    expect(wrapper.text()).toContain('No Key')
    expect(wrapper.text()).toContain('No CV')

    const cvBadge = wrapper.findAll('button').find((b) => b.text().includes('No CV'))
    await cvBadge!.trigger('click')
    expect(activeTab.value).toBe('cv')

    const keyBadge = wrapper.findAll('button').find((b) => b.text().includes('No Key'))
    await keyBadge!.trigger('click')
    expect(activeTab.value).toBe('settings')
  })

  it('SettingsView should mount cleanly without white-screen crash even when geminiApiKey is undefined in stored settings', () => {
    const { settings } = useAppSettings()
    // Simulate legacy/partial settings object written after Google login without geminiApiKey
    settings.value = {
      googleAuthStatus: 'connected',
      googleUserEmail: 'user@gmail.com',
      googleUserName: 'Test User',
    } as any

    const wrapper = mount(SettingsView)
    expect(wrapper.text()).toContain('Google Gemini API')
    expect(wrapper.text()).toContain('Google Workspace (Drive & Gmail)')
    expect(wrapper.text()).toContain('Sinkronisasi Web Dashboard')
    expect(wrapper.text()).toContain('Tema Tampilan')
  })
})
