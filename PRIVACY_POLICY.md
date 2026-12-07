# Privacy Policy for Job Seek Assistant

**Last Updated**: December 2026

## 1. Overview
**Job Seek Assistant** is a client-side open-source browser extension (Manifest V3) designed to help job seekers analyze job postings, evaluate qualification matches against candidate CVs, generate personalized job application emails, and track applied jobs with the Job Seek Assistant Web Dashboard. 

Your privacy is of utmost importance. This policy outlines how information is handled within the extension.

---

## 2. Local Storage & Data Privacy
- **Local Storage First**: All candidate CV data, parsed skills, extracted job vacancies, match analysis histories, user settings, email drafts, local application index cache (`job_seek_applied_index_cache`), offline sync queue (`job_seek_applied_sync_queue`), and sync status metadata (`job_seek_applied_last_sync`) are stored locally on your device using Chrome's local storage API (`chrome.storage.local`).
- **Zero-External-Database / No Tracking**: We do not maintain external servers, third-party databases, or analytics services to track, harvest, store, or sell your personal data. When you enable Google Workspace sync, your application history is stored exclusively in your own private Google Drive hidden application data folder (`appDataFolder`).

---

## 3. External Services and APIs
The extension communicates directly with official Google APIs using the credentials provided or authorized by you:
1. **Google Gemini API**:
   - Transmits job descriptions and candidate CV text solely for matching analysis and email draft generation.
   - Operates in adherence to Google AI Studio Terms of Service and data privacy guidelines.
2. **Google Drive API v3**:
   - **`drive.readonly`**: Accesses only the CV documents (PDF or Google Docs) explicitly selected by the user to extract text for analysis and prepare resume attachments.
   - **`drive.appdata`**: Reads and writes application tracking history files (`jsa-summary-index.v1.json` and `jsa-applications-YYYY.v1.json`)—including job snapshots, optional AI match analysis results (when you run analysis before marking Applied), and email dispatch metadata—exclusively within the hidden `appDataFolder` of your personal Google Drive so it can synchronize seamlessly with the Web Dashboard without any external database.
3. **Google Gmail API v1**:
   - Accesses draft creation (`users.me.drafts.create`) and direct sending (`users.me.messages.send`) endpoints only upon user action (clicking "Simpan ke Draft" or "Kirim Email Langsung").

---

## 4. Permissions & Host Justification
- `sidePanel`: Renders the assistant interface in the browser side panel beside the active job listing.
- `storage`: Preserves application settings, API keys, and CV cache locally on your machine (`chrome.storage.local`).
- `activeTab`: Extracts job title, company name, requirements, and recruiter emails from the currently active tab only when you initiate the extraction action.
- `scripting`: Executes content scripts safely to read job posting DOM structures on demand without persistent background monitoring.
- `identity`: Facilitates secure Google OAuth 2.0 authentication for Google Drive and Gmail integrations.
- **Host Permissions** (`https://generativelanguage.googleapis.com/*`, `https://gmail.googleapis.com/*`, `https://www.googleapis.com/*`): Enables direct, client-to-API communication with Google Gemini for AI analysis, Google Drive for CV importing, and Gmail for draft/email dispatch.

---

## 5. No Remote Code Execution
Job Seek Assistant strictly adheres to Manifest V3 security standards. The extension **does not use, fetch, or execute any remote code** (`eval()`, external script tags, or remote CDNs). All logic, dependencies (such as Vue and PDF parsing engines), and assets are packaged and verified locally within the extension bundle.

---

## 6. User Choices & Data Control
- You can clear all local cached data at any time through the **Pengaturan** (Settings) tab in the side panel or by uninstalling the extension.
- Google OAuth access (including `drive.appdata` sync) can be disconnected or revoked at any time directly in the extension or via your Google Account Permissions page, and hidden application data can be deleted anytime via Google Drive Settings → Manage Apps.

---

## 7. Contact & Source Code
Job Seek Assistant is an open-source project. You can inspect the source code, review permissions, or report issues on GitHub:
- **Repository**: [https://github.com/IlhamFatahillahR27/job-seek-assistant](https://github.com/IlhamFatahillahR27/job-seek-assistant)
