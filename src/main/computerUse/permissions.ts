import { z } from 'zod'
import type { ComputerUsePermissions, MacPermissionKind } from '@shared/types'

const state = z.enum(['granted', 'denied', 'not_determined', 'restricted', 'not_required'])
const permissions = z.object({
  owner: z.string().max(4096),
  accessibility: state,
  screen: state,
  automation: z.object({ excel: state, word: state, powerpoint: state, systemEvents: state }),
  applications: z.object({ excel: z.boolean(), word: z.boolean(), powerpoint: z.boolean() }).optional()
})

export function parseMacPermissions(value: unknown): ComputerUsePermissions {
  return permissions.parse(value)
}

/** Only these fixed System Settings destinations can be opened by the renderer. */
export function permissionSettingsUrl(kind: MacPermissionKind): string {
  const pane = kind === 'screen' ? 'Privacy_ScreenCapture' : kind === 'accessibility' ? 'Privacy_Accessibility' : 'Privacy_Automation'
  return `x-apple.systempreferences:com.apple.preference.security?${pane}`
}
