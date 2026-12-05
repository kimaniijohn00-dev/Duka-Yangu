import { useRef, useState } from 'react'
import { ApiStatusError, login, register, type Session } from './api'
import { SUPPORT_CONTACT } from './config'
import { STR } from './strings'

export type AuthMode = 'login' | 'register'

interface Props {
  notice: string | null
  mode: AuthMode
  onModeChange: (mode: AuthMode) => void
  onDone: (session: Session, registered: boolean) => void
}

/** National part only: strip +254 / 254 / leading 0 as the user types. */
function nationalPart(raw: string): string {
  let d = raw.replace(/\D/g, '')
  if (d.startsWith('254')) d = d.slice(3)
  if (d.startsWith('0')) d = d.slice(1)
  return d.slice(0, 9)
}

function canonicalPhone(national: string): string {
  return `+254${national}`
}

function phoneValid(national: string): boolean {
  return /^[71]\d{8}$/.test(national)
}

const REGISTER_STEPS = ['invite', 'phone', 'shop', 'pin', 'confirm'] as const
type RegisterStep = (typeof REGISTER_STEPS)[number]

export default function AuthScreen({ notice, mode, onModeChange, onDone }: Props): JSX.Element {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [failCount, setFailCount] = useState(0)

  // Phone and shop/invite are ordinary text state. PIN values live only in
  // refs; React state holds digit counts for the dots, never the PIN itself.
  const [phone, setPhone] = useState('')
  const [shop, setShop] = useState('')
  const [invite, setInvite] = useState('')
  const pinRef = useRef('')
  const confirmRef = useRef('')
  const [pinLen, setPinLen] = useState(0)
  const [confirmLen, setConfirmLen] = useState(0)
  const [regStep, setRegStep] = useState(0)

  function clearPins(): void {
    pinRef.current = ''
    confirmRef.current = ''
    setPinLen(0)
    setConfirmLen(0)
  }

  function switchMode(next: AuthMode): void {
    onModeChange(next)
    setError(null)
    setFailCount(0)
    setRegStep(0)
    clearPins()
  }

  function pinPad(which: 'pin' | 'confirm'): JSX.Element {
    const len = which === 'pin' ? pinLen : confirmLen
    const press = (key: string): void => {
      const ref = which === 'pin' ? pinRef : confirmRef
      const setLen = which === 'pin' ? setPinLen : setConfirmLen
      if (key === 'back') {
        ref.current = ref.current.slice(0, -1)
      } else if (ref.current.length < 12) {
        ref.current += key
      }
      setLen(ref.current.length)
      setError(null)
    }
    const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'back']
    return (
      <div>
        <div className="pin-dots" aria-live="polite" aria-label={len === 0 ? STR.auth.noDigits : `${len} ${STR.auth.pinDigits}`}>
          {len === 0 ? <span className="pin-none">{STR.auth.noDigits}</span> : Array.from({ length: len }, (_, i) => <span key={i} className="pin-dot filled" aria-hidden="true" />)}
        </div>
        <div
          className="keypad"
          role="group"
          aria-label={STR.auth.pin}
          tabIndex={0}
          onKeyDown={(e) => {
            if (/^\d$/.test(e.key)) press(e.key)
            else if (e.key === 'Backspace') press('back')
            else return
            e.preventDefault()
          }}
        >
          {keys.map((key, i) =>
            key === '' ? (
              <span key={`sp-${i}`} aria-hidden="true" />
            ) : key === 'back' ? (
              <button key="back" type="button" className="key key-back" aria-label={STR.auth.backspace} onClick={() => press('back')} disabled={busy}>
                {'\u232B'}
              </button>
            ) : (
              <button key={key} type="button" className="key" aria-label={`${STR.auth.digit} ${key}`} onClick={() => press(key)} disabled={busy}>
                {key}
              </button>
            ),
          )}
        </div>
      </div>
    )
  }

  function phoneField(id: string): JSX.Element {
    return (
      <div className="phone-wrap">
        <span className="phone-prefix" aria-hidden="true">{STR.auth.phonePrefix}</span>
        <input
          id={id}
          className="text-input phone-input"
          type="tel"
          autoComplete="tel-national"
          inputMode="tel"
          placeholder={STR.auth.phonePlaceholder}
          value={phone}
          onChange={(e) => { setPhone(nationalPart(e.target.value)); setError(null) }}
          disabled={busy}
          aria-describedby={`${id}-hint`}
        />
        <span id={`${id}-hint`} className="visually-hidden">{STR.auth.phonePrefix} {phone || STR.auth.phonePlaceholder}</span>
      </div>
    )
  }

  function loginMessage(err: unknown): { text: string; failed: boolean } {
    if (err instanceof ApiStatusError) {
      if (err.status === 401 || err.status === 403) return { text: STR.auth.loginFailed, failed: true }
      if (err.status === 429) return { text: STR.auth.lockedOut, failed: true }
      return { text: STR.auth.loginGeneric, failed: false }
    }
    return { text: STR.auth.serverUnreachable, failed: false }
  }

  async function handleLogin(): Promise<void> {
    if (!phone) { setError(STR.auth.phoneRequired); return }
    if (!phoneValid(phone)) { setError(STR.auth.phoneInvalid); return }
    if (!/^\d{6,12}$/.test(pinRef.current)) { setError(STR.auth.pinRequired); return }
    setBusy(true); setError(null)
    try {
      const session = await login({ phone: canonicalPhone(phone), pin: pinRef.current })
      setFailCount(0); clearPins()
      onDone(session, false)
    } catch (err) {
      const mapped = loginMessage(err)
      if (mapped.failed) {
        const next = failCount + 1; setFailCount(next)
        setError(next >= 3 ? `${mapped.text} ${STR.auth.repeatedHint}` : mapped.text)
      } else setError(mapped.text)
    } finally { setBusy(false) }
  }

  function registerMessage(err: unknown): string {
    if (err instanceof ApiStatusError) {
      if (err.status === 429) return STR.auth.lockedOut
      // 409 would reveal that a phone is already registered: stay generic.
      if (err.status === 409) return STR.auth.registerGeneric
      if (err.status === 422 || err.status === 403) return err.message
      return STR.auth.registerGeneric
    }
    return STR.auth.serverUnreachable
  }

  function stepErrorFor(step: RegisterStep): string | null {
    switch (step) {
      case 'invite': return invite.trim() ? null : STR.auth.inviteRequired
      case 'phone':
        if (!phone) return STR.auth.phoneRequired
        return phoneValid(phone) ? null : STR.auth.phoneInvalid
      case 'shop': return shop.trim() ? null : STR.auth.shopRequired
      case 'pin': return /^\d{6,12}$/.test(pinRef.current) ? null : STR.auth.pinRequired
      case 'confirm':
        if (!/^\d{6,12}$/.test(confirmRef.current)) return STR.auth.pinRequired
        return pinRef.current === confirmRef.current ? null : STR.auth.pinsNoMatch
    }
  }

  async function handleRegister(): Promise<void> {
    setBusy(true); setError(null)
    try {
      const session = await register({ phone: canonicalPhone(phone), pin: pinRef.current, shop_name: shop.trim(), invite_code: invite.trim() })
      clearPins()
      onDone(session, true)
    } catch (err) {
      setError(registerMessage(err))
    } finally { setBusy(false) }
  }

  function nextStep(): void {
    const step = REGISTER_STEPS[regStep]
    const problem = stepErrorFor(step)
    if (problem) { setError(problem); return }
    setError(null)
    if (regStep < REGISTER_STEPS.length - 1) setRegStep(regStep + 1)
    else void handleRegister()
  }

  const step = REGISTER_STEPS[regStep]
  const stepTitle = STR.auth.stepTitles[step]

  return (
    <div>
      {notice && <p className="message" role="status">{notice}</p>}
      {mode === 'login' ? (
        <section className="card" aria-label={STR.auth.loginTitle}>
          <h2>{STR.auth.loginTitle}</h2>
          <p className="hint">{STR.auth.loginBody}</p>
          <label className="field-label" htmlFor="auth-phone">{STR.auth.phone}</label>
          {phoneField('auth-phone')}
          <span className="field-label" id="login-pin-label">{STR.auth.pin}</span>
          <div role="group" aria-labelledby="login-pin-label">{pinPad('pin')}</div>
          {error && <p className="message error" role="alert">{error}</p>}
          <div className="row">
            <button type="button" className="btn primary" onClick={() => void handleLogin()} disabled={busy}>
              {busy ? STR.auth.pleaseWait : STR.auth.loginButton}
            </button>
          </div>
          <div className="row">
            <button type="button" className="btn linklike" onClick={() => switchMode('register')} disabled={busy}>{STR.auth.toRegister}</button>
          </div>
        </section>
      ) : (
        <section className="card" aria-label={STR.auth.joinTitle}>
          <h2>{STR.auth.joinTitle}</h2>
          <p className="step-progress-label" aria-live="polite">{STR.auth.step} {regStep + 1} {STR.auth.of} {REGISTER_STEPS.length}: {stepTitle}</p>
          <div className="step-track" role="progressbar" aria-valuemin={1} aria-valuemax={REGISTER_STEPS.length} aria-valuenow={regStep + 1} aria-label={`${STR.auth.step} ${regStep + 1} ${STR.auth.of} ${REGISTER_STEPS.length}`}>
            <div className="step-fill" style={{ width: `${((regStep + 1) / REGISTER_STEPS.length) * 100}%` }} />
          </div>

          {step === 'invite' && (
            <div>
              <label className="field-label" htmlFor="auth-invite">{STR.auth.inviteCode}</label>
              <input id="auth-invite" className="text-input" type="text" autoComplete="off" placeholder={STR.auth.invitePlaceholder} value={invite} onChange={(e) => { setInvite(e.target.value); setError(null) }} disabled={busy} />
              <p className="hint">{STR.auth.inviteHelp}<br />{SUPPORT_CONTACT}</p>
            </div>
          )}
          {step === 'phone' && (
            <div>
              <label className="field-label" htmlFor="reg-phone">{STR.auth.phone}</label>
              {phoneField('reg-phone')}
            </div>
          )}
          {step === 'shop' && (
            <div>
              <label className="field-label" htmlFor="auth-shop">{STR.auth.shopName}</label>
              <input id="auth-shop" className="text-input" type="text" maxLength={60} autoComplete="organization" placeholder={STR.auth.shopPlaceholder} value={shop} onChange={(e) => { setShop(e.target.value); setError(null) }} disabled={busy} />
            </div>
          )}
          {step === 'pin' && (
            <div>
              <span className="field-label" id="reg-pin-label">{STR.auth.pin}</span>
              <div role="group" aria-labelledby="reg-pin-label">{pinPad('pin')}</div>
              <p className="hint">{STR.auth.pinPlaceholder}</p>
            </div>
          )}
          {step === 'confirm' && (
            <div>
              <span className="field-label" id="reg-confirm-label">{STR.auth.confirmPin}</span>
              <div role="group" aria-labelledby="reg-confirm-label">{pinPad('confirm')}</div>
            </div>
          )}

          {error && <p className="message error" role="alert">{error}</p>}
          <div className="row">
            {regStep > 0 && (
              <button type="button" className="btn secondary" onClick={() => { setRegStep(regStep - 1); setError(null) }} disabled={busy}>{STR.auth.back}</button>
            )}
            <button type="button" className="btn primary" onClick={nextStep} disabled={busy}>
              {busy ? STR.auth.pleaseWait : regStep === REGISTER_STEPS.length - 1 ? STR.auth.registerButton : STR.auth.next}
            </button>
          </div>
          <div className="row">
            <button type="button" className="btn linklike" onClick={() => switchMode('login')} disabled={busy}>{STR.auth.toLogin}</button>
          </div>
        </section>
      )}
    </div>
  )
}
