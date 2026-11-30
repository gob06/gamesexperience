import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import QRCode from 'qrcode'
import { ArrowLeft, Check, Copy, Disc3, ImagePlus, ListMusic, Maximize, Music, Pause, Play, QrCode, RotateCcw, Send, Trash2, Upload, X } from 'lucide-react'
import { getDisplayPresentation, ThemeBrand, useTheme } from './theme'
import { TermsNotice } from './terms'
import { DisplayImagePicker } from './DisplayImagePicker'
import { SavedLogoPicker, saveLogo, type SavedLogo } from './logoLibrary'
import { readSelfieJson } from './selfieResponse'
import { AdVideoOverlay, hasAudienceThankYouCompleted, markAudienceThankYouCompleted, ThankYouScreen } from './AdVideo'

type MusicSession = {
  id: string
  title: string
  joinToken: string
  displayToken: string
  createdAt: string
  closedAt: string | null
  paused: boolean
  rotationSeconds: number
  qrLogoUrl?: string | null
}

type RecentMusicSession = {
  id: string
  title: string
  host: string
  createdAt: string
  closedAt: string | null
  paused: boolean
  requestCount: number
  pendingCount: number
  approvedCount: number
  playedCount: number
}

export type MusicRequestStatus = 'pending' | 'approved' | 'rejected' | 'played'

export type MusicRequestItem = {
  id: string
  songName: string
  artist: string
  requestorName: string
  status: MusicRequestStatus
  createdAt: string
  approvedAt?: string | null
  playedAt?: string | null
}

type FilterTab = 'all' | MusicRequestStatus

export async function getMusicJoinUrl(token: string) {
  const path = `/music/join/${encodeURIComponent(token)}`
  const url = new URL(path, window.location.origin)
  if (!['localhost', '127.0.0.1'].includes(window.location.hostname)) return url.href
  const response = await fetch('/api/network-addresses')
  if (!response.ok) throw new Error('Could not prepare a phone-friendly song request link.')
  const result = await response.json() as { addresses: string[] }
  if (result.addresses.length) url.hostname = result.addresses[0]
  return url.href
}

export async function drawMusicQr(
  canvas: HTMLCanvasElement,
  value: string,
  width: number,
  logoUrl?: string | null,
  isActive: () => boolean = () => true,
  onLogoError?: () => void,
) {
  await QRCode.toCanvas(canvas, value, {
    width,
    margin: 2,
    errorCorrectionLevel: 'H',
    color: { dark: '#15151a', light: '#ffffff' },
  })
  if (!isActive() || !logoUrl) return
  const logo = new Image()
  logo.onload = () => {
    if (!isActive()) return
    const context = canvas.getContext('2d')
    if (!context || !logo.naturalWidth || !logo.naturalHeight) return
    const boxSize = Math.round(canvas.width * 0.23)
    const padding = Math.round(canvas.width * 0.025)
    const innerSize = boxSize - padding * 2
    const scale = Math.min(innerSize / logo.naturalWidth, innerSize / logo.naturalHeight)
    const drawWidth = logo.naturalWidth * scale
    const drawHeight = logo.naturalHeight * scale
    context.fillStyle = '#ffffff'
    context.fillRect((canvas.width - boxSize) / 2, (canvas.height - boxSize) / 2, boxSize, boxSize)
    context.drawImage(logo, (canvas.width - drawWidth) / 2, (canvas.height - drawHeight) / 2, drawWidth, drawHeight)
  }
  logo.onerror = () => {
    if (isActive()) onLogoError?.()
  }
  logo.src = logoUrl
}

function formatSubmittedTime(iso: string) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const sameDay = date.toDateString() === now.toDateString()
  return sameDay
    ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

export default function MusicRequestHost() {
  const logoInputRef = useRef<HTMLInputElement>(null)
  const qrCanvasRef = useRef<HTMLCanvasElement>(null)
  const logoUrlRef = useRef('')
  const selectedSessionId = useRef<string | null>(null)
  const requestFetchSeq = useRef(0)

  const [sessionTitleInput, setSessionTitleInput] = useState('')
  const [bannerFile, setBannerFile] = useState<File | null>(null)
  const [displayImage1, setDisplayImage1] = useState<File | null>(null)
  const [displayImage2, setDisplayImage2] = useState<File | null>(null)
  const [session, setSession] = useState<MusicSession | null>(null)
  const [recentSessions, setRecentSessions] = useState<RecentMusicSession[]>([])
  const [sessionsLoading, setSessionsLoading] = useState(true)
  const [sessionsError, setSessionsError] = useState('')
  const [joinUrl, setJoinUrl] = useState('')
  const [qrLogoUrl, setQrLogoUrl] = useState('')

  const [requests, setRequests] = useState<MusicRequestItem[]>([])
  const [currentRequestId, setCurrentRequestId] = useState<string | null>(null)
  const [requestsError, setRequestsError] = useState('')
  const [filterTab, setFilterTab] = useState<FilterTab>('all')
  const [busyRequestId, setBusyRequestId] = useState<string | null>(null)
  const [clearingDisplay, setClearingDisplay] = useState(false)

  const [paused, setPaused] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [copiedAudience, setCopiedAudience] = useState(false)
  const [copiedObs, setCopiedObs] = useState(false)
  const [confirmEnd, setConfirmEnd] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)

  useEffect(() => {
    let active = true
    let timer: number
    async function refresh() {
      try {
        const response = await fetch('/api/music/sessions', { cache: 'no-store' })
        const result = await readSelfieJson<{ sessions?: RecentMusicSession[]; error?: string }>(response, 'Could not load music request sessions')
        if (!response.ok || !result.sessions) throw new Error(result.error || 'Could not load music request sessions.')
        if (active) {
          setRecentSessions(result.sessions)
          setSessionsError('')
        }
      } catch (caught) {
        if (active) setSessionsError(caught instanceof Error ? caught.message : 'Could not load music request sessions.')
      } finally {
        if (active) {
          setSessionsLoading(false)
          timer = window.setTimeout(() => void refresh(), 3000)
        }
      }
    }
    void refresh()
    return () => { active = false; window.clearTimeout(timer) }
  }, [])

  useEffect(() => () => {
    if (logoUrlRef.current.startsWith('blob:')) URL.revokeObjectURL(logoUrlRef.current)
  }, [])

  async function selectSession(id: string) {
    setLoading(true)
    setError('')
    setNotice('')
    setConfirmEnd(false)
    setConfirmDelete(false)
    try {
      const response = await fetch(`/api/music/sessions/${encodeURIComponent(id)}/links`, { method: 'POST' })
      const result = await readSelfieJson<MusicSession & { error?: string }>(response, 'Could not open this music request session')
      if (!response.ok || !result.id || !result.joinToken || !result.displayToken) {
        throw new Error(result.error || 'Could not open this music request session.')
      }
      const url = await getMusicJoinUrl(result.joinToken)
      selectedSessionId.current = result.id
      setSession(result)
      setJoinUrl(url)
      setPaused(result.paused)
      setRequests([])
      setCurrentRequestId(null)
      setRequestsError('')
      setQrLogoUrl(result.qrLogoUrl || '')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not open this music request session.')
    } finally {
      setLoading(false)
    }
  }

  async function persistQrLogo(target: MusicSession, source: string) {
    const imageResponse = await fetch(source)
    if (!imageResponse.ok) throw new Error('Could not load the selected QR logo.')
    const form = new FormData()
    form.append('image', await imageResponse.blob(), 'qr-logo.png')
    const response = await fetch(`/api/music/sessions/${encodeURIComponent(target.id)}/qr-logo`, { method: 'POST', body: form })
    const result = await readSelfieJson<{ version?: string; error?: string }>(response, 'Could not save the QR logo')
    if (!response.ok || typeof result.version !== 'string' || !result.version) {
      throw new Error(result.error || 'Could not save the QR logo.')
    }
    const url = `/api/music/join/${encodeURIComponent(target.joinToken)}/qr-logo?v=${encodeURIComponent(result.version)}`
    setSession((current) => current?.id === target.id ? { ...current, qrLogoUrl: url } : current)
    setQrLogoUrl(url)
  }

  async function updateQrLogo(target: MusicSession, source: string) {
    setLoading(true)
    try {
      await persistQrLogo(target, source)
      setNotice('QR logo saved for the audience QR and OBS display.')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save the QR logo.')
    } finally {
      setLoading(false)
    }
  }

  function chooseQrLogo(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!file) return
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      setError('Choose a JPEG, PNG, or WebP QR logo.')
      return
    }
    if (file.size > 5 * 1024 * 1024) {
      setError('The QR logo must be 5 MB or smaller.')
      return
    }
    if (logoUrlRef.current.startsWith('blob:')) URL.revokeObjectURL(logoUrlRef.current)
    const url = URL.createObjectURL(file)
    logoUrlRef.current = url
    setQrLogoUrl(url)
    setError('')
    void saveLogo(file).then((saved) => {
      if (!saved) setError('QR logo selected, but could not be saved to the image bank.')
    })
    if (session) void updateQrLogo(session, url)
  }

  function useSavedLogo(logo: SavedLogo) {
    if (logoUrlRef.current.startsWith('blob:')) URL.revokeObjectURL(logoUrlRef.current)
    logoUrlRef.current = logo.dataUrl
    setQrLogoUrl(logo.dataUrl)
    setError('')
    if (session) void updateQrLogo(session, logo.dataUrl)
  }

  async function createSession() {
    setLoading(true)
    setError('')
    setNotice('')
    setConfirmEnd(false)
    setConfirmDelete(false)
    try {
      const form = new FormData()
      if (sessionTitleInput.trim()) form.append('title', sessionTitleInput.trim())
      if (qrLogoUrl) {
        const logoResponse = await fetch(qrLogoUrl)
        if (!logoResponse.ok) throw new Error('Could not load the selected QR logo. Choose it again before creating the session.')
        form.append('qrLogo', await logoResponse.blob(), 'qr-logo.png')
      }
      if (bannerFile) form.append('banner', bannerFile)
      if (displayImage1) form.append('displayImage1', displayImage1)
      if (displayImage2) form.append('displayImage2', displayImage2)
      const response = await fetch('/api/music/sessions', { method: 'POST', body: form })
      const result = await readSelfieJson<MusicSession & { error?: string }>(response, 'Could not create a music request session')
      if (!response.ok || !result.id || !result.joinToken || !result.displayToken) {
        throw new Error(result.error || 'Could not create a music request session.')
      }
      const url = await getMusicJoinUrl(result.joinToken)
      selectedSessionId.current = result.id
      setSession(result)
      setSessionTitleInput('')
      setBannerFile(null)
      setDisplayImage1(null)
      setDisplayImage2(null)
      setQrLogoUrl(result.qrLogoUrl || '')
      setPaused(false)
      setJoinUrl(url)
      setRequests([])
      setCurrentRequestId(null)
      setRequestsError('')
      setFilterTab('all')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not create a music request session.')
    } finally {
      setLoading(false)
    }
  }

  async function refreshRequests(sessionId: string) {
    const seq = ++requestFetchSeq.current
    try {
      const response = await fetch(`/api/music/sessions/${encodeURIComponent(sessionId)}/requests`, { cache: 'no-store' })
      const result = await readSelfieJson<{
        requests?: MusicRequestItem[]
        currentRequestId?: string | null
        closedAt?: string | null
        paused?: boolean
        title?: string
        error?: string
      }>(response, 'Could not load song requests')
      if (selectedSessionId.current !== sessionId || seq !== requestFetchSeq.current) return
      if (!response.ok || !result.requests) throw new Error(result.error || 'Could not load song requests.')
      setRequestsError('')
      setRequests(result.requests)
      setCurrentRequestId(result.currentRequestId ?? null)
      setPaused(Boolean(result.paused))
      setSession((current) => current?.id === sessionId
        ? {
            ...current,
            title: result.title || current.title,
            closedAt: result.closedAt || null,
          }
        : current)
    } catch (caught) {
      if (selectedSessionId.current === sessionId && seq === requestFetchSeq.current) {
        setRequestsError(caught instanceof Error ? caught.message : 'Could not refresh song requests.')
      }
    }
  }

  useEffect(() => {
    if (!session) return
    let active = true
    let timer: number
    const sessionId = session.id
    async function refresh() {
      await refreshRequests(sessionId)
      if (active) timer = window.setTimeout(() => void refresh(), 2000)
    }
    void refresh()
    return () => { active = false; window.clearTimeout(timer) }
  }, [session?.id])

  useEffect(() => {
    const canvas = qrCanvasRef.current
    if (!canvas || !joinUrl) return
    let active = true
    void drawMusicQr(
      canvas,
      joinUrl,
      256,
      qrLogoUrl,
      () => active,
      () => setError('Could not load the QR logo.'),
    ).catch((caught: unknown) => {
      if (active) setError(caught instanceof Error ? caught.message : 'Could not generate the QR code.')
    })
    return () => { active = false }
  }, [joinUrl, qrLogoUrl])

  async function togglePause() {
    if (!session) return
    const next = !paused
    setPaused(next)
    setError('')
    try {
      const response = await fetch(`/api/music/sessions/${encodeURIComponent(session.id)}/pause`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paused: next }),
      })
      if (!response.ok) throw new Error('Could not update pause state.')
      setNotice(next ? 'New requests paused.' : 'Song requests resumed.')
    } catch (caught) {
      setPaused(!next)
      setError(caught instanceof Error ? caught.message : 'Could not update pause state.')
    }
  }

  async function showQrOnDisplay() {
    if (!session || clearingDisplay || !currentRequestId) return
    setClearingDisplay(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch(`/api/music/sessions/${encodeURIComponent(session.id)}/show-qr`, { method: 'POST' })
      const result = await readSelfieJson<{ currentRequestId?: string | null; error?: string }>(response, 'Could not return OBS to QR code')
      if (!response.ok) throw new Error(result.error || 'Could not return OBS to QR code.')
      setCurrentRequestId(result.currentRequestId ?? null)
      setNotice('Returned the OBS display to the session QR code and marked the previous song as Played.')
      await refreshRequests(session.id)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not return OBS to QR code.')
    } finally {
      setClearingDisplay(false)
    }
  }

  async function endSession() {
    if (!session) return
    setConfirmEnd(false)
    setError('')
    setNotice('')
    try {
      const response = await fetch(`/api/music/sessions/${encodeURIComponent(session.id)}/close`, { method: 'POST' })
      const result = response.status === 204 ? null : await readSelfieJson<{ error?: string }>(response, 'Could not end the music request session')
      if (!response.ok) throw new Error(result?.error || 'Could not end the music request session.')
      await refreshRequests(session.id)
      setNotice('Session closed. New audience requests are now blocked.')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not end the music request session.')
    }
  }

  async function deleteSession() {
    if (!session?.closedAt || loading) return
    const id = session.id
    setConfirmDelete(false)
    setLoading(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch(`/api/music/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' })
      const result = response.status === 204 ? null : await readSelfieJson<{ error?: string }>(response, 'Could not delete the session')
      if (!response.ok) throw new Error(result?.error || 'Could not delete the session.')
      selectedSessionId.current = null
      setSession(null)
      setRecentSessions((current) => current.filter((item) => item.id !== id))
      setRequests([])
      setCurrentRequestId(null)
      setJoinUrl('')
      setPaused(false)
      setNotice('Music request session and its requests were permanently deleted.')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not delete the session.')
    } finally {
      setLoading(false)
    }
  }

  async function runRequestAction(item: MusicRequestItem, action: 'approve' | 'reject' | 'played' | 'remove') {
    if (!session || busyRequestId) return
    setBusyRequestId(item.id)
    setError('')
    setNotice('')
    try {
      const endpoint = `/api/music/sessions/${encodeURIComponent(session.id)}/requests/${encodeURIComponent(item.id)}/${action}`
      const response = await fetch(endpoint, { method: 'POST' })
      const result = await readSelfieJson<{ currentRequestId?: string | null; error?: string }>(response, 'Could not update song request')
      if (!response.ok) throw new Error(result.error || 'Could not update song request.')
      if ('currentRequestId' in result) {
        setCurrentRequestId(result.currentRequestId ?? null)
      }
      if (action === 'approve') setNotice(`Now showing "${item.songName}" on the OBS display.`)
      else if (action === 'reject') setNotice(`Rejected "${item.songName}".`)
      else if (action === 'played') setNotice(`Marked "${item.songName}" as played.`)
      else setNotice(`Removed "${item.songName}" from the OBS display and returned it to Pending.`)
      await refreshRequests(session.id)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not update song request.')
    } finally {
      setBusyRequestId(null)
    }
  }

  const liveScreenUrl = session
    ? new URL(`/music/display/${encodeURIComponent(session.id)}#${new URLSearchParams({ join: session.joinToken, display: session.displayToken })}`, window.location.origin).href
    : ''

  async function copyUrl(value: string, kind: 'audience' | 'obs') {
    if (!value) return
    try {
      await navigator.clipboard.writeText(value)
      if (kind === 'audience') {
        setCopiedAudience(true)
        window.setTimeout(() => setCopiedAudience(false), 2000)
        setNotice('Audience link copied.')
      } else {
        setCopiedObs(true)
        window.setTimeout(() => setCopiedObs(false), 2000)
        setNotice('OBS display URL copied. Paste it into an OBS Browser Source (1920x1080).')
      }
      setError('')
    } catch {
      setError('Clipboard access is unavailable. Select and copy the URL manually.')
    }
  }

  const pendingCount = requests.filter((item) => item.status === 'pending').length
  const approvedCount = requests.filter((item) => item.status === 'approved').length
  const playedCount = requests.filter((item) => item.status === 'played').length
  const rejectedCount = requests.filter((item) => item.status === 'rejected').length
  const nowShowing = currentRequestId
    ? requests.find((item) => item.id === currentRequestId && item.status === 'approved') || null
    : null
  const visibleRequests = filterTab === 'all' ? requests : requests.filter((item) => item.status === filterTab)

  return (
    <main className="selfie-shell music-host-shell">
      <header className="selfie-topbar">
        <ThemeBrand />
        <a className="game-back-link" href="/"><ArrowLeft size={16} /> Back to dashboard</a>
      </header>

      <div className="selfie-content music-host-content">
        <section className="selfie-heading">
          <span className="activity-eyebrow"><Music size={15} /> QR MUSIC REQUEST · HOST</span>
          <h1>Live Song Queue.</h1>
          <p>Share a QR code with guests, review song requests in real time, and push approved picks onto the OBS LED display.</p>
        </section>

        <section className="selfie-panel selfie-history" aria-label="Recent music request sessions">
          <div className="selfie-session-heading">
            <div>
              <h2>Recent sessions</h2>
              <p>Open a session to moderate incoming requests or copy its OBS display link.</p>
            </div>
            <button
              className="button button-secondary"
              type="button"
              disabled={loading}
              onClick={() => {
                selectedSessionId.current = null
                setSession(null)
                setRequests([])
                setCurrentRequestId(null)
                setJoinUrl('')
                setError('')
                setNotice('')
                setConfirmEnd(false)
                setConfirmDelete(false)
              }}
            >
              New session
            </button>
          </div>
          {sessionsError && <p className="selfie-error" role="alert">{sessionsError}</p>}
          {sessionsLoading ? <p role="status">Loading sessions…</p> : !recentSessions.length ? <p>No music request sessions yet.</p> : (
            <nav className="selfie-monitor-sessions selfie-history-list" aria-label="Choose a music request session">
              {recentSessions.map((recent) => (
                <button
                  className="button button-secondary"
                  type="button"
                  key={recent.id}
                  disabled={loading}
                  aria-pressed={session?.id === recent.id}
                  onClick={() => void selectSession(recent.id)}
                >
                  <strong>{recent.host} · {recent.title}</strong>
                  <span>{new Date(recent.createdAt).toLocaleString()} · {recent.closedAt ? 'Closed' : recent.paused ? 'Paused' : 'Requests open'}</span>
                  <span>{recent.requestCount} total · {recent.pendingCount} pending · {recent.approvedCount} approved · {recent.playedCount} played</span>
                </button>
              ))}
            </nav>
          )}
        </section>

        <section className="selfie-panel">
          {!session ? (
            <div className="selfie-empty">
              <span className="selfie-empty-icon"><Disc3 size={26} /></span>
              <h2>Start a music request session</h2>
              <p>Guests scan the QR code to send Song Name, Artist, and Requestor Name. Requests stay hidden from the display until you approve them.</p>

              <div className="music-create-fields">
                <label htmlFor="music-session-title">Session name (optional)</label>
                <input
                  id="music-session-title"
                  type="text"
                  maxLength={100}
                  value={sessionTitleInput}
                  onChange={(event) => setSessionTitleInput(event.currentTarget.value)}
                  placeholder="e.g. Saturday Night DJ Set"
                />
              </div>

              <div className="music-create-pickers">
                <input ref={logoInputRef} className="selfie-file-input" type="file" accept="image/jpeg,image/png,image/webp" onChange={chooseQrLogo} aria-label="Upload a logo for the music request QR code" />
                <div className="selfie-qr-logo-picker">
                  {qrLogoUrl ? <img src={qrLogoUrl} alt="QR code logo preview" /> : <ImagePlus size={20} />}
                  <span>{qrLogoUrl ? 'Custom QR logo selected' : 'Optional center logo · JPEG, PNG, WebP · 5 MB max'}</span>
                  <button className="button button-secondary" type="button" onClick={() => logoInputRef.current?.click()}>
                    <Upload size={15} /> {qrLogoUrl ? 'Change logo' : 'Upload QR logo'}
                  </button>
                  {qrLogoUrl && (
                    <button
                      className="icon-button"
                      type="button"
                      aria-label="Remove QR logo"
                      onClick={() => {
                        if (logoUrlRef.current.startsWith('blob:')) URL.revokeObjectURL(logoUrlRef.current)
                        logoUrlRef.current = ''
                        setQrLogoUrl('')
                      }}
                    >
                      <X size={15} />
                    </button>
                  )}
                </div>
                <SavedLogoPicker onSelect={useSavedLogo} label="Image bank (QR logo)" />

                <p className="music-create-help">Audience page photo · optional banner shown at the top of the phone submission page</p>
                <DisplayImagePicker label="Audience page image" file={bannerFile} onChange={setBannerFile} onError={setError} />

                <p className="music-create-help">OBS display corner images · shown on the top-left and top-right of the OBS display</p>
                <DisplayImagePicker label="Display image 1 (left top)" file={displayImage1} onChange={setDisplayImage1} onError={setError} />
                <DisplayImagePicker label="Display image 2 (right top)" file={displayImage2} onChange={setDisplayImage2} onError={setError} />
              </div>

              <button className="button button-primary selfie-start-button" type="button" onClick={() => void createSession()} disabled={loading}>
                <QrCode size={17} /> {loading ? 'Creating session…' : 'Create music request QR code'}
              </button>
            </div>
          ) : (
            <div className="selfie-host-session">
              <div className="selfie-session-heading">
                <div>
                  <span className="selfie-session-label">{session.closedAt ? 'CLOSED SESSION' : 'LIVE REQUEST QUEUE'}</span>
                  <h2>{session.title || 'Music Request'}</h2>
                </div>
                <div className="selfie-session-buttons">
                  <button
                    className="button button-secondary"
                    type="button"
                    disabled={clearingDisplay || !nowShowing}
                    onClick={() => void showQrOnDisplay()}
                  >
                    <QrCode size={15} /> {clearingDisplay ? 'Switching…' : 'Show QR'}
                  </button>
                  {!session.closedAt && (
                    <button className="button button-secondary" type="button" disabled={loading} onClick={() => void togglePause()}>
                      {paused ? <Play size={15} /> : <Pause size={15} />}
                      {paused ? 'Resume requests' : 'Pause requests'}
                    </button>
                  )}
                  {session.closedAt ? (
                    confirmDelete ? (
                      <div className="music-confirm-inline">
                        <span>Delete permanently?</span>
                        <button className="button button-quiet selfie-end-button" type="button" disabled={loading} onClick={() => void deleteSession()}>Confirm delete</button>
                        <button className="button button-secondary" type="button" disabled={loading} onClick={() => setConfirmDelete(false)}>Cancel</button>
                      </div>
                    ) : (
                      <button className="button button-quiet selfie-end-button" type="button" disabled={loading} onClick={() => setConfirmDelete(true)}>
                        <Trash2 size={15} /> Delete session
                      </button>
                    )
                  ) : confirmEnd ? (
                    <div className="music-confirm-inline">
                      <span>Close new requests?</span>
                      <button className="button button-quiet selfie-end-button" type="button" onClick={() => void endSession()}>Confirm close</button>
                      <button className="button button-secondary" type="button" onClick={() => setConfirmEnd(false)}>Cancel</button>
                    </div>
                  ) : (
                    <button className="button button-quiet selfie-end-button" type="button" onClick={() => setConfirmEnd(true)}>
                      <X size={15} /> Close session
                    </button>
                  )}
                </div>
              </div>

              {paused && !session.closedAt && (
                <p className="selfie-paused-note">Requests paused — guests cannot submit new songs while paused.</p>
              )}
              {session.closedAt && (
                <p className="selfie-paused-note">Session closed — audience submissions are disabled.</p>
              )}

              <div className="selfie-session-share">
                <input ref={logoInputRef} className="selfie-file-input" type="file" accept="image/jpeg,image/png,image/webp" onChange={chooseQrLogo} aria-label="Upload a logo for the music request QR code" disabled={loading} />
                <button className="button button-secondary" type="button" disabled={loading} onClick={() => logoInputRef.current?.click()}>
                  <Upload size={15} /> {qrLogoUrl ? 'Change QR logo' : 'Upload QR logo'}
                </button>
                {!loading && <SavedLogoPicker onSelect={useSavedLogo} label="Image bank (QR logo)" />}

                {!session.closedAt && (
                  <>
                    <div className="selfie-qr-frame">
                      <canvas ref={qrCanvasRef} aria-label="Scan this QR code to request a song" />
                    </div>
                    <p>Guests scan with their phone camera to request a song. Requests remain private until approved.</p>

                    <div className="music-url-field">
                      <label htmlFor="music-audience-url">Audience Request Link</label>
                      <div className="music-url-row">
                        <input id="music-audience-url" type="text" readOnly value={joinUrl} onFocus={(event) => event.currentTarget.select()} />
                        <button className="button button-secondary" type="button" disabled={!joinUrl} onClick={() => void copyUrl(joinUrl, 'audience')}>
                          {copiedAudience ? <Check size={15} /> : <Copy size={15} />}
                          {copiedAudience ? 'Copied' : 'Copy link'}
                        </button>
                      </div>
                      <a href={joinUrl} target="_blank" rel="noreferrer">Open audience request page</a>
                    </div>
                  </>
                )}

                <div className="music-url-field">
                  <label htmlFor="music-obs-url">OBS Browser Source URL (1920 × 1080)</label>
                  <div className="music-url-row">
                    <input id="music-obs-url" type="text" readOnly value={liveScreenUrl} onFocus={(event) => event.currentTarget.select()} />
                    <button className="button button-secondary" type="button" onClick={() => void copyUrl(liveScreenUrl, 'obs')}>
                      {copiedObs ? <Check size={15} /> : <Copy size={15} />}
                      {copiedObs ? 'Copied' : 'Copy OBS URL'}
                    </button>
                  </div>
                </div>

                <a className="button button-primary" href={liveScreenUrl} target="_blank" rel="noreferrer">
                  <Maximize size={15} /> Open OBS display
                </a>

                <span className="selfie-expiry">
                  {session.closedAt ? `Closed ${new Date(session.closedAt).toLocaleString()}` : 'Open until closed by the host or an admin.'}
                </span>
              </div>

              <div className={`music-now-showing-banner${nowShowing ? ' is-song' : ''}`} role="status">
                <div className="music-now-showing-copy">
                  <span className="music-now-showing-label">
                    {nowShowing ? <><Disc3 size={14} /> NOW SHOWING ON OBS</> : <><QrCode size={14} /> OBS DISPLAY STATE</>}
                  </span>
                  {nowShowing ? (
                    <p>
                      <strong>{nowShowing.songName}</strong> — {nowShowing.artist} · Requested by <strong>{nowShowing.requestorName}</strong>
                    </p>
                  ) : (
                    <p>
                      {session.closedAt
                        ? 'Session closed — no song is currently showing on the display.'
                        : 'Showing only the large centered QR code until you approve a song.'}
                    </p>
                  )}
                </div>
                {nowShowing && (
                  <button className="button button-secondary" type="button" disabled={clearingDisplay} onClick={() => void showQrOnDisplay()}>
                    <QrCode size={15} /> {clearingDisplay ? 'Switching…' : 'Show QR'}
                  </button>
                )}
              </div>

              <div className="selfie-review-heading music-queue-heading">
                <h3><ListMusic size={17} /> Moderation queue</h3>
                <span>{pendingCount} pending · {approvedCount} approved · {playedCount} played · {rejectedCount} rejected</span>
              </div>

              <div className="music-filter-tabs" role="tablist" aria-label="Filter song requests by status">
                {([
                  ['all', `All (${requests.length})`],
                  ['pending', `Pending (${pendingCount})`],
                  ['approved', `Now Showing (${approvedCount})`],
                  ['played', `Played (${playedCount})`],
                  ['rejected', `Rejected (${rejectedCount})`],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={filterTab === key}
                    className={`button button-secondary music-filter-tab${filterTab === key ? ' is-active' : ''}`}
                    onClick={() => setFilterTab(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {requestsError && <p className="selfie-error" role="alert">{requestsError}</p>}

              {visibleRequests.length === 0 ? !requestsError && (
                <p className="selfie-empty-submissions">
                  {requests.length === 0 ? 'Waiting for guests to scan the QR code and request a song…' : `No ${filterTab} requests right now.`}
                </p>
              ) : (
                <div className="music-request-list">
                  {visibleRequests.map((item) => {
                    const busy = busyRequestId === item.id
                    const isNowShowing = item.status === 'approved' && item.id === currentRequestId
                    return (
                      <article className={`music-request-row is-${item.status}${isNowShowing ? ' is-now-showing' : ''}`} key={item.id}>
                        <div className="music-request-main">
                          <div className="music-request-title-line">
                            <strong className="music-request-song">{item.songName}</strong>
                            {isNowShowing ? (
                              <span className="music-now-showing-badge">Now Showing</span>
                            ) : (
                              <span className={`music-status-badge status-${item.status}`}>{item.status}</span>
                            )}
                          </div>
                          <div className="music-request-meta">
                            <span>Artist: <strong>{item.artist}</strong></span>
                            <span>Requested by: <strong>{item.requestorName}</strong></span>
                            <span>{formatSubmittedTime(item.createdAt)}</span>
                          </div>
                        </div>

                        <div className="music-request-actions">
                          {item.status === 'pending' && (
                            <>
                              <button className="button button-primary" type="button" disabled={busy} onClick={() => void runRequestAction(item, 'approve')}>
                                <Check size={15} /> Approve
                              </button>
                              <button className="button button-secondary" type="button" disabled={busy} onClick={() => void runRequestAction(item, 'played')}>
                                <Disc3 size={15} /> Mark as Played
                              </button>
                              <button className="button button-quiet music-reject-btn" type="button" disabled={busy} onClick={() => void runRequestAction(item, 'reject')}>
                                <X size={15} /> Reject
                              </button>
                            </>
                          )}
                          {item.status === 'approved' && (
                            <>
                              <button className="button button-primary" type="button" disabled={busy} onClick={() => void runRequestAction(item, 'played')}>
                                <Disc3 size={15} /> Mark as Played
                              </button>
                              <button className="button button-secondary" type="button" disabled={busy} onClick={() => void runRequestAction(item, 'remove')}>
                                <RotateCcw size={15} /> Remove from Display
                              </button>
                              <button className="button button-quiet music-reject-btn" type="button" disabled={busy} onClick={() => void runRequestAction(item, 'reject')}>
                                <X size={15} /> Reject
                              </button>
                            </>
                          )}
                          {(item.status === 'rejected' || item.status === 'played') && (
                            <button className="button button-secondary" type="button" disabled={busy} onClick={() => void runRequestAction(item, 'approve')}>
                              <Check size={15} /> Approve
                            </button>
                          )}
                        </div>
                      </article>
                    )
                  })}
                </div>
              )}
            </div>
          )}
          {error && <p className="selfie-error" role="alert">{error}</p>}
          {notice && <p className="selfie-notice" role="status">{notice}</p>}
        </section>
      </div>
    </main>
  )
}

export function MusicRequestParticipant({ token }: { token: string }) {
  const { theme, assetUrls } = useTheme()
  const showAdRef = useRef(false)
  const [sessionTitle, setSessionTitle] = useState('Music Request')
  const [sessionPaused, setSessionPaused] = useState(false)
  const [sessionClosed, setSessionClosed] = useState(false)
  const [bannerUrl, setBannerUrl] = useState<string | null>(null)
  const [bannerHidden, setBannerHidden] = useState(false)
  const [checkingStatus, setCheckingStatus] = useState(true)

  const [songName, setSongName] = useState('')
  const [artist, setArtist] = useState('')
  const [requestorName, setRequestorName] = useState('')
  const [fieldErrors, setFieldErrors] = useState<{ songName?: string; artist?: string; requestorName?: string }>({})
  const [submitError, setSubmitError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [showAd, setShowAd] = useState(false)
  const [thankYou, setThankYou] = useState(hasAudienceThankYouCompleted)
  const [submittedRequest, setSubmittedRequest] = useState<{ songName: string; artist: string; requestorName: string } | null>(null)

  showAdRef.current = showAd

  useEffect(() => {
    let active = true
    setSessionClosed(false)
    setBannerUrl(null)
    setBannerHidden(false)
    setCheckingStatus(true)

    async function check() {
      try {
        const response = await fetch(`/api/music/join/${encodeURIComponent(token)}/status`, { cache: 'no-store' })
        if (response.status === 404) {
          if (active) setSessionClosed(true)
          return
        }
        if (!response.ok) return
        const result = await response.json() as {
          title?: string
          paused?: boolean
          hasBanner?: boolean
          bannerUrl?: string | null
          alreadySubmitted?: boolean
          submittedRequest?: { songName: string; artist: string; requestorName: string } | null
        }
        if (active) {
          if (result.title) setSessionTitle(result.title)
          setSessionPaused(Boolean(result.paused))
          setBannerUrl(result.bannerUrl || (result.hasBanner ? `/api/music/join/${encodeURIComponent(token)}/banner` : null))
          if (result.submittedRequest) setSubmittedRequest(result.submittedRequest)
          if (result.alreadySubmitted && !showAdRef.current) {
            if (hasAudienceThankYouCompleted()) {
              setThankYou(true)
            } else {
              showAdRef.current = true
              setShowAd(true)
            }
          }
        }
      } catch {
        // Keep last known session state until next check
      } finally {
        if (active) setCheckingStatus(false)
      }
    }

    void check()
    const timer = window.setInterval(() => void check(), 3000)
    return () => { active = false; window.clearInterval(timer) }
  }, [token])

  function validateForm() {
    const cleanSong = songName.replace(/\s+/g, ' ').trim()
    const cleanArtist = artist.replace(/\s+/g, ' ').trim()
    const cleanRequestor = requestorName.replace(/\s+/g, ' ').trim()
    const nextErrors: { songName?: string; artist?: string; requestorName?: string } = {}
    if (!cleanSong) nextErrors.songName = 'Enter the name of the song.'
    else if (cleanSong.length > 100) nextErrors.songName = 'Song name must be 100 characters or fewer.'

    if (!cleanArtist) nextErrors.artist = 'Enter the artist name.'
    else if (cleanArtist.length > 100) nextErrors.artist = 'Artist name must be 100 characters or fewer.'

    if (!cleanRequestor) nextErrors.requestorName = 'Enter your name.'
    else if (cleanRequestor.length > 50) nextErrors.requestorName = 'Your name must be 50 characters or fewer.'

    setFieldErrors(nextErrors)
    return Object.keys(nextErrors).length === 0
      ? { songName: cleanSong, artist: cleanArtist, requestorName: cleanRequestor }
      : null
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting || sessionClosed || sessionPaused || showAd || thankYou) return
    setSubmitError('')
    const cleaned = validateForm()
    if (!cleaned) return

    setSubmitting(true)
    try {
      const response = await fetch(`/api/music/join/${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cleaned),
      })
      const result = await readSelfieJson<{
        songName?: string
        artist?: string
        requestorName?: string
        alreadySubmitted?: boolean
        submittedRequest?: { songName: string; artist: string; requestorName: string } | null
        error?: string
        fieldErrors?: { songName?: string; artist?: string; requestorName?: string }
      }>(response, 'Could not send your song request')

      if (response.status === 404) {
        setSessionClosed(true)
        throw new Error(result.error || 'This music request session has ended.')
      }
      if (response.status === 409 && result.alreadySubmitted) {
        if (result.submittedRequest) setSubmittedRequest(result.submittedRequest)
        if (hasAudienceThankYouCompleted()) {
          setThankYou(true)
        } else {
          showAdRef.current = true
          setShowAd(true)
        }
        return
      }
      if (!response.ok) {
        if (result.fieldErrors) setFieldErrors(result.fieldErrors)
        throw new Error(result.error || 'Could not send your song request.')
      }

      setSubmittedRequest({
        songName: result.songName || cleaned.songName,
        artist: result.artist || cleaned.artist,
        requestorName: result.requestorName || cleaned.requestorName,
      })
      setSongName('')
      setArtist('')
      setRequestorName('')
      setFieldErrors({})
      showAdRef.current = true
      setShowAd(true)
    } catch (caught) {
      setSubmitError(caught instanceof Error ? caught.message : 'Could not send your song request.')
    } finally {
      setSubmitting(false)
    }
  }

  const display = getDisplayPresentation(theme, assetUrls, 'selfie-submission')

  if (thankYou && !showAd) {
    return (
      <ThankYouScreen>
        {submittedRequest && (
          <div className="music-submitted-summary music-thankyou-summary">
            <strong>{submittedRequest.songName}</strong>
            <span>{submittedRequest.artist}</span>
            <small>Requested by {submittedRequest.requestorName} · Awaiting host approval (1 song per guest)</small>
          </div>
        )}
      </ThankYouScreen>
    )
  }

  return (
    <main className={`selfie-shell selfie-submission-shell music-audience-shell ${display.className}`} style={display.style}>
      {showAd && (
        <AdVideoOverlay
          kind="music"
          activityId={token}
          onDone={() => {
            showAdRef.current = false
            markAudienceThankYouCompleted()
            setShowAd(false)
            setThankYou(true)
          }}
        />
      )}
      <div className="selfie-content">
        {bannerUrl && !bannerHidden && (
          <section className="selfie-guest-banner">
            <img src={bannerUrl} alt="" onError={() => setBannerHidden(true)} />
          </section>
        )}
        <section className="selfie-heading">
          <span className="activity-eyebrow"><Music size={15} /> {sessionTitle.toUpperCase()}</span>
          <h1>Request a song.</h1>
          <p>Submit 1 song request for this session. Requests appear on the big screen after host approval.</p>
        </section>

        <section className="selfie-panel music-audience-panel">
          {checkingStatus ? (
            <p className="music-status-loading" role="status">Connecting to session…</p>
          ) : sessionClosed ? (
            <div className="music-closed-card" role="status">
              <span className="selfie-empty-icon"><Music size={24} /></span>
              <h2>Requests are closed</h2>
              <p>This music request session has ended or the link is invalid. Check with the host or scan a new QR code.</p>
            </div>
          ) : (
            <form className="music-request-form" onSubmit={handleSubmit} noValidate>
              {sessionPaused && (
                <p className="selfie-paused-note" role="status">
                  The host has paused new song requests for a moment. Please wait.
                </p>
              )}

              <div className="music-field">
                <div className="music-field-top">
                  <label htmlFor="music-song-name">Name of Song</label>
                  <span>{songName.length}/100</span>
                </div>
                <input
                  id="music-song-name"
                  type="text"
                  required
                  maxLength={100}
                  value={songName}
                  aria-invalid={Boolean(fieldErrors.songName)}
                  aria-describedby={fieldErrors.songName ? 'music-song-name-error' : undefined}
                  placeholder="Enter song title"
                  onChange={(event) => {
                    setSongName(event.currentTarget.value)
                    if (fieldErrors.songName) setFieldErrors((current) => ({ ...current, songName: undefined }))
                  }}
                />
                {fieldErrors.songName && <p id="music-song-name-error" className="music-field-error" role="alert">{fieldErrors.songName}</p>}
              </div>

              <div className="music-field">
                <div className="music-field-top">
                  <label htmlFor="music-artist">Artist</label>
                  <span>{artist.length}/100</span>
                </div>
                <input
                  id="music-artist"
                  type="text"
                  required
                  maxLength={100}
                  value={artist}
                  aria-invalid={Boolean(fieldErrors.artist)}
                  aria-describedby={fieldErrors.artist ? 'music-artist-error' : undefined}
                  placeholder="Enter artist or band"
                  onChange={(event) => {
                    setArtist(event.currentTarget.value)
                    if (fieldErrors.artist) setFieldErrors((current) => ({ ...current, artist: undefined }))
                  }}
                />
                {fieldErrors.artist && <p id="music-artist-error" className="music-field-error" role="alert">{fieldErrors.artist}</p>}
              </div>

              <div className="music-field">
                <div className="music-field-top">
                  <label htmlFor="music-requestor">Name of Requestor</label>
                  <span>{requestorName.length}/50</span>
                </div>
                <input
                  id="music-requestor"
                  type="text"
                  required
                  maxLength={50}
                  value={requestorName}
                  aria-invalid={Boolean(fieldErrors.requestorName)}
                  aria-describedby={fieldErrors.requestorName ? 'music-requestor-error' : undefined}
                  placeholder="Enter your name"
                  onChange={(event) => {
                    setRequestorName(event.currentTarget.value)
                    if (fieldErrors.requestorName) setFieldErrors((current) => ({ ...current, requestorName: undefined }))
                  }}
                />
                {fieldErrors.requestorName && <p id="music-requestor-error" className="music-field-error" role="alert">{fieldErrors.requestorName}</p>}
              </div>

              {submitError && <p className="selfie-error" role="alert">{submitError}</p>}

              <button className="button button-primary music-submit-button" type="submit" disabled={submitting || sessionPaused}>
                <Send size={16} />
                {submitting ? 'Sending request…' : sessionPaused ? 'Requests paused' : 'Submit song request'}
              </button>
              <TermsNotice />
            </form>
          )}
        </section>
      </div>
    </main>
  )
}
