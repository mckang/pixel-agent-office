/// <reference types="vite/client" />
import type { PixelOfficeApi } from '../shared/types'

declare global {
  interface Window {
    /** Exposed by src/preload/index.ts via contextBridge. */
    readonly pixelOffice: PixelOfficeApi
  }
}
