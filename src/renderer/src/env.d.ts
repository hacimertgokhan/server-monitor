/// <reference types="vite/client" />

interface Window {
  /** Only in the approval window. */
  approval?: import('@shared/types').ApprovalApi
}
