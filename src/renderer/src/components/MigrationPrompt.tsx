import { useState } from 'react'
import { motion } from 'framer-motion'
import { KeyRound, Loader2 } from 'lucide-react'
import type { PublicSettings } from '@shared/types'
import { cleanErr } from '../lib'

/**
 * One-time prompt after upgrading from a Forge version without API profiles: the saved key was
 * imported automatically (no need to paste it again); it only needs a name.
 */
export function MigrationPrompt({ settings, onDone }: { settings: PublicSettings; onDone(s: PublicSettings): void }) {
  const profile = settings.profiles.find((p) => p.id === settings.migration.profileId)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const finish = async (value: string | null): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      onDone(await window.forge.completeMigration(value))
    } catch (e) {
      setError(cleanErr(e))
      setBusy(false)
    }
  }
  return (
    <div className="modal-backdrop">
      <motion.div className="modal migration-modal" data-testid="migration-prompt" initial={{ opacity: 0, y: 16, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }}>
        <div className="modal-head">
          <h2>
            <KeyRound size={16} style={{ verticalAlign: -2 }} /> Name your API key
          </h2>
        </div>
        <div className="modal-body">
          <p style={{ margin: 0 }}>We noticed you already have a saved API key from an older version of Forge, but it doesn't have a name yet. What would you like to name it?</p>
          <div className="muted" style={{ fontSize: 12.5 }}>
            {profile?.keyHint ? (
              <>
                Key <code>{profile.keyHint}</code> stays encrypted exactly where it was, and all your sessions, settings and usage history are kept. You don't need to enter it again.
              </>
            ) : (
              'Your key, sessions, settings and usage history are kept. You do not need to enter the key again.'
            )}
          </div>
          <input
            className="input"
            autoFocus
            maxLength={60}
            placeholder='e.g. "Voidcraft" or "Personal"'
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && name.trim() && void finish(name.trim())}
          />
          {error && <div className="test-result err">{error}</div>}
          <div className="input-row" style={{ justifyContent: 'flex-end' }}>
            <button className="btn" disabled={busy} onClick={() => void finish(null)} title='Keep it as "Imported API Key"; you can rename it in Settings → API profiles'>
              Skip for now
            </button>
            <button className="btn primary" disabled={busy || !name.trim()} onClick={() => void finish(name.trim())}>
              {busy ? <Loader2 size={14} className="spin" /> : null} Save name
            </button>
          </div>
        </div>
      </motion.div>
    </div>
  )
}
