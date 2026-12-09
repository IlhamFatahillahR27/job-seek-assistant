import { defineManifest } from '@crxjs/vite-plugin'
import { loadEnv } from 'vite'
import pkg from './package.json' with { type: 'json' }

const env = loadEnv(process.env.NODE_ENV || 'development', process.cwd())
const googleClientId =
  env.VITE_GOOGLE_CLIENT_ID?.trim() ||
  '439773286903-pjobseekassistantclient.apps.googleusercontent.com'

export default defineManifest({
  manifest_version: 3,
  name: 'Job Seek Assistant',
  version: pkg.version,
  description: 'AI-Powered Job Application Assistant with CV Grounding and Gmail Integration',
  icons: {
    16: 'icons/icon-16.png',
    32: 'icons/icon-32.png',
    48: 'icons/icon-48.png',
    128: 'icons/icon-128.png',
  },
  action: {
    default_icon: {
      16: 'icons/icon-16.png',
      32: 'icons/icon-32.png',
      48: 'icons/icon-48.png',
      128: 'icons/icon-128.png',
    },
    default_title: 'Buka Job Seek Assistant',
  },
  background: {
    service_worker: 'src/background/index.ts',
    type: 'module',
  },
  content_scripts: [{
    js: ['src/content/main.ts'],
    matches: [
      'https://*.linkedin.com/*',
      'https://*.glints.com/*',
      'https://*.jobstreet.co.id/*',
      'https://*.jobstreet.com/*',
      'https://*.jobstreet.com.my/*',
      'https://*.jobstreet.com.sg/*',
      'https://*.jobstreet.com.ph/*',
      'https://*.jobsdb.com/*',
      'https://*.seek.com.au/*',
      'https://*.seek.co.nz/*',
      'https://*.indeed.com/*',
      'https://*.instagram.com/*',
    ],
  }],
  permissions: [
    'sidePanel',
    'storage',
    'activeTab',
    'identity',
    'scripting',
  ],
  host_permissions: [
    'https://generativelanguage.googleapis.com/*',
    'https://gmail.googleapis.com/*',
    'https://www.googleapis.com/*',
    'https://oauth2.googleapis.com/*',
  ],
  optional_host_permissions: [
    'https://*/*',
  ],
  oauth2: {
    client_id: googleClientId,
    scopes: [
      'https://www.googleapis.com/auth/drive.readonly',
      'https://www.googleapis.com/auth/drive.appdata',
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile',
      'https://www.googleapis.com/auth/gmail.compose',
    ],
  },
  side_panel: {
    default_path: 'src/sidepanel/index.html',
  },
})
