/**
 * Chrome Message Passing Contracts
 * Strictly typed message definitions for active cross-context messaging.
 */

import type { JobDetails } from './job'
import type { SendEmailPayload, EmailDispatchResult } from './email'

export type ExtensionMessage =
  | { type: 'SCRAPE_JOB_PAGE' }
  | { type: 'SCRAPE_JOB_SUCCESS'; payload: JobDetails }
  | { type: 'SEND_GMAIL_REQUEST'; payload: SendEmailPayload }
  | { type: 'SEND_GMAIL_SUCCESS'; payload: EmailDispatchResult }
  | { type: 'API_ERROR'; error: string }
