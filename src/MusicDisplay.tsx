import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Music } from 'lucide-react'
import { drawMusicQr, getMusicJoinUrl, type MusicRequestItem } from './MusicRequest'
import { readSelfieJson } from './selfieResponse'
import { getDisplayPresentation, useTheme } from './theme'

type ApprovedRequest = Pick<MusicRequestItem, 'id' | 'songName' | 'artist' | 'requestorName' | 'approvedAt'>
type QrSession = { id: string; title: string; joinToken: string; paused: boolean; qrLogoUrl?: string | null }

type DisplayLayer =
  | { key: string; kind: 'qr' }
  | { key: string; kind: 'song'; song: ApprovedRequest }

function SongStageCard({
  song,
  displayImage1Url,
  displayImage2Url,
  joinUrl,
  qrLogoUrl,
  qrImageSrc,
  onQrError,
}: {
  song: ApprovedRequest
  displayImage1Url: string | null
  displayImage2Url: string | null
  joinUrl: string
  qrLogoUrl: string | null
  qrImageSrc: string
  onQrError: (message: string) => void
}) {
  const hasCornerImages = Boolean(displayImage1Url || displayImage2Url)
  const hasCornerQr = Boolean(joinUrl || qrImageSrc)
  const outerRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const qrCanvasRef = useRef<HTMLCanvasElement>(null)
  const [fitScale, setFitScale] = useState(1)

  useEffect(() => {
    const canvas = qrCanvasRef.current
    if (!canvas || !joinUrl || qrImageSrc) return
    let active = true
    void drawMusicQr(
      canvas,
      joinUrl,
      230,
      qrLogoUrl,
      () => active,
      () => onQrError('Could not load the QR logo.'),
    ).catch((caught: unknown) => {
      if (active) onQrError(caught instanceof Error ? caught.message : 'Could not generate the QR code.')
    })
    return () => { active = false }
  }, [joinUrl, qrLogoUrl, qrImageSrc, onQrError])

  useLayoutEffect(() => {
    setFitScale(1)
  }, [song.id, song.songName, song.artist, song.requestorName, hasCornerImages, hasCornerQr])

  useLayoutEffect(() => {
    const outer = outerRef.current
    const content = contentRef.current
    if (!outer || !content) return

    let active = true
    let frame = 0
    const measureAndFit = () => {
      if (!active) return
      const styles = window.getComputedStyle(outer)
      const padX = (parseFloat(styles.paddingLeft) || 0) + (parseFloat(styles.paddingRight) || 0)
      const padY = (parseFloat(styles.paddingTop) || 0) + (parseFloat(styles.paddingBottom) || 0)
      const availableWidth = Math.max(120, outer.clientWidth - padX)
      const availableHeight = Math.max(120, outer.clientHeight - padY)

      let scale = 1
      content.style.setProperty('--music-fit-scale', String(scale))
      // Step down cleanly only if long wrapped text actually exceeds the inner stage bounds
      for (let step = 0; step < 26; step++) {
        const overflowsHeight = content.scrollHeight > availableHeight + 2
        const overflowsWidth = content.scrollWidth > availableWidth + 2
        if (!overflowsHeight && !overflowsWidth) break
        if (scale <= 0.25) break
        scale = Math.max(0.25, Number((scale - 0.03).toFixed(2)))
        content.style.setProperty('--music-fit-scale', String(scale))
      }
      setFitScale(scale)
    }

    measureAndFit()
    void document.fonts?.ready.then(() => {
      if (active) measureAndFit()
    })

    const observer = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          window.cancelAnimationFrame(frame)
          frame = window.requestAnimationFrame(measureAndFit)
        })
      : null
    observer?.observe(outer)

    return () => {
      active = false
      window.cancelAnimationFrame(frame)
      observer?.disconnect()
    }
  }, [song.id, song.songName, song.artist, song.requestorName, hasCornerImages, hasCornerQr])

  return (
    <div
      className={`selfie-display-wall music-song-stage${hasCornerImages ? ' has-corner-images' : ''}${hasCornerQr ? ' has-corner-qr' : ''}`}
      ref={outerRef}
    >
      {hasCornerImages && (
        <div className="music-display-corners" aria-hidden="true">
          {displayImage1Url && <img className="music-display-corner-image is-left" src={displayImage1Url} alt="" />}
          {displayImage2Url && <img className="music-display-corner-image is-right" src={displayImage2Url} alt="" />}
        </div>
      )}
      <div
        className="music-song-fit-box"
        ref={contentRef}
        style={{ '--music-fit-scale': String(fitScale) } as React.CSSProperties}
      >
        <h1 className="music-song-title">{song.songName}</h1>
        <p className="music-song-artist">{song.artist}</p>
        <div className="music-song-requestor">
          <span className="music-song-requested-label">Requested by</span>
          <strong className="music-song-requestor-name">{song.requestorName}</strong>
        </div>
      </div>
      {hasCornerQr && (
        <div className="music-song-corner-qr" aria-hidden="true">
          <div className="selfie-qr-frame music-corner-qr-frame">
            {qrImageSrc ? (
              <img
                src={qrImageSrc}
                alt="Scan to request a song"
                className="music-corner-qr-image"
              />
            ) : (
              <canvas ref={qrCanvasRef} aria-label="Scan to request a song" />
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function QrOnlySlide({
  joinUrl,
  qrLogoUrl,
  qrImageSrc,
  qrError,
  onQrError,
}: {
  joinUrl: string
  qrLogoUrl: string | null
  qrImageSrc: string
  qrError: string
  onQrError: (message: string) => void
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !joinUrl || qrImageSrc) return
    let active = true
    void drawMusicQr(
      canvas,
      joinUrl,
      600,
      qrLogoUrl,
      () => active,
      () => onQrError('Could not load the QR logo.'),
    ).catch((caught: unknown) => {
      if (active) onQrError(caught instanceof Error ? caught.message : 'Could not generate the QR code.')
    })
    return () => { active = false }
  }, [joinUrl, qrLogoUrl, qrImageSrc, onQrError])

  return (
    <div className="music-qr-only-stage">
      <div className="music-qr-only-stack">
        <div className="selfie-qr-frame music-qr-only-frame">
          {qrImageSrc ? (
            <img
              src={qrImageSrc}
              alt="Scan to request a song"
              className="music-qr-only-image"
            />
          ) : joinUrl ? (
            <canvas ref={canvasRef} aria-label="Scan to request a song" />
          ) : (
            <span className="music-qr-fallback" role="status">
              {qrError || ''}
            </span>
          )}
        </div>
        <p className="music-qr-caption">SCAN TO REQUEST A SONG</p>
      </div>
    </div>
  )
}

export default function MusicDisplay({
  sessionId,
  joinToken,
  displayToken = '',
}: {
  sessionId: string
  joinToken: string
  displayToken?: string
}) {
  const { theme, assetUrls } = useTheme()

  const [preparedQr, setPreparedQr] = useState({ token: '', url: '' })
  const [qrImageCache, setQrImageCache] = useState<{ key: string; src: string }>({ key: '', src: '' })
  const [currentRequest, setCurrentRequest] = useState<ApprovedRequest | null>(null)
  const [closed, setClosed] = useState(false)
  const [ongoingQr, setOngoingQr] = useState<QrSession | null>(null)
  const [displayImage1Url, setDisplayImage1Url] = useState<string | null>(null)
  const [displayImage2Url, setDisplayImage2Url] = useState<string | null>(null)
  const [fatalError, setFatalError] = useState('')
  const [qrError, setQrError] = useState('')
  const [initialSynced, setInitialSynced] = useState(false)
  const [layers, setLayers] = useState<DisplayLayer[]>([])

  const qrToken = ongoingQr?.joinToken || (!closed ? joinToken : '')
  const qrLogoUrl = ongoingQr?.qrLogoUrl || null
  const joinUrl = preparedQr.token === qrToken ? preparedQr.url : ''
  const qrRenderKey = joinUrl ? `${joinUrl}|${qrLogoUrl || ''}` : ''
  const qrImageSrc = qrRenderKey && qrImageCache.key === qrRenderKey ? qrImageCache.src : ''

  useEffect(() => {
    let active = true
    setQrError('')
    if (!qrToken) return
    getMusicJoinUrl(qrToken)
      .then((url) => {
        if (active) setPreparedQr({ token: qrToken, url })
      })
      .catch((caught: unknown) => {
        if (active) setQrError(caught instanceof Error ? caught.message : 'Could not prepare the QR code.')
      })
    return () => { active = false }
  }, [qrToken])

  // Pre-render the centered QR (with optional logo) offscreen so Song -> QR transitions have zero flash.
  useEffect(() => {
    if (!joinUrl) return
    let active = true
    const offscreen = document.createElement('canvas')
    const key = `${joinUrl}|${qrLogoUrl || ''}`

    const commitCanvas = () => {
      if (!active) return
      try {
        setQrImageCache({ key, src: offscreen.toDataURL('image/png') })
      } catch {
        // Fallback stays on canvas if tainted
      }
    }

    void drawMusicQr(
      offscreen,
      joinUrl,
      600,
      null,
      () => active,
    ).then(() => {
      if (!active) return
      if (!qrLogoUrl) {
        commitCanvas()
        return
      }
      // Draw base QR immediately while logo loads so QR is ready without delay
      commitCanvas()
      const logo = new Image()
      logo.onload = () => {
        if (!active) return
        const context = offscreen.getContext('2d')
        if (!context || !logo.naturalWidth || !logo.naturalHeight) return
        const boxSize = Math.round(offscreen.width * 0.23)
        const padding = Math.round(offscreen.width * 0.025)
        const innerSize = boxSize - padding * 2
        const scale = Math.min(innerSize / logo.naturalWidth, innerSize / logo.naturalHeight)
        const drawWidth = logo.naturalWidth * scale
        const drawHeight = logo.naturalHeight * scale
        context.fillStyle = '#ffffff'
        context.fillRect((offscreen.width - boxSize) / 2, (offscreen.height - boxSize) / 2, boxSize, boxSize)
        context.drawImage(logo, (offscreen.width - drawWidth) / 2, (offscreen.height - drawHeight) / 2, drawWidth, drawHeight)
        commitCanvas()
      }
      logo.onerror = () => {
        if (active) setQrError('Could not load the QR logo.')
      }
      logo.src = qrLogoUrl
    }).catch((caught: unknown) => {
      if (active) setQrError(caught instanceof Error ? caught.message : 'Could not generate the QR code.')
    })

    return () => { active = false }
  }, [joinUrl, qrLogoUrl])

  useEffect(() => {
    let active = true
    let timer: number

    async function refresh() {
      let stopped = false
      try {
        const base = displayToken ? '/api/music/display' : '/api/music/sessions'
        const response = await fetch(`${base}/${encodeURIComponent(sessionId)}/requests`, {
          cache: 'no-store',
          headers: displayToken ? { 'X-Music-Display-Token': displayToken } : undefined,
        })
        const result = await readSelfieJson<{
          currentRequest?: ApprovedRequest | null
          requests?: (ApprovedRequest & { status?: string })[]
          currentRequestId?: string | null
          closed?: boolean
          qrSession?: QrSession | null
          displayImage1Url?: string | null
          displayImage2Url?: string | null
          error?: string
        }>(response, 'Could not load song display')
        if (!active) return

        if (response.status === 403 || response.status === 404 || response.status === 410) {
          setCurrentRequest(null)
          setClosed(true)
          setOngoingQr(null)
          setDisplayImage1Url(null)
          setDisplayImage2Url(null)
          setFatalError(result.error || 'This live display link is invalid or ended.')
          stopped = true
          return
        }
        if (!response.ok) {
          throw new Error(result.error || 'Could not load song display.')
        }

        let nextSong: ApprovedRequest | null = null
        if ('currentRequest' in result) {
          nextSong = result.currentRequest || null
        } else if (Array.isArray(result.requests) && result.currentRequestId) {
          const match = result.requests.find((item) => item.id === result.currentRequestId && item.status === 'approved')
          nextSong = match || null
        }

        setCurrentRequest(nextSong)
        setClosed(Boolean(result.closed))
        setOngoingQr(result.qrSession || null)
        setDisplayImage1Url(result.displayImage1Url || null)
        setDisplayImage2Url(result.displayImage2Url || null)
        setFatalError('')
      } catch {
        // Retain current song or QR on transient network errors and retry automatically
      } finally {
        if (active) {
          setInitialSynced(true)
          if (!stopped) {
            timer = window.setTimeout(() => void refresh(), 2000)
          }
        }
      }
    }

    void refresh()
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [sessionId, displayToken])

  useEffect(() => {
    if (!initialSynced) return
    if (fatalError || (!currentRequest && closed && !qrToken)) {
      setLayers([])
      return
    }
    const nextLayer: DisplayLayer = currentRequest
      ? { key: `song:${currentRequest.id}`, kind: 'song', song: currentRequest }
      : { key: 'qr', kind: 'qr' }

    setLayers((existing) => {
      const top = existing[existing.length - 1]
      if (top && top.key === nextLayer.key) {
        if (nextLayer.kind === 'song') {
          return [...existing.slice(0, -1), nextLayer]
        }
        return existing
      }
      return [...existing.slice(-1), nextLayer]
    })
  }, [initialSynced, currentRequest, closed, qrToken, fatalError])

  useEffect(() => {
    if (layers.length <= 1) return
    const timer = window.setTimeout(() => {
      setLayers((existing) => (existing.length > 1 ? existing.slice(-1) : existing))
    }, 900)
    return () => window.clearTimeout(timer)
  }, [layers])

  const display = getDisplayPresentation(theme, assetUrls, 'selfie-display')

  return (
    <main className={`selfie-display music-display music-display-stage ${display.className}`} style={display.style}>
      {!initialSynced ? (
        <section className="music-stage-stack" aria-busy="true" />
      ) : !layers.length ? (
        <section className="music-display-fallback" aria-live="polite">
          <div className="selfie-display-wall music-song-stage">
            <div className="music-display-empty">
              <Music size={54} aria-hidden="true" />
              <p className="selfie-display-empty">
                {fatalError || 'This music request session has ended.'}
              </p>
            </div>
          </div>
        </section>
      ) : (
        <section className="music-stage-stack" aria-live="polite">
          {layers.map((layer, index) => {
            const isTop = index === layers.length - 1
            const shouldAnimate = layers.length > 1 && isTop
            return (
              <div
                key={layer.key}
                className={`music-stage-layer${shouldAnimate ? ' is-entering' : ''}`}
                onAnimationEnd={(event) => {
                  if (event.target === event.currentTarget && event.animationName === 'selfie-crossfade' && isTop) {
                    setLayers((existing) => (existing.length > 1 && existing[existing.length - 1]?.key === layer.key ? [layer] : existing))
                  }
                }}
              >
                {layer.kind === 'song' ? (
                  <SongStageCard
                    song={layer.song}
                    displayImage1Url={displayImage1Url}
                    displayImage2Url={displayImage2Url}
                    joinUrl={joinUrl}
                    qrLogoUrl={qrLogoUrl}
                    qrImageSrc={qrImageSrc}
                    onQrError={setQrError}
                  />
                ) : (
                  <QrOnlySlide
                    joinUrl={joinUrl}
                    qrLogoUrl={qrLogoUrl}
                    qrImageSrc={qrImageSrc}
                    qrError={qrError}
                    onQrError={setQrError}
                  />
                )}
              </div>
            )
          })}
        </section>
      )}
    </main>
  )
}
