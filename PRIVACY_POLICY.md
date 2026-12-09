# Privacy Policy for Job Seek Assistant

**Last Updated**: December 9, 2026

## 1. Overview
**Job Seek Assistant** is a client-side open-source browser extension (Manifest V3) designed to help job seekers analyze job postings, evaluate qualification matches against candidate CVs, generate personalized job application emails, and track applied jobs with the Job Seek Assistant Web Dashboard.

Your privacy is of utmost importance. This policy outlines how information is handled within the extension.

---

## 2. Local Storage & Ephemeral Session Storage
- **Local Storage First (`chrome.storage.local`)**: Candidate CV data, parsed skills, extracted job vacancies, match analysis histories, user preferences, Gemini API Key, email dispatch history, local application index cache (`job_seek_applied_index_cache`), offline sync queue (`job_seek_applied_sync_queue`), and sync status metadata (`job_seek_applied_last_sync`) are stored locally on your device using Chrome's local storage API (`chrome.storage.local`).
- **Ephemeral OAuth Session Storage (`chrome.storage.session`)**: Short-lived Google OAuth 2.0 access tokens are stored strictly in ephemeral browser session memory (`chrome.storage.session`), are not persisted in `chrome.storage.local`, and are automatically cleared when the browser closes or when you disconnect your Google account.
- **Zero-External-Database / No Tracking**: We do not maintain external servers, third-party databases, or analytics services to track, harvest, store, or sell your personal data. When you enable Google Workspace sync, your application history is stored exclusively in your own private Google Drive hidden application data folder (`appDataFolder`).

---

## 3. External Services and APIs
The extension communicates directly with official Google APIs using the credentials provided or authorized by you:
1. **Google Gemini API**:
   - Transmits extracted job posting text and candidate CV text solely for job-match evaluation, structured job extraction, and email draft generation/refinement.
   - **AI Vision / Poster & Visible-Tab Capture**: When you explicitly initiate job extraction on image-based job postings (such as Instagram job flyers/posters), the extension may transmit validated HTTPS poster images (from Instagram/Meta CDN hosts without browser credentials) or, if direct poster image retrieval is unavailable on Instagram, a one-time screenshot of the currently active tab (`chrome.tabs.captureVisibleTab`) directly to the Google Gemini API so Gemini Vision can read the job posting details. Screenshots and poster images are never stored on any third-party server controlled by us and are only captured on explicit user action.
   - Your Gemini API Key is transmitted securely via the `x-goog-api-key` HTTP request header (never exposed in URL query strings).
   - Operates in adherence to Google AI Studio Terms of Service and data privacy guidelines.
2. **Google Drive API v3**:
   - **`drive.readonly`**: Accesses only the CV documents (PDF or Google Docs) explicitly selected by the user to extract text for analysis and prepare resume attachments.
   - **`drive.appdata`**: Reads and writes application tracking history files (`jsa-summary-index.v1.json` and `jsa-applications-YYYY.v1.json`)—including job snapshots, optional AI match analysis results (when you run analysis before marking Applied), and email dispatch metadata—exclusively within the hidden `appDataFolder` of your personal Google Drive so it can synchronize seamlessly with the Web Dashboard without any external database.
3. **Google Gmail API v1**:
   - **`gmail.compose`**: Accesses draft creation (`users.me.drafts.create`) and direct sending (`users.me.messages.send`) endpoints only upon explicit user action (clicking "Simpan ke Draft" or confirming "Kirim Sekarang").
4. **Google OAuth 2.0 Revocation (`oauth2.googleapis.com`)**:
   - Used solely when you log out or reset local storage to revoke your OAuth access token securely via an HTTP POST request body.

---

## 4. Permissions & Host Justification
- `sidePanel`: Renders the assistant interface in the browser side panel beside the active job listing.
- `storage`: Preserves application settings, Gemini API key, and CV/tracking cache locally (`chrome.storage.local`) and stores ephemeral OAuth access tokens in session memory (`chrome.storage.session`).
- `activeTab`: Reads job posting details from the currently active tab—and, exclusively as a fallback on Instagram job posts, captures the visible tab screenshot for AI Vision extraction—only when you click the extraction button.
- `scripting`: Injects the job-extraction content script on demand without persistent background monitoring across unrelated websites.
- `identity`: Facilitates secure Google OAuth 2.0 authentication (with cryptographically random `state` validation) for Google Drive and Gmail integrations.
- **Scoped Content Scripts**: Static content scripts are strictly restricted to supported job portals (`linkedin.com`, `glints.com`, `jobstreet.*`, `jobsdb.com`, `seek.com.au`, `seek.co.nz`, `indeed.com`, and `instagram.com`), avoiding injection on unrelated websites such as banking or private portals.
- **Optional Host Permissions (`https://*/*`)**: Requested on demand per-origin only when you explicitly click "Ekstrak Halaman" on a custom company career page (such as Greenhouse, Lever, Workable, or Ashby) outside the built-in job portals.
- **Host Permissions** (`https://generativelanguage.googleapis.com/*`, `https://gmail.googleapis.com/*`, `https://www.googleapis.com/*`, `https://oauth2.googleapis.com/*`): Enables direct, client-to-API communication with Google Gemini, Google Drive, Gmail, and Google OAuth token revocation endpoints.

---

## 5. No Remote Code Execution
Job Seek Assistant strictly adheres to Manifest V3 security standards. The extension **does not use, fetch, or execute any remote code** (`eval()`, `new Function()`, inline script handlers, or remote CDNs). All logic, dependencies (such as Vue and PDF parsing engines), and assets are packaged and verified locally within the extension bundle.

---

## 6. User Choices & Data Control
- You can clear all local and session data—and revoke your active Google session—at any time via **Reset Seluruh Penyimpanan Lokal** in the **Pengaturan** (Settings) tab or by uninstalling the extension.
- Optional per-site host permissions granted for custom career pages can be revoked anytime in your browser's extension settings (`Site access`).
- Google OAuth access (including `drive.appdata` sync) can be disconnected or revoked at any time directly in the extension or via your Google Account Permissions page, and hidden application data can be deleted anytime via Google Drive Settings → Manage Apps.

---

## 7. Contact & Source Code
Job Seek Assistant is an open-source project. You can inspect the source code, review permissions, or report issues on GitHub:
- **Repository**: [https://github.com/IlhamFatahillahR27/job-seek-assistant](https://github.com/IlhamFatahillahR27/job-seek-assistant)
