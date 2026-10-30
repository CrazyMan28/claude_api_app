import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Capacitor, registerPlugin } from '@capacitor/core'
import { App as CapApp } from '@capacitor/app'
import { Device } from '@capacitor/device'
import { Preferences } from '@capacitor/preferences'
import { SplashScreen } from '@capacitor/splash-screen'
import { StatusBar, Style } from '@capacitor/status-bar'
import type { MobileBridge } from '@shared/types'
import { App } from './App'
import { PairScreen } from './remote/PairScreen'
import { createRemoteForge, type Pairing } from './remote/client'
import './styles.css'

const KEY = 'forge.pairing'
const ASKED = 'forge.notifyAsked'

/** Native background notification service (mobile/android/.../ForgeNotifyPlugin.java). */
interface ForgeNotifyPlugin {
  start(o: { base: string; token: string }): Promise<void>
  stop(): Promise<void>
  status(): Promise<{ permission: 'granted' | 'denied' | 'prompt'; running: boolean; configured: boolean; lastError: string | null; lastPollAt: number; batteryOptimized: boolean }>
  requestNotificationPermission(): Promise<{ permission: 'granted' | 'denied' | 'prompt' }>
}
const ForgeNotify = registerPlugin<ForgeNotifyPlugin>('ForgeNotify')
const native = Capacitor.isNativePlatform()

/** forge://question?s=<session>&q=<question> (from a notification tap) */
function parseTarget(url: string): { sessionId: string; questionId?: string } | null {
  if (!/^forge:\/\/question\?/i.test(url)) return null
  const q = new URLSearchParams(url.slice(url.indexOf('?') + 1))
  const s = q.get('s')
  if (!s || !/^[0-9a-f-]{36}$/.test(s)) return null
  return { sessionId: s, questionId: q.get('q') ?? undefined }
}

const targetListeners = new Set<(t: { sessionId: string; questionId?: string }) => void>()
let pendingTarget: { sessionId: string; questionId?: string } | null = null
function emitTarget(t: { sessionId: string; questionId?: string }): void {
  if (!targetListeners.size) pendingTarget = t
  for (const cb of targetListeners) cb(t)
}

function makeBridge(p: Pairing): Pick<MobileBridge, 'notifications' | 'onOpenTarget'> {
  return {
    onOpenTarget: (cb) => {
      targetListeners.add(cb)
      if (pendingTarget) {
        const t = pendingTarget
        pendingTarget = null
        setTimeout(() => cb(t), 0)
      }
      return () => targetListeners.delete(cb)
    },
    ...(native
      ? {
          notifications: {
            async status() {
              try {
                const s = await ForgeNotify.status()
                const detail =
                  s.permission !== 'granted'
                    ? 'Notifications are off, so questions from Claude only appear while Forge is open.'
                    : !s.running
                      ? 'Notifications are allowed but the background connection is not running.'
                      : s.lastError
                        ? `Background connection is on, but: ${s.lastError}`
                        : `Background connection to your PC is on.${s.batteryOptimized ? ' Battery optimization may delay notifications; allow Forge to run unrestricted in Android settings for instant delivery.' : ''}`
                return { permission: s.permission, background: s.running, detail }
              } catch {
                return { permission: 'unavailable' as const, background: false, detail: 'Background notifications are not available in this build.' }
              }
            },
            async enable() {
              const r = await ForgeNotify.requestNotificationPermission()
              if (r.permission === 'granted') await ForgeNotify.start({ base: p.base, token: p.token })
            }
          }
        }
      : {})
  }
}

async function loadPairing(): Promise<Pairing | null> {
  const { value } = await Preferences.get({ key: KEY })
  if (!value) return null
  try {
    const p = JSON.parse(value) as Pairing
    return p.base && p.token ? p : null
  } catch {
    return null
  }
}

function Root({ initial, deviceName }: { initial: Pairing | null; deviceName: string }) {
  const [pairing, setPairing] = useState<Pairing | null>(initial)
  const [ready, setReady] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [link, setLink] = useState<string | null>(null)

  // forge://pair links opened from the phone's camera app land here; forge://question from notifications
  useEffect(() => {
    if (!native) return
    const h = CapApp.addListener('appUrlOpen', ({ url }) => {
      if (url.startsWith('forge://pair')) setLink(url)
      const t = parseTarget(url)
      if (t) emitTarget(t)
    })
    return () => void h.then((x) => x.remove())
  }, [])

  useEffect(() => {
    if (!pairing) {
      setReady(false)
      return
    }
    const forget = async (): Promise<void> => {
      await Preferences.remove({ key: KEY })
      if (native) await ForgeNotify.stop().catch(() => undefined)
      setPairing(null)
    }
    const api = createRemoteForge(pairing, {
      onUnauthorized: () => {
        setNotice('This phone was removed in Forge on the PC. Pair it again.')
        void forget()
      },
      unpair: async () => {
        setNotice(null)
        await forget()
      },
      bridge: makeBridge(pairing)
    })
    window.forge = api
    setReady(true)
    // background notifications: ask once after pairing, then keep the service running
    if (native) {
      void (async () => {
        const asked = (await Preferences.get({ key: ASKED })).value === '1'
        const st = await ForgeNotify.status().catch(() => null)
        if (!st) return
        if (st.permission === 'granted') await ForgeNotify.start({ base: pairing.base, token: pairing.token })
        else if (!asked) {
          await Preferences.set({ key: ASKED, value: '1' })
          const r = await ForgeNotify.requestNotificationPermission()
          if (r.permission === 'granted') await ForgeNotify.start({ base: pairing.base, token: pairing.token })
        }
      })().catch(() => undefined)
    }
    return () => api.close()
  }, [pairing])

  if (!pairing || !ready) {
    return (
      <PairScreen
        key={link ?? 'scan'}
        deviceName={deviceName}
        initialLink={link}
        notice={notice}
        onPaired={(p) => {
          setNotice(null)
          setLink(null)
          void Preferences.set({ key: KEY, value: JSON.stringify(p) })
          setPairing(p)
        }}
      />
    )
  }
  // a new pairing gets a fresh App (fresh state, new connection)
  return <App key={pairing.token} />
}

void (async () => {
  if (native) {
    void StatusBar.setStyle({ style: Style.Dark }).catch(() => {})
    void StatusBar.setBackgroundColor({ color: '#06070c' }).catch(() => {})
    // cold start from a notification tap
    const launch = await CapApp.getLaunchUrl().catch(() => undefined)
    const t = launch?.url ? parseTarget(launch.url) : null
    if (t) pendingTarget = t
  }
  const [initial, info] = await Promise.all([loadPairing(), Device.getInfo().catch(() => null)])
  const deviceName = info ? [info.manufacturer, info.model].filter(Boolean).join(' ').trim() || 'Android phone' : 'Android phone'
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <Root initial={initial} deviceName={deviceName} />
    </StrictMode>
  )
  void SplashScreen.hide().catch(() => {})
})()
