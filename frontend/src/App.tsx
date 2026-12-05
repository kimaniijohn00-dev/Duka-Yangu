import { useCallback, useEffect, useRef, useState } from 'react'
import {
  confirmEntry,
  fetchLedger,
  fetchMe,
  isUnauthorized,
  logout,
  postEntry,
  postTranscription,
  type Session,
} from './api'
import AuthScreen, { type AuthMode } from './Auth'
import Credit from './Credit'
import { formatKES } from './format'
import LenderPassport from './LenderPassport'
import Passport from './Passport'
import { STR } from './strings'
import type { Entry, EntryType } from './types'
import { VOICE_MAX_SECONDS, VoiceRecorder } from './voice'
import './styles.css'

/** Lender links live at /p/<token>: no tab bar, no shopkeeper UI. */
function lenderTokenFromPath(): string | null {
  const match = window.location.pathname.match(/^\/p\/([^/]+)\/?$/)
  return match ? decodeURIComponent(match[1]) : null
}

const TYPE_LABELS: Record<EntryType, string> = STR.entries.types

function formatQuantity(quantity: number): string {
  return Number.isInteger(quantity) ? String(quantity) : String(quantity)
}

/** Plain-language read-back of what Spark understood. */
function readBackSentence(
  type: EntryType,
  item: string,
  quantity: number,
  unit: string,
  amountKes: number,
  counterparty: string | null,
): string {
  const what = `${formatQuantity(quantity)} ${unit} ${item}`.trim()
  const money = formatKES(amountKes)
  const r = STR.entries.readback
  switch (type) {
    case 'sale':
      return `${r.sold} ${what}, ${money}`
    case 'purchase':
      return `${r.bought}: ${what}, ${money}`
    case 'expense':
      return `${r.spent} ${what}, ${money}`
    case 'credit_given':
      return counterparty
        ? `${r.creditGiven} ${counterparty}: ${what}, ${money} (${r.toBePaidLater})`
        : `${r.creditGivenNoName}: ${what}, ${money} (${r.toBePaidLater})`
    case 'credit_received':
      return counterparty
        ? `${r.creditReceived} ${counterparty}: ${money} ${r.forWord} ${what}`
        : `${r.creditReceivedNoName}: ${money} ${r.forWord} ${what}`
  }
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-KE', { hour: '2-digit', minute: '2-digit' })
}

function formatTodayDate(): string {
  return new Date().toLocaleDateString('en-KE', { weekday: 'long', day: 'numeric', month: 'long' })
}

function isToday(iso: string): boolean {
  const d = new Date(iso)
  const now = new Date()
  return (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  )
}

function formatVoiceTime(totalSeconds: number): string {
  const capped = Math.min(totalSeconds, VOICE_MAX_SECONDS)
  const minutes = Math.floor(capped / 60)
  const seconds = capped % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString('en-KE', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/** Group ledger rows under "Today", "Yesterday", or a plain date. */
function dayLabel(iso: string): string {
  const d = new Date(iso)
  const now = new Date()
  const startOf = (x: Date): number =>
    new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diffDays = Math.round(
    (startOf(now) - startOf(d)) / (24 * 60 * 60 * 1000),
  )
  if (diffDays <= 0) return STR.entries.dayToday
  if (diffDays === 1) return STR.entries.dayYesterday
  return d.toLocaleDateString('en-KE', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  })
}

function dayKey(iso: string): string {
  const d = new Date(iso)
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

/** True while the browser thinks it is online; false shows the banner. */
function useOnline(): boolean {
  const [online, setOnline] = useState(
    () => (typeof navigator === 'undefined' ? true : navigator.onLine),
  )
  useEffect(() => {
    const goOnline = (): void => setOnline(true)
    const goOffline = (): void => setOnline(false)
    window.addEventListener('online', goOnline)
    window.addEventListener('offline', goOffline)
    return () => {
      window.removeEventListener('online', goOnline)
      window.removeEventListener('offline', goOffline)
    }
  }, [])
  return online
}

type NavTab = 'today' | 'customers' | 'credit' | 'more'

function useSlowConnection(): boolean {
  const [slow, setSlow] = useState<boolean>(() => {
    const c = (navigator as Navigator & { connection?: { effectiveType?: string } }).connection
    return c?.effectiveType === 'slow-2g' || c?.effectiveType === '2g'
  })
  useEffect(() => {
    const nav = navigator as Navigator & { connection?: { effectiveType?: string; addEventListener?: (t: string, f: () => void) => void; removeEventListener?: (t: string, f: () => void) => void } }
    const conn = nav.connection
    if (!conn?.addEventListener) return
    const update = (): void => setSlow(conn.effectiveType === 'slow-2g' || conn.effectiveType === '2g')
    conn.addEventListener('change', update)
    return () => conn.removeEventListener?.('change', update)
  }, [])
  return slow
}

function TimelineRow({ entry }: { entry: Entry }): JSX.Element {
  return (
    <li className="timeline-row">
      <span className={`badge badge-${entry.type}`}>{TYPE_LABELS[entry.type]}</span>
      <div className="ledger-details">
        <span className="ledger-item">{formatQuantity(entry.quantity)} {entry.unit} {entry.item}</span>
        <span className="ledger-meta">{formatTime(entry.occurred_at)}</span>
      </div>
      <strong className="ledger-amount money">{formatKES(entry.amount_kes)}</strong>
    </li>
  )
}

/** Normalised group key: trim, collapse spaces, lower-case, drop simple punctuation. */
function customerKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase().replace(/[.'`,\-_]/g, '').replace(/\s+/g, ' ').trim()
}

interface CustomerGroup { key: string; name: string; given: number; received: number; last: string; entries: Entry[] }

function CustomersList({ ledger, onSpeak }: { ledger: Entry[]; onSpeak: () => void }): JSX.Element {
  const [selected, setSelected] = useState<string | null>(null)
  const map = new Map<string, CustomerGroup>()
  for (const e of ledger) {
    if (!e.counterparty) continue
    if (e.type !== 'credit_given' && e.type !== 'credit_received') continue
    const key = customerKey(e.counterparty)
    if (!key) continue
    const cur = map.get(key) ?? { key, name: e.counterparty.trim().replace(/\s+/g, ' '), given: 0, received: 0, last: e.occurred_at, entries: [] }
    if (e.type === 'credit_given') cur.given += Math.round(e.amount_kes)
    else cur.received += Math.round(e.amount_kes)
    if (e.occurred_at > cur.last) cur.last = e.occurred_at
    cur.entries.push(e)
    map.set(key, cur)
  }
  const rows = [...map.values()].sort((a, b) => Math.max(0, b.given - b.received) - Math.max(0, a.given - a.received))
  const totalOwed = rows.reduce((sum, c) => sum + Math.max(0, c.given - c.received), 0)

  if (rows.length === 0) {
    return (
      <div className="empty-state">
        <p>{STR.customers.empty}</p>
        <button type="button" className="btn primary" onClick={onSpeak}>{STR.customers.emptyAction}</button>
      </div>
    )
  }

  const active = selected ? map.get(selected) : undefined
  if (active) {
    const timeline = [...active.entries].sort((a, b) => (a.occurred_at < b.occurred_at ? 1 : -1))
    return (
      <div>
        <button type="button" className="btn linklike" onClick={() => setSelected(null)}>{STR.customers.back}</button>
        <h3 className="customer-name">{active.name}</h3>
        <p className="customer-meta">{STR.customers.stillToPay}: <span className="money">{formatKES(Math.max(0, active.given - active.received))}</span></p>
        <h4>{STR.customers.timelineTitle}</h4>
        <ul className="timeline-list">
          {timeline.map((e) => (
            <li key={e.id} className="timeline-row">
              <span className={`badge badge-${e.type}`}>{TYPE_LABELS[e.type]}</span>
              <div className="ledger-details">
                <span className="ledger-item">{formatQuantity(e.quantity)} {e.unit} {e.item}</span>
                <span className="ledger-meta">{formatWhen(e.occurred_at)}</span>
              </div>
              <strong className="ledger-amount money">{formatKES(e.amount_kes)}</strong>
            </li>
          ))}
        </ul>
        <p className="disclaimer">{STR.credit.disclaimerFallback}</p>
      </div>
    )
  }

  return (
    <>
      <p className="owed-summary">{STR.customers.owedToYou}: <strong className="money">{formatKES(totalOwed)}</strong></p>
      <p className="hint">{STR.customers.tapHint}</p>
      <ul className="customer-list">
        {rows.map((c) => (
          <li key={c.key}>
            <button type="button" className="customer-main" onClick={() => setSelected(c.key)} aria-label={`${c.name}, ${STR.customers.stillToPay} ${formatKES(Math.max(0, c.given - c.received))}`}>
              <strong className="customer-name">{c.name}</strong>
              <span className="customer-meta">{STR.customers.given}: <span className="money">{formatKES(c.given)}</span></span>
              <span className="customer-meta">{STR.customers.received}: <span className="money">{formatKES(c.received)}</span></span>
              <span className="customer-meta">{STR.customers.stillToPay}: <span className="money">{formatKES(Math.max(0, c.given - c.received))}</span></span>
              <span className="customer-meta">{STR.customers.lastSeen} {formatWhen(c.last)}</span>
            </button>
          </li>
        ))}
      </ul>
      <p className="disclaimer">{STR.credit.disclaimerFallback}</p>
    </>
  )
}

/** Ledger rows grouped under Today / Yesterday / date headings. */
function LedgerGroups({ ledger }: { ledger: Entry[] }): JSX.Element {
  const groups = new Map<string, Entry[]>()
  for (const entry of ledger) {
    const key = dayKey(entry.occurred_at)
    const list = groups.get(key)
    if (list) list.push(entry)
    else groups.set(key, [entry])
  }
  return (
    <>
      {[...groups.values()].map((rows) => (
        <div className="day-group" key={dayKey(rows[0].occurred_at)}>
          <h3>{dayLabel(rows[0].occurred_at)}</h3>
          <ul className="ledger-list">
            {rows.map((entry) => (
              <li key={entry.id} className="ledger-row">
                <div className="ledger-left">
                  <span className={`badge badge-${entry.type}`}>
                    {TYPE_LABELS[entry.type]}
                  </span>
                  <div className="ledger-details">
                    <span className="ledger-item">
                      {formatQuantity(entry.quantity)} {entry.unit} {entry.item}
                    </span>
                    <span className="ledger-meta">{formatWhen(entry.occurred_at)}</span>
                  </div>
                </div>
                <strong className="ledger-amount">{formatKES(entry.amount_kes)}</strong>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </>
  )
}

function MicIcon(): JSX.Element {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
      <rect x="7" y="1.5" width="6" height="10" rx="3" fill="currentColor" />
      <path
        d="M4 9.5a6 6 0 0 0 12 0"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
      <line
        x1="10"
        y1="15.5"
        x2="10"
        y2="18.5"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  )
}

function TabIcon({ kind }: { kind: 'today' | 'customers' | 'credit' | 'more' | 'passport' }): JSX.Element {
  if (kind === 'customers') {
    return (
      <svg className="tab-icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="7" cy="6" r="2.6" fill="currentColor" /><circle cx="14" cy="7" r="2.1" fill="currentColor" /><path d="M2.5 16.5c.6-3 2.4-4.5 4.5-4.5s3.9 1.5 4.5 4.5M11.5 12.6c2 .2 3.4 1.5 4 3.9" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
    )
  }
  if (kind === 'more') {
    return (
      <svg className="tab-icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="4" cy="10" r="1.7" fill="currentColor" /><circle cx="10" cy="10" r="1.7" fill="currentColor" /><circle cx="16" cy="10" r="1.7" fill="currentColor" /></svg>
    )
  }
  if (kind === 'today') {
    return (
      <svg className="tab-icon" viewBox="0 0 20 20" aria-hidden="true">
        <path
          d="M4 5.5h12M4 10h12M4 14.5h7"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
    )
  }
  if (kind === 'credit') {
    return (
      <svg className="tab-icon" viewBox="0 0 20 20" aria-hidden="true">
        <path
          d="M3.5 14.5a7 7 0 0 1 13 0"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        <path
          d="M10 14.5l3.5-4.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        <circle cx="10" cy="14.5" r="1.2" fill="currentColor" />
      </svg>
    )
  }
  return (
    <svg className="tab-icon" viewBox="0 0 20 20" aria-hidden="true">
      <rect
        x="3"
        y="5.5"
        width="14"
        height="9"
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
      />
      <circle cx="7.5" cy="10" r="1.6" fill="currentColor" />
      <path
        d="M11.5 8.5H16M11.5 11.5H16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  )
}

export default function App(): JSX.Element {
  const online = useOnline()
  const slow = useSlowConnection()
  const [tab, setTab] = useState<NavTab>('today')
  const [moreView, setMoreView] = useState<'menu' | 'passport'>('menu')
  const [showType, setShowType] = useState(false)
  const [savedNote, setSavedNote] = useState(false)
  const [showGuide, setShowGuide] = useState(false)
  const [guideStep, setGuideStep] = useState(0)
  const [moneyHintSeen, setMoneyHintSeen] = useState(false)
  // Theme lives only in memory and always starts light: the header toggle
  // is the only way to get the dark theme. Nothing is stored anywhere.
  const [theme, setTheme] = useState<'light' | 'dark'>('light')
  const lenderToken = lenderTokenFromPath()
  // Session profile only (shop name for the header): the session token
  // itself lives in the HttpOnly cookie and never touches JS state.
  const [me, setMe] = useState<Session | null>(null)
  const [authChecked, setAuthChecked] = useState(false)
  const [authNotice, setAuthNotice] = useState<string | null>(null)
  const [authMode, setAuthMode] = useState<AuthMode>('login')
  useEffect(() => {
    let live = true
    fetchMe()
      .then((session) => {
        if (live) setMe(session)
      })
      .catch(() => {
        if (live) setMe(null)
      })
      .finally(() => {
        if (live) setAuthChecked(true)
      })
    return () => {
      live = false
    }
  }, [])

  // <html data-theme> is the single source of truth for every colour token.
  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  if (lenderToken) {
    return (
      <main className="app app-lender">
        <LenderPassport token={lenderToken} />
      </main>
    )
  }
  const [text, setText] = useState('')
  const [entryLoading, setEntryLoading] = useState(false)
  const [entryError, setEntryError] = useState<string | null>(null)
  const entryBoxRef = useRef<HTMLTextAreaElement | null>(null)

  // Voice entry: idle -> recording -> working (transcribing) -> idle.
  // The transcript lands in the textarea for review; nothing auto-saves.
  const [voice, setVoice] = useState<'idle' | 'recording' | 'working'>('idle')
  const [voiceSecs, setVoiceSecs] = useState(0)
  const [voiceError, setVoiceError] = useState<string | null>(null)
  const recorderRef = useRef<VoiceRecorder | null>(null)
  const timerRef = useRef<number | null>(null)

  function stopVoiceTimer(): void {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current)
      timerRef.current = null
    }
  }

  // Release the mic if the screen unmounts mid-recording.
  useEffect(() => {
    return () => {
      recorderRef.current?.cancel()
      recorderRef.current = null
      if (timerRef.current !== null) {
        window.clearInterval(timerRef.current)
      }
    }
  }, [])

  /** Drop every in-memory shop detail and show the login screen. */
  function clearShopData(notice: string | null): void {
    recorderRef.current?.cancel()
    recorderRef.current = null
    stopVoiceTimer()
    setText('')
    setDraft(null)
    setEditing(false)
    clearEditErrors()
    setConfirmError(null)
    setConfirmLoading(false)
    setEntryLoading(false)
    setEntryError(null)
    setVoice('idle')
    setVoiceSecs(0)
    setVoiceError(null)
    setLedger([])
    setLedgerError(null)
    setLedgerLoading(false)
    setMe(null)
    setAuthNotice(notice)
    setShowType(false)
    setSavedNote(false)
    setShowGuide(false)
    setMoreView('menu')
    setTab('credit')
  }

  function handleUnauthorized(): void {
    clearShopData(STR.app.sessionExpired)
  }

  function handleLoggedIn(session: Session, registered = false): void {
    setMe(session)
    setAuthNotice(null)
    setTab('today')
    if (registered) {
      setGuideStep(0)
      setShowGuide(true)
    }
  }

  function closeGuide(): void {
    setShowGuide(false)
    setTab('today')
  }

  async function handleLogout(): Promise<void> {
    try {
      await logout()
    } catch {
      // Server revocation is best-effort; local state clears regardless.
    }
    clearShopData(null)
  }

  async function stopVoice(): Promise<void> {
    const recorder = recorderRef.current
    recorderRef.current = null
    stopVoiceTimer()
    if (!recorder) {
      setVoice('idle')
      return
    }
    setVoice('working')
    setVoiceError(null)
    try {
      const clip = await recorder.stop()
      setText(await postTranscription(clip.blob))
      setShowType(true)
      entryBoxRef.current?.focus()
    } catch (err) {
      if (isUnauthorized(err)) {
        handleUnauthorized()
        return
      }
      setVoiceError(err instanceof Error ? err.message : STR.entries.voiceFail)
    } finally {
      setVoice('idle')
      setVoiceSecs(0)
    }
  }

  async function handleMic(): Promise<void> {
    if (voice === 'recording') {
      await stopVoice()
      return
    }
    if (voice !== 'idle') return
    const recorder = new VoiceRecorder(VOICE_MAX_SECONDS)
    recorderRef.current = recorder
    setVoiceError(null)
    try {
      await recorder.start()
    } catch (err) {
      recorderRef.current = null
      setVoiceError(err instanceof Error ? err.message : STR.entries.micFail)
      return
    }
    const startedAt = Date.now()
    setVoiceSecs(0)
    setVoice('recording')
    timerRef.current = window.setInterval(() => {
      setVoiceSecs(Math.floor((Date.now() - startedAt) / 1000))
    }, 250)
  }

  // Draft from POST /api/entry. Nothing reaches the ledger until confirm.
  const [draft, setDraft] = useState<Entry | null>(null)

  const [editing, setEditing] = useState(false)
  const [editItem, setEditItem] = useState('')
  const [editQuantity, setEditQuantity] = useState('')
  const [editAmount, setEditAmount] = useState('')
  const [editItemError, setEditItemError] = useState<string | null>(null)
  const [editQuantityError, setEditQuantityError] = useState<string | null>(null)
  const [editAmountError, setEditAmountError] = useState<string | null>(null)

  function clearEditErrors(): void {
    setEditItemError(null)
    setEditQuantityError(null)
    setEditAmountError(null)
  }

  const [confirmLoading, setConfirmLoading] = useState(false)
  const [confirmError, setConfirmError] = useState<string | null>(null)

  const [ledger, setLedger] = useState<Entry[]>([])
  const [ledgerLoading, setLedgerLoading] = useState(true)
  const [ledgerError, setLedgerError] = useState<string | null>(null)

  const loadLedger = useCallback(async () => {
    setLedgerLoading(true)
    setLedgerError(null)
    try {
      setLedger(await fetchLedger())
    } catch (err) {
      if (isUnauthorized(err)) {
        handleUnauthorized()
        return
      }
      setLedgerError(
        err instanceof Error ? err.message : STR.entries.ledgerFail,
      )
    } finally {
      setLedgerLoading(false)
    }
  }, [])

  useEffect(() => {
    // Logged-in only: anonymous visitors have no ledger, and firing this
    // while logged out would mistake "never logged in" for expiry.
    if (me) {
      void loadLedger()
    }
  }, [loadLedger, me])

  async function handleAdd(): Promise<void> {
    if (!text.trim()) {
      setEntryError(STR.entries.typeFirst)
      return
    }
    setEntryLoading(true)
    setEntryError(null)
    try {
      const entry = await postEntry(text.trim())
      setDraft(entry)
      setEditing(false)
      clearEditErrors()
      setConfirmError(null)
    } catch (err) {
      if (isUnauthorized(err)) {
        handleUnauthorized()
        return
      }
      setEntryError(err instanceof Error ? err.message : STR.entries.genericFail)
    } finally {
      setEntryLoading(false)
    }
  }

  function startEdit(): void {
    if (!draft) return
    setEditItem(draft.item)
    setEditQuantity(String(draft.quantity))
    setEditAmount(String(Math.round(draft.amount_kes)))
    clearEditErrors()
    setEditing(true)
  }

  function handleCancel(): void {
    // The draft stays unconfirmed in the backend, so it never appears
    // in the ledger. We just drop it from this screen.
    setDraft(null)
    setEditing(false)
    clearEditErrors()
    setConfirmError(null)
  }

  async function handleConfirm(): Promise<void> {
    if (!draft) return
    let item = draft.item
    let quantity = draft.quantity
    let amountKes = Math.round(draft.amount_kes)
    if (editing) {
      // Validate before sending: no request goes out while a field is invalid.
      let valid = true
      item = editItem.trim()
      if (!item) {
        setEditItemError(STR.entries.itemRequired)
        valid = false
      } else {
        setEditItemError(null)
      }
      const quantityRaw = editQuantity.trim()
      quantity = Number(quantityRaw)
      if (
        quantityRaw === '' ||
        !Number.isFinite(quantity) ||
        quantity <= 0
      ) {
        setEditQuantityError(STR.entries.quantityInvalid)
        valid = false
      } else {
        setEditQuantityError(null)
      }
      const amountRaw = editAmount.trim()
      if (!/^\d+$/.test(amountRaw)) {
        setEditAmountError(STR.entries.amountInvalid)
        valid = false
      } else {
        amountKes = Number(amountRaw)
        if (amountKes < 1) {
          setEditAmountError(STR.entries.amountInvalid)
          valid = false
        } else {
          setEditAmountError(null)
        }
      }
      if (!valid) {
        return
      }
    }
    setConfirmLoading(true)
    setConfirmError(null)
    try {
      await confirmEntry(draft.id, { item, quantity, amount_kes: amountKes })
      setDraft(null)
      setEditing(false)
      setText('')
      setShowType(false)
      setSavedNote(true)
      window.setTimeout(() => setSavedNote(false), 10000)
      await loadLedger()
    } catch (err) {
      if (isUnauthorized(err)) {
        handleUnauthorized()
        return
      }
      setConfirmError(
        err instanceof Error ? err.message : STR.entries.confirmFail,
      )
    } finally {
      setConfirmLoading(false)
    }
  }

  const shownItem = editing ? editItem || STR.entries.noItem : (draft?.item ?? '')
  const shownQuantity = editing ? Number(editQuantity) || 0 : (draft?.quantity ?? 0)
  const shownAmount = editing
    ? Math.round(Number(editAmount) || 0)
    : Math.round(draft?.amount_kes ?? 0)

  const todaySales = ledger
    .filter((e) => e.type === 'sale' && isToday(e.occurred_at))
    .reduce((sum, e) => sum + Math.round(e.amount_kes), 0)
  const todaySpent = ledger
    .filter(
      (e) => (e.type === 'expense' || e.type === 'purchase') && isToday(e.occurred_at),
    )
    .reduce((sum, e) => sum + Math.round(e.amount_kes), 0)
  const leftOver = todaySales - todaySpent
  const todayEntries = ledger.filter((e) => isToday(e.occurred_at))
  const earlierEntries = ledger.filter((e) => !isToday(e.occurred_at))

  function handleNavMic(): void {
    setTab('today')
    if (me) void handleMic()
  }

  if (!authChecked) {
    return (
      <main className="app">
        <header className="app-header">
          <div className="topbar">
            <h1 className="brand">{STR.app.name}</h1>
            <div className="account">
              <button
                type="button"
                className="theme-toggle"
                onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
                aria-pressed={theme === 'dark'}
              >
                {theme === 'dark' ? STR.app.themeLight : STR.app.themeDark}
              </button>
            </div>
          </div>
          <p className="tagline">{STR.app.tagline}</p>
        </header>
        <p className="message">{STR.common.loading}</p>
      </main>
    )
  }

  return (
    <main className="app" id="main-content" tabIndex={-1}>
      <a className="skip-link" href="#main-content">{STR.app.skip}</a>
      {showGuide && me && (
        <div className="guide-sheet" role="dialog" aria-modal="true" aria-label={guideStep === 0 ? STR.guide.title1 : guideStep === 1 ? STR.guide.title2 : STR.guide.title3}>
          <p className="step-progress-label">{STR.guide.step} {guideStep + 1} {STR.guide.of} 3</p>
          {guideStep === 0 && (<><h2 className="sheet-title">{STR.guide.title1}</h2><p className="sheet-hint">{STR.guide.body1}</p></>)}
          {guideStep === 1 && (<><h2 className="sheet-title">{STR.guide.title2}</h2><p className="sheet-hint">{STR.guide.body2}</p></>)}
          {guideStep === 2 && (
            <>
              <h2 className="sheet-title">{STR.guide.title3}</h2>
              <p className="sheet-hint">{STR.guide.body3}</p>
              <p className="guide-example">{STR.guide.example}</p>
              <button type="button" className="btn primary block sheet-stop" onClick={() => { closeGuide(); void handleMic() }}>{STR.guide.speak}</button>
              <button type="button" className="btn linklike" onClick={() => { closeGuide(); setShowType(true); setText(STR.guide.example); window.setTimeout(() => entryBoxRef.current?.focus(), 50) }}>{STR.guide.typeInstead}</button>
            </>
          )}
          <div className="row">
            {guideStep > 0 && guideStep < 2 && (<button type="button" className="btn secondary" onClick={() => setGuideStep(guideStep - 1)}>{STR.guide.back}</button>)}
            {guideStep < 2 && (<button type="button" className="btn primary" onClick={() => setGuideStep(guideStep + 1)}>{STR.guide.next}</button>)}
          </div>
          <button type="button" className="btn linklike" onClick={closeGuide}>{STR.guide.skip}</button>
        </div>
      )}
      {showGuide && me && <div className="sheet-scrim" aria-hidden="true" />}
      <header className="app-header">
        <div className="topbar">
          <h1 className="brand">{STR.app.name}</h1>
          <div className="account">
            <button
              type="button"
              className="theme-toggle"
              onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
              aria-pressed={theme === 'dark'}
            >
              {theme === 'dark' ? STR.app.themeLight : STR.app.themeDark}
            </button>
            {me ? (
              <button
                type="button"
                className="btn linklike"
                onClick={() => void handleLogout()}
              >
                {STR.app.logout}
              </button>
            ) : (
              <button
                type="button"
                className="btn linklike"
                onClick={() => {
                  setAuthMode('login')
                  setTab('today')
                }}
              >
                {STR.app.login}
              </button>
            )}
          </div>
        </div>
        {me && (
          <p className="shop-line">
            {STR.app.loggedInAs}: {me.shop_name}
          </p>
        )}
        <p className="tagline">{STR.app.tagline}</p>
      </header>

      {!online && (
        <p className="offline-banner" role="status">
          {STR.app.offline}
        </p>
      )}
      {online && slow && (
        <p className="offline-banner slow-banner" role="status">
          {STR.app.slow}
        </p>
      )}

      <nav className="tabs" aria-label={STR.app.sectionsLabel}>
        <button type="button" className={tab === 'today' ? 'tab active' : 'tab'} aria-current={tab === 'today' ? 'page' : undefined} onClick={() => setTab('today')}>
          <TabIcon kind="today" /><span>{STR.app.tabs.today}</span>
        </button>
        <button type="button" className={tab === 'customers' ? 'tab active' : 'tab'} aria-current={tab === 'customers' ? 'page' : undefined} onClick={() => setTab('customers')}>
          <TabIcon kind="customers" /><span>{STR.app.tabs.customers}</span>
        </button>
        <button type="button" className={voice === 'recording' ? 'nav-mic recording' : 'nav-mic'} onClick={handleNavMic} disabled={voice === 'working'} aria-label={STR.app.tabs.speak}>
          <MicIcon /><span>{STR.app.tabs.speak}</span>
        </button>
        <button type="button" className={tab === 'credit' ? 'tab active' : 'tab'} aria-current={tab === 'credit' ? 'page' : undefined} onClick={() => setTab('credit')}>
          <TabIcon kind="credit" /><span>{STR.app.tabs.credit}</span>
        </button>
        <button type="button" className={tab === 'more' ? 'tab active' : 'tab'} aria-current={tab === 'more' ? 'page' : undefined} onClick={() => { setTab('more'); setMoreView('menu') }}>
          <TabIcon kind="more" /><span>{STR.app.tabs.more}</span>
        </button>
      </nav>

      {voice !== 'idle' && (
        <div className="record-sheet" role="dialog" aria-label={STR.entries.recordingTitle} aria-live="polite">
          <div className={voice === 'recording' ? 'mic-btn recording sheet-mic' : 'mic-btn sheet-mic'} aria-hidden="true"><MicIcon /></div>
          <h2 className="sheet-title">{voice === 'recording' ? STR.entries.recordingTitle : STR.entries.voiceWorking}</h2>
          {voice === 'recording' && <p className="sheet-hint">{STR.entries.recordingHint}</p>}
          {voice === 'recording' && <p className="mic-timer" role="timer">{formatVoiceTime(voiceSecs)}</p>}
          {voice === 'recording' ? (
            <button type="button" className="btn primary block sheet-stop" onClick={() => void stopVoice()}>{STR.entries.micStop}</button>
          ) : (
            <p className="skeleton skeleton-text" aria-hidden="true">...</p>
          )}
        </div>
      )}
      {voice !== 'idle' && <div className="sheet-scrim" aria-hidden="true" />}

      <div className="panels">
      {tab === 'today' ? (
        me ? (
        <div className="entries-layout">
          <section className="card today-head" aria-label={STR.entries.todayTotals}>
            <h2 className="today-shop">{me.shop_name}</h2>
            <p className="today-date">{formatTodayDate()}</p>
            <div className="totals">
              <div className="total">
                <span className="total-label">{STR.entries.todaySales}</span>
                <strong className="money">{formatKES(todaySales)}</strong>
              </div>
              <div className="total">
                <span className="total-label">{STR.entries.todaySpent}</span>
                <strong className="money">{formatKES(todaySpent)}</strong>
              </div>
            </div>
            <p className="leftover">{STR.entries.leftOver}: <strong className="money">{formatKES(leftOver)}</strong></p>
            {!moneyHintSeen && (
              <p className="hint money-hint">
                {STR.entries.inMinusOutHint}{' '}
                <button type="button" className="btn linklike hint-action" onClick={() => setMoneyHintSeen(true)}>{STR.entries.gotIt}</button>
              </p>
            )}
          </section>
          {savedNote && (
            <div className="saved-bar" role="status">
              <span>{STR.entries.saved}</span>
              <button type="button" className="btn secondary saved-action" onClick={() => { setSavedNote(false); void handleMic() }}>{STR.entries.addAnother}</button>
            </div>
          )}
      <div className="entries-columns">
        <div className="entries-primary">
      <section className="card" aria-label={STR.entries.newEntry}>
        <div className="mic-hero">
          <button
            type="button"
            className={voice === 'recording' ? 'mic-btn recording' : 'mic-btn'}
            onClick={() => void handleMic()}
            disabled={voice === 'working' || entryLoading}
            aria-label={voice === 'recording' ? STR.entries.micStop : STR.entries.micHeroLabel}
          >
            <MicIcon />
          </button>
          <p className="mic-caption">{voice === 'working' ? STR.entries.voiceWorking : STR.entries.micHeroLabel}</p>
          <button type="button" className="btn linklike type-instead" onClick={() => { setShowType((v) => !v); if (!showType) window.setTimeout(() => entryBoxRef.current?.focus(), 50) }}>
            {showType ? STR.entries.hideType : STR.entries.typeInstead}
          </button>
        </div>
        {showType && (
          <>
            <label className="field-label" htmlFor="entry-text">{STR.entries.typeLabel}</label>
            <textarea id="entry-text" ref={entryBoxRef} className="entry-box" rows={3} placeholder={STR.entries.typePlaceholder} value={text} onChange={(e) => setText(e.target.value)} disabled={entryLoading} />
            {entryError && (<p className="message error" role="alert">{entryError}</p>)}
            <div className="row">
              <button type="button" className="btn primary" onClick={() => void handleAdd()} disabled={entryLoading || !text.trim()}>
                {entryLoading ? STR.entries.checking : STR.entries.add}
              </button>
            </div>
          </>
        )}
        {voiceError && (
          <div>
            <p className="message error" role="alert">
              {voiceError}
            </p>
            <button type="button" className="btn secondary" onClick={() => void handleMic()}>
              {STR.common.retry}
            </button>
          </div>
        )}
      </section>

      {draft && (
        <section className="card draft confirm-card" aria-label={STR.entries.confirmTitle} aria-live="polite">
          <h2>{STR.entries.confirmTitle}</h2>
          <p className="readback readback-large">
            {readBackSentence(
              draft.type,
              shownItem,
              shownQuantity,
              draft.unit,
              shownAmount,
              draft.counterparty,
            )}
          </p>

          {editing ? (
            <div className="edit-form">
              <label className="field-label" htmlFor="edit-item">
                {STR.entries.item}
              </label>
              <input
                id="edit-item"
                className="text-input"
                type="text"
                value={editItem}
                onChange={(e) => {
                  setEditItem(e.target.value)
                  setEditItemError(null)
                }}
              />
              {editItemError && (
                <p className="field-error" role="alert">
                  {editItemError}
                </p>
              )}
              <div className="row">
                <div className="field">
                  <label className="field-label" htmlFor="edit-quantity">
                    {STR.entries.quantity} ({draft.unit})
                  </label>
                  <input
                    id="edit-quantity"
                    className="text-input"
                    type="number"
                    min="0"
                    step="any"
                    inputMode="decimal"
                    value={editQuantity}
                    onChange={(e) => {
                      setEditQuantity(e.target.value)
                      setEditQuantityError(null)
                    }}
                  />
                  {editQuantityError && (
                    <p className="field-error" role="alert">
                      {editQuantityError}
                    </p>
                  )}
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="edit-amount">
                    {STR.entries.amount}
                  </label>
                  <input
                    id="edit-amount"
                    className="text-input"
                    type="number"
                    min="0"
                    step="1"
                    inputMode="numeric"
                    value={editAmount}
                    onChange={(e) => {
                      setEditAmount(e.target.value)
                      setEditAmountError(null)
                    }}
                  />
                  {editAmountError && (
                    <p className="field-error" role="alert">
                      {editAmountError}
                    </p>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="row">
              <button type="button" className="btn secondary block" onClick={startEdit}>
                {STR.common.edit}
              </button>
            </div>
          )}

          {confirmError && (
            <p className="message error" role="alert">
              {confirmError}
            </p>
          )}
          <div className="row">
            <button
              type="button"
              className="btn primary"
              onClick={() => void handleConfirm()}
              disabled={confirmLoading}
            >
              {confirmLoading ? STR.common.saving : STR.common.confirm}
            </button>
            {!editing && (
              <button
                type="button"
                className="btn secondary"
                onClick={handleCancel}
                disabled={confirmLoading}
              >
                {STR.common.cancelShort}
              </button>
            )}
          </div>
          {editing && (
            <button
              type="button"
              className="btn linklike"
              onClick={handleCancel}
              disabled={confirmLoading}
            >
              {STR.common.cancel}
            </button>
          )}
          <p className="hint">{STR.entries.confirmHint}</p>
        </section>
      )}
        </div>
        <div className="entries-ledger">
      <section className="card" aria-label={STR.entries.todayEntries}>
        <h2>{STR.entries.todayEntries}</h2>
        <div className="ledger-scroll">
          {ledgerLoading && (
            <div aria-label={STR.entries.ledgerLoading}>
              <p className="skeleton skeleton-big" aria-hidden="true">…</p>
              <p className="skeleton skeleton-text" aria-hidden="true">…</p>
              <p className="skeleton skeleton-text" aria-hidden="true">…</p>
            </div>
          )}
          {!ledgerLoading && ledgerError && (
            <div>
              <p className="message error" role="alert">{ledgerError}</p>
              <button type="button" className="btn secondary" onClick={() => void loadLedger()}>{STR.common.retry}</button>
            </div>
          )}
          {!ledgerLoading && !ledgerError && todayEntries.length === 0 && (
            <div className="empty-state">
              <p>{STR.entries.todayEmpty}</p>
              <button type="button" className="btn primary" onClick={() => void handleMic()}>{STR.entries.todayEmptyAction}</button>
            </div>
          )}
          {!ledgerLoading && !ledgerError && todayEntries.length > 0 && (
            <ul className="timeline-list">{todayEntries.slice(0, 10).map((e) => <TimelineRow key={e.id} entry={e} />)}</ul>
          )}
        </div>
      </section>
      {earlierEntries.length > 0 && (
        <section className="card" aria-label={STR.entries.earlierEntries}>
          <h2>{STR.entries.earlierEntries}</h2>
          <LedgerGroups ledger={earlierEntries} />
        </section>
      )}
        </div>
      </div>
        </div>
        ) : (
          <AuthScreen notice={authNotice} mode={authMode} onModeChange={setAuthMode} onDone={handleLoggedIn} />
        )
      ) : tab === 'customers' ? (
        me ? (
          <section className="card" aria-label={STR.customers.title}>
            <h2>{STR.customers.title}</h2>
            {ledgerLoading ? <p className="message">{STR.customers.loading}</p> : ledgerError ? (
              <div><p className="message error" role="alert">{ledgerError}</p><button type="button" className="btn secondary" onClick={() => void loadLedger()}>{STR.common.retry}</button></div>
            ) : <CustomersList ledger={ledger} onSpeak={() => void handleMic()} />}
          </section>
        ) : (
          <AuthScreen notice={authNotice} mode={authMode} onModeChange={setAuthMode} onDone={handleLoggedIn} />
        )
      ) : tab === 'credit' ? (
        <Credit
          key={me ? `shop-${me.shop_id}` : 'demo'}
          demo={!me}
          onAuthRequest={(next) => { setAuthMode(next); setTab('today') }}
          onUnauthorized={handleUnauthorized}
        />
      ) : moreView === 'passport' && me ? (
        <div>
          <button type="button" className="btn linklike" onClick={() => setMoreView('menu')}>{STR.app.tabs.more}</button>
          <Passport key={`shop-${me.shop_id}`} onUnauthorized={handleUnauthorized} />
        </div>
      ) : (
        <div className="more-layout">
          <section className="card" aria-label={STR.app.moreTitle}>
            <h2>{STR.app.moreTitle}</h2>
            {me ? (
              <button type="button" className="more-row" onClick={() => setMoreView('passport')}><TabIcon kind="passport" /><span>{STR.app.tabs.passport}</span></button>
            ) : (
              <button type="button" className="more-row" onClick={() => { setAuthMode('login'); setTab('today') }}><TabIcon kind="passport" /><span>{STR.app.tabs.passport}</span></button>
            )}
            <div className="more-row static"><span className="more-label">{STR.app.accountTitle}</span><span>{me ? me.shop_name : STR.app.login}</span></div>
            {me ? (
              <button type="button" className="btn secondary block" onClick={() => void handleLogout()}>{STR.app.logout}</button>
            ) : (
              <button type="button" className="btn primary block" onClick={() => { setAuthMode('login'); setTab('today') }}>{STR.app.login}</button>
            )}
            <div className="more-row static"><span className="more-label">{STR.app.language}</span><span>{STR.app.languageValue}</span></div>
            <p className="hint">{STR.app.languageSoon}</p>
            <div className="more-row static">
              <span className="more-label">{theme === 'dark' ? STR.app.themeLight : STR.app.themeDark}</span>
              <button type="button" className="theme-toggle" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} aria-pressed={theme === 'dark'}>{theme === 'dark' ? STR.app.themeLight : STR.app.themeDark}</button>
            </div>
          </section>
          {!me && <p className="demo-banner" role="note">{STR.app.demoBanner}</p>}
        </div>
      )}
      </div>
    </main>
  )
}
