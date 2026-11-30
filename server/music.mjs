import { createHash, randomBytes, randomUUID } from 'node:crypto'

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/
const DEVICE_COOKIE_NAME = 'music_guest_device'
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{24,64}$/
const SONG_NAME_MAX = 100
const ARTIST_MAX = 100
const REQUESTOR_NAME_MAX = 50
const SESSION_TITLE_MAX = 100

export function musicLiveJoinToken(joinTokenHash) {
  return createHash('sha256').update('music-live-join:').update(joinTokenHash).digest('base64url')
}

function sanitizeText(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim()
}

function createMusicRateLimiter() {
  const windowMs = 60_000
  const hits = new Map()
  const cleanup = setInterval(() => {
    const now = Date.now()
    for (const [key, entry] of hits) if (entry.resetAt <= now) hits.delete(key)
  }, windowMs)
  cleanup.unref()

  function incrementBucket(key, max, now) {
    let entry = hits.get(key)
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs }
      hits.set(key, entry)
    }
    entry.count += 1
    return { exceeded: entry.count > max, retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) }
  }

  function guardIpFlood(request, response, next) {
    const ipMax = Math.max(10, Number(process.env.MUSIC_IP_RATE_LIMIT_PER_MINUTE || 240))
    const now = Date.now()
    const ipCheck = incrementBucket(`ip:${request.ip || 'unknown'}`, ipMax, now)
    if (ipCheck.exceeded) {
      response.set('Retry-After', String(ipCheck.retryAfter))
      return response.status(429).json({ error: 'Too many song requests are arriving right now. Please wait a moment and try again.' })
    }
    next()
  }

  function consumeDeviceQuota(request, response, { getCookie, cookieSecurityFlags }) {
    const deviceMax = Math.max(1, Number(process.env.MUSIC_DEVICE_RATE_LIMIT_PER_MINUTE || 8))
    const noCookieMax = Math.max(1, Number(process.env.MUSIC_NOCOOKIE_RATE_LIMIT_PER_MINUTE || 12))
    const now = Date.now()

    const existingDeviceId = getCookie(request, DEVICE_COOKIE_NAME)
    if (DEVICE_ID_PATTERN.test(existingDeviceId)) {
      const deviceCheck = incrementBucket(`device:${existingDeviceId}`, deviceMax, now)
      if (deviceCheck.exceeded) {
        response.set('Retry-After', String(deviceCheck.retryAfter))
        response.status(429).json({ error: 'You have sent several requests recently. Please wait a moment before sending another song.' })
        return false
      }
      return true
    }

    const noCookieCheck = incrementBucket(`nocookie:${request.ip || 'unknown'}`, noCookieMax, now)
    if (noCookieCheck.exceeded) {
      response.set('Retry-After', String(noCookieCheck.retryAfter))
      response.status(429).json({ error: 'You have sent several requests recently. Please wait a moment before sending another song.' })
      return false
    }

    const generatedDeviceId = randomBytes(24).toString('base64url')
    response.append('Set-Cookie', `${DEVICE_COOKIE_NAME}=${generatedDeviceId}; Path=/; HttpOnly; Max-Age=${7 * 24 * 60 * 60}${cookieSecurityFlags(request)}`)
    return true
  }

  return { guardIpFlood, consumeDeviceQuota }
}

export function registerMusicRoutes({
  app,
  database,
  requireUser,
  getCurrentUser,
  imageUpload,
  hasValidImageSignature,
  getCookie,
  cookieSecurityFlags,
  hashSessionToken,
  inTransaction,
  audit,
}) {
  const rateLimitSubmission = createMusicRateLimiter()

  function getSessionForOwner(sessionId, user) {
    return database.prepare(`
      SELECT id, title, owner_user_id AS ownerUserId, created_at AS createdAt, closed_at AS closedAt,
        paused, rotation_seconds AS rotationSeconds, current_request_id AS currentRequestId,
        qr_logo_updated_at AS qrLogoUpdatedAt,
        banner IS NOT NULL AS hasBanner,
        display_image_1 IS NOT NULL AS hasDisplayImage1,
        display_image_2 IS NOT NULL AS hasDisplayImage2
      FROM music_sessions
      WHERE id = ? AND (owner_user_id = ? OR ? = 1)
    `).get(sessionId, user.id, Number(user.isSuperAdmin))
  }

  function getSessionForJoin(token) {
    const hash = hashSessionToken(token)
    return database.prepare(`
      SELECT id, title, owner_user_id AS ownerUserId, closed_at AS closedAt, paused,
        rotation_seconds AS rotationSeconds, qr_logo_updated_at AS qrLogoUpdatedAt,
        banner IS NOT NULL AS hasBanner
      FROM music_sessions
      WHERE join_token_hash = ? OR live_join_token_hash = ? OR id IN (
        SELECT session_id FROM music_session_links WHERE join_token_hash = ?
      )
    `).get(hash, hash, hash)
  }

  function formatQrLogoUrl(joinToken, updatedAt) {
    return joinToken && updatedAt ? `/api/music/join/${encodeURIComponent(joinToken)}/qr-logo?v=${encodeURIComponent(updatedAt)}` : null
  }

  function formatDisplayImageUrl(sessionId, slot, present, displayToken = null) {
    if (!present) return null
    if (displayToken) {
      return `/api/music/display/${encodeURIComponent(sessionId)}/image/${slot}?token=${encodeURIComponent(displayToken)}`
    }
    return `/api/music/sessions/${encodeURIComponent(sessionId)}/display-image/${slot}`
  }

  async function getDisplayQr(session) {
    const ongoing = await database.prepare(`
      SELECT id, title, join_token_hash AS joinTokenHash, paused, qr_logo_updated_at AS qrLogoUpdatedAt
      FROM music_sessions
      WHERE owner_user_id = ? AND closed_at IS NULL AND (? IS NOT NULL OR id = ?)
      ORDER BY created_at DESC, id DESC LIMIT 1
    `).get(session.ownerUserId, session.closedAt, session.id)
    if (!ongoing) return null
    const joinToken = musicLiveJoinToken(ongoing.joinTokenHash)
    return {
      id: ongoing.id,
      title: ongoing.title || 'Music Request',
      joinToken,
      paused: Boolean(ongoing.paused),
      qrLogoUrl: formatQrLogoUrl(joinToken, ongoing.qrLogoUpdatedAt),
    }
  }

  async function backfillLiveTokens() {
    for (const session of await database.prepare('SELECT id, join_token_hash AS joinTokenHash FROM music_sessions WHERE live_join_token_hash IS NULL').all()) {
      await database.prepare('UPDATE music_sessions SET live_join_token_hash = ? WHERE id = ?')
        .run(hashSessionToken(musicLiveJoinToken(session.joinTokenHash)), session.id)
    }
  }

  async function resolveThemeOwner(kind, id, request) {
    if (kind === 'music-join' && TOKEN_PATTERN.test(id)) {
      const session = await getSessionForJoin(id)
      return session ? { ownerId: session.ownerUserId } : null
    }
    if (kind === 'music-display') {
      const token = request.get('X-Music-Display-Token') || ''
      if (TOKEN_PATTERN.test(token)) {
        const hash = hashSessionToken(token)
        const row = await database.prepare(`
          SELECT owner_user_id AS ownerId
          FROM music_sessions
          WHERE id = ? AND (display_token_hash = ? OR id IN (SELECT session_id FROM music_session_links WHERE display_token_hash = ?))
        `).get(id, hash, hash)
        if (row) return row
      }
      const user = await getCurrentUser(request)
      if (user) {
        return database.prepare('SELECT owner_user_id AS ownerId FROM music_sessions WHERE id = ? AND (owner_user_id = ? OR ? = 1)')
          .get(id, user.id, Number(user.isSuperAdmin))
      }
      return null
    }
    return undefined
  }

  function parseOptionalMusicSessionForm(request, response, next) {
    if (request.is('multipart/form-data')) {
      return imageUpload.fields([
        { name: 'qrLogo', maxCount: 1 },
        { name: 'banner', maxCount: 1 },
        { name: 'displayImage1', maxCount: 1 },
        { name: 'displayImage2', maxCount: 1 },
      ])(request, response, next)
    }
    next()
  }

  app.get('/api/music/sessions', requireUser, async (request, response) => {
    const sessions = await database.prepare(`
      SELECT sess.id, sess.title, u.username AS host, sess.created_at AS createdAt, sess.closed_at AS closedAt,
        sess.paused, sess.rotation_seconds AS rotationSeconds, sess.current_request_id AS currentRequestId,
        (SELECT COUNT(*) FROM music_requests req WHERE req.session_id = sess.id) AS requestCount,
        (SELECT COUNT(*) FROM music_requests req WHERE req.session_id = sess.id AND req.status = 'pending') AS pendingCount,
        (SELECT COUNT(*) FROM music_requests req WHERE req.session_id = sess.id AND req.status = 'approved') AS approvedCount,
        (SELECT COUNT(*) FROM music_requests req WHERE req.session_id = sess.id AND req.status = 'played') AS playedCount
      FROM music_sessions sess JOIN users u ON u.id = sess.owner_user_id
      WHERE sess.owner_user_id = ? OR ? = 1
      ORDER BY sess.created_at DESC, sess.id DESC
    `).all(request.user.id, Number(request.user.isSuperAdmin))
    response.set('Cache-Control', 'no-store').json({
      sessions: sessions.map((session) => ({
        ...session,
        title: session.title || 'Music Request',
        paused: Boolean(session.paused),
        currentRequestId: session.currentRequestId || null,
        requestCount: Number(session.requestCount || 0),
        pendingCount: Number(session.pendingCount || 0),
        approvedCount: Number(session.approvedCount || 0),
        playedCount: Number(session.playedCount || 0),
      })),
    })
  })

  app.post('/api/music/sessions', requireUser, parseOptionalMusicSessionForm, async (request, response) => {
    const rawTitle = request.body?.title
    if (rawTitle !== undefined && rawTitle !== null && typeof rawTitle !== 'string') {
      return response.status(400).json({ error: 'Session name must be text.' })
    }
    const cleanTitle = typeof rawTitle === 'string' ? sanitizeText(rawTitle) : ''
    if (cleanTitle.length > SESSION_TITLE_MAX) {
      return response.status(400).json({ error: `Session name must be ${SESSION_TITLE_MAX} characters or fewer.` })
    }
    const qrLogoFile = request.files?.qrLogo?.[0] || null
    const bannerFile = request.files?.banner?.[0] || null
    const displayImage1File = request.files?.displayImage1?.[0] || null
    const displayImage2File = request.files?.displayImage2?.[0] || null
    for (const [file, label] of [
      [qrLogoFile, 'QR logo'],
      [bannerFile, 'Audience page image'],
      [displayImage1File, 'Display image 1'],
      [displayImage2File, 'Display image 2'],
    ]) {
      if (file && !hasValidImageSignature(file.mimetype, file.buffer)) {
        return response.status(400).json({ error: `${label} must be a valid JPEG, PNG, or WebP image.` })
      }
    }

    const now = new Date().toISOString()
    const sessionId = randomUUID()
    const joinToken = randomBytes(32).toString('base64url')
    const displayToken = randomBytes(32).toString('base64url')
    const joinHash = hashSessionToken(joinToken)
    const displayHash = hashSessionToken(displayToken)
    const liveJoinHash = hashSessionToken(musicLiveJoinToken(joinHash))
    const qrLogoUpdatedAt = qrLogoFile ? now : null

    await database.prepare(`
      INSERT INTO music_sessions (
        id, title, join_token_hash, display_token_hash, live_join_token_hash,
        owner_user_id, created_at, paused, rotation_seconds,
        qr_logo_mime_type, qr_logo, qr_logo_updated_at,
        banner_mime_type, banner,
        display_image_1_mime_type, display_image_1,
        display_image_2_mime_type, display_image_2
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 8, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sessionId,
      cleanTitle || null,
      joinHash,
      displayHash,
      liveJoinHash,
      request.user.id,
      now,
      qrLogoFile?.mimetype || null,
      qrLogoFile?.buffer || null,
      qrLogoUpdatedAt,
      bannerFile?.mimetype || null,
      bannerFile?.buffer || null,
      displayImage1File?.mimetype || null,
      displayImage1File?.buffer || null,
      displayImage2File?.mimetype || null,
      displayImage2File?.buffer || null,
    )

    await audit(request, 'music.session.create', 'music_session', sessionId, { title: cleanTitle || 'Music Request' })
    response.set('Cache-Control', 'no-store').status(201).json({
      id: sessionId,
      title: cleanTitle || 'Music Request',
      joinToken,
      displayToken,
      createdAt: now,
      closedAt: null,
      paused: false,
      rotationSeconds: 8,
      qrLogoUrl: formatQrLogoUrl(joinToken, qrLogoUpdatedAt),
      bannerUrl: bannerFile ? `/api/music/join/${encodeURIComponent(joinToken)}/banner` : null,
      displayImage1Url: formatDisplayImageUrl(sessionId, 1, Boolean(displayImage1File), displayToken),
      displayImage2Url: formatDisplayImageUrl(sessionId, 2, Boolean(displayImage2File), displayToken),
    })
  })

  app.post('/api/music/sessions/:id/links', requireUser, async (request, response) => {
    const session = await getSessionForOwner(request.params.id, request.user)
    if (!session) return response.status(404).json({ error: 'This music request session could not be found.' })
    const joinToken = randomBytes(32).toString('base64url')
    const displayToken = randomBytes(32).toString('base64url')
    await database.prepare(`
      INSERT INTO music_session_links (session_id, join_token_hash, display_token_hash, created_at)
      VALUES (?, ?, ?, ?)
    `).run(session.id, hashSessionToken(joinToken), hashSessionToken(displayToken), new Date().toISOString())
    response.set('Cache-Control', 'no-store').json({
      id: session.id,
      title: session.title || 'Music Request',
      createdAt: session.createdAt,
      closedAt: session.closedAt,
      paused: Boolean(session.paused),
      rotationSeconds: session.rotationSeconds,
      joinToken,
      displayToken,
      qrLogoUrl: formatQrLogoUrl(joinToken, session.qrLogoUpdatedAt),
      bannerUrl: session.hasBanner ? `/api/music/join/${encodeURIComponent(joinToken)}/banner` : null,
      displayImage1Url: formatDisplayImageUrl(session.id, 1, Boolean(session.hasDisplayImage1), displayToken),
      displayImage2Url: formatDisplayImageUrl(session.id, 2, Boolean(session.hasDisplayImage2), displayToken),
    })
  })

  app.post('/api/music/sessions/:id/qr-logo', requireUser, imageUpload.single('image'), async (request, response) => {
    const session = await getSessionForOwner(request.params.id, request.user)
    if (!session) return response.status(404).json({ error: 'This music request session could not be found.' })
    const { file } = request
    if (!file || !hasValidImageSignature(file.mimetype, file.buffer)) {
      return response.status(400).json({ error: 'Upload a valid JPEG, PNG, or WebP image.' })
    }
    const version = `${new Date().toISOString()}-${randomBytes(4).toString('hex')}`
    await database.prepare('UPDATE music_sessions SET qr_logo_mime_type = ?, qr_logo = ?, qr_logo_updated_at = ? WHERE id = ?')
      .run(file.mimetype, file.buffer, version, session.id)
    response.set('Cache-Control', 'no-store').json({ version })
  })

  app.get('/api/music/join/:token/qr-logo', async (request, response) => {
    const token = request.params.token
    if (!TOKEN_PATTERN.test(token)) return response.status(404).end()
    const session = await getSessionForJoin(token)
    if (!session) return response.status(404).end()
    const row = await database.prepare('SELECT qr_logo AS image, qr_logo_mime_type AS mimeType FROM music_sessions WHERE id = ?').get(session.id)
    if (!row?.image) return response.status(404).end()
    response.type(row.mimeType).set('X-Content-Type-Options', 'nosniff').set('Cache-Control', 'no-store').send(Buffer.from(row.image))
  })

  app.post('/api/music/sessions/:id/banner', requireUser, imageUpload.single('image'), async (request, response) => {
    const session = await getSessionForOwner(request.params.id, request.user)
    if (!session) return response.status(404).json({ error: 'This music request session could not be found.' })
    const { file } = request
    if (!file || !hasValidImageSignature(file.mimetype, file.buffer)) {
      return response.status(400).json({ error: 'Upload a valid JPEG, PNG, or WebP image.' })
    }
    await database.prepare('UPDATE music_sessions SET banner_mime_type = ?, banner = ? WHERE id = ?')
      .run(file.mimetype, file.buffer, session.id)
    response.status(204).end()
  })

  app.get('/api/music/join/:token/banner', async (request, response) => {
    const token = request.params.token
    if (!TOKEN_PATTERN.test(token)) return response.status(404).end()
    const session = await getSessionForJoin(token)
    if (!session || session.closedAt) return response.status(404).end()
    const row = await database.prepare('SELECT banner, banner_mime_type AS mimeType FROM music_sessions WHERE id = ?').get(session.id)
    if (!row?.banner) return response.status(404).end()
    response.type(row.mimeType).set('X-Content-Type-Options', 'nosniff').set('Cache-Control', 'no-store').send(Buffer.from(row.banner))
  })

  async function sendDisplayCornerImage(sessionId, slot, response) {
    if (slot !== '1' && slot !== '2') return response.status(404).end()
    const column = slot === '1'
      ? 'display_image_1 AS image, display_image_1_mime_type AS mimeType'
      : 'display_image_2 AS image, display_image_2_mime_type AS mimeType'
    const row = await database.prepare(`SELECT ${column} FROM music_sessions WHERE id = ?`).get(sessionId)
    if (!row?.image) return response.status(404).end()
    response.type(row.mimeType).set('X-Content-Type-Options', 'nosniff').set('Cache-Control', 'no-store').send(Buffer.from(row.image))
  }

  app.get('/api/music/sessions/:id/display-image/:slot', requireUser, async (request, response) => {
    const session = await getSessionForOwner(request.params.id, request.user)
    if (!session) return response.status(404).end()
    return sendDisplayCornerImage(session.id, request.params.slot, response)
  })

  app.post('/api/music/sessions/:id/pause', requireUser, async (request, response) => {
    const session = await getSessionForOwner(request.params.id, request.user)
    if (!session) return response.status(404).json({ error: 'This music request session could not be found.' })
    const paused = request.body?.paused === true ? 1 : 0
    await database.prepare('UPDATE music_sessions SET paused = ? WHERE id = ?').run(paused, session.id)
    response.json({ paused: Boolean(paused) })
  })

  app.post('/api/music/sessions/:id/rotation', requireUser, async (request, response) => {
    const session = await getSessionForOwner(request.params.id, request.user)
    if (!session) return response.status(404).json({ error: 'This music request session could not be found.' })
    const seconds = request.body?.seconds
    if (!Number.isInteger(seconds) || seconds < 2 || seconds > 300) {
      return response.status(400).json({ error: 'Rotation duration must be a whole number between 2 and 300 seconds.' })
    }
    await database.prepare('UPDATE music_sessions SET rotation_seconds = ? WHERE id = ?').run(seconds, session.id)
    response.json({ rotationSeconds: seconds })
  })

  app.post('/api/music/sessions/:id/close', requireUser, async (request, response) => {
    const session = await getSessionForOwner(request.params.id, request.user)
    if (!session) return response.status(404).json({ error: 'This music request session could not be found.' })
    await inTransaction(() => database.prepare('UPDATE music_sessions SET closed_at = ?, paused = 0 WHERE id = ? AND closed_at IS NULL')
      .run(new Date().toISOString(), session.id))
    await audit(request, 'music.session.close', 'music_session', session.id)
    response.status(204).end()
  })

  app.delete('/api/music/sessions/:id', requireUser, async (request, response) => {
    const result = await inTransaction(async () => {
      const session = await getSessionForOwner(request.params.id, request.user)
      if (!session) return 'missing'
      if (!session.closedAt) return 'ongoing'
      await database.prepare('DELETE FROM music_sessions WHERE id = ? AND closed_at IS NOT NULL').run(session.id)
      return 'deleted'
    })
    if (result === 'missing') return response.status(404).json({ error: 'This music request session could not be found.' })
    if (result === 'ongoing') return response.status(409).json({ error: 'End this music request session before deleting it.' })
    await audit(request, 'music.session.delete', 'music_session', request.params.id)
    response.status(204).end()
  })

  app.get('/api/music/sessions/:id/requests', requireUser, async (request, response) => {
    const session = await getSessionForOwner(request.params.id, request.user)
    if (!session) return response.status(404).json({ error: 'This music request session could not be found.' })
    const requests = await database.prepare(`
      SELECT id, song_name AS songName, artist, requestor_name AS requestorName,
        status, created_at AS createdAt, approved_at AS approvedAt, played_at AS playedAt
      FROM music_requests
      WHERE session_id = ?
      ORDER BY created_at DESC
    `).all(session.id)
    const activeRequest = session.currentRequestId
      ? requests.find((item) => item.id === session.currentRequestId && item.status === 'approved') || null
      : null
    response.set('Cache-Control', 'no-store').json({
      requests,
      currentRequestId: activeRequest?.id || null,
      title: session.title || 'Music Request',
      paused: Boolean(session.paused),
      rotationSeconds: session.rotationSeconds,
      closed: Boolean(session.closedAt),
      closedAt: session.closedAt,
      qrSession: await getDisplayQr(session),
      displayImage1Url: formatDisplayImageUrl(session.id, 1, Boolean(session.hasDisplayImage1)),
      displayImage2Url: formatDisplayImageUrl(session.id, 2, Boolean(session.hasDisplayImage2)),
    })
  })

  app.post('/api/music/sessions/:id/show-qr', requireUser, async (request, response) => {
    const now = new Date().toISOString()
    const outcome = await inTransaction(async () => {
      const session = await getSessionForOwner(request.params.id, request.user)
      if (!session) return 'missing'
      await database.prepare(`
        UPDATE music_requests
        SET status = 'played', played_at = COALESCE(played_at, ?)
        WHERE session_id = ? AND (status = 'approved' OR id = ?)
      `).run(now, session.id, session.currentRequestId || '')
      await database.prepare('UPDATE music_sessions SET current_request_id = NULL WHERE id = ?').run(session.id)
      return 'cleared'
    })
    if (outcome === 'missing') return response.status(404).json({ error: 'This music request session could not be found.' })
    response.json({ currentRequestId: null })
  })

  app.post('/api/music/sessions/:sessionId/requests/:requestId/approve', requireUser, async (request, response) => {
    const approvedAt = new Date().toISOString()
    const outcome = await inTransaction(async () => {
      const session = await getSessionForOwner(request.params.sessionId, request.user)
      if (!session) return 'missingSession'
      const target = await database.prepare('SELECT id FROM music_requests WHERE id = ? AND session_id = ?')
        .get(request.params.requestId, session.id)
      if (!target) return 'missingRequest'

      await database.prepare(`
        UPDATE music_requests
        SET status = 'played', played_at = ?
        WHERE session_id = ? AND id <> ? AND (status = 'approved' OR id = ?)
      `).run(approvedAt, session.id, target.id, session.currentRequestId || '')

      await database.prepare(`
        UPDATE music_requests
        SET status = 'approved', approved_at = ?, played_at = NULL
        WHERE id = ? AND session_id = ?
      `).run(approvedAt, target.id, session.id)

      await database.prepare('UPDATE music_sessions SET current_request_id = ? WHERE id = ?')
        .run(target.id, session.id)

      return 'ok'
    })
    if (outcome === 'missingSession') return response.status(404).json({ error: 'This music request session could not be found.' })
    if (outcome === 'missingRequest') return response.status(404).json({ error: 'This song request could not be found.' })
    response.json({ status: 'approved', approvedAt, currentRequestId: request.params.requestId })
  })

  app.post('/api/music/sessions/:sessionId/requests/:requestId/reject', requireUser, async (request, response) => {
    const result = await inTransaction(async () => {
      const session = await getSessionForOwner(request.params.sessionId, request.user)
      if (!session) return 'missingSession'
      const update = await database.prepare(`
        UPDATE music_requests
        SET status = 'rejected'
        WHERE id = ? AND session_id = ?
      `).run(request.params.requestId, session.id)
      if (update.changes === 0) return 'missingRequest'
      let currentRequestId = session.currentRequestId || null
      if (currentRequestId === request.params.requestId) {
        await database.prepare('UPDATE music_sessions SET current_request_id = NULL WHERE id = ? AND current_request_id = ?')
          .run(session.id, request.params.requestId)
        currentRequestId = null
      }
      return { currentRequestId }
    })
    if (result === 'missingSession') return response.status(404).json({ error: 'This music request session could not be found.' })
    if (result === 'missingRequest') return response.status(404).json({ error: 'This song request could not be found.' })
    response.json({ status: 'rejected', currentRequestId: result.currentRequestId })
  })

  app.post('/api/music/sessions/:sessionId/requests/:requestId/played', requireUser, async (request, response) => {
    const playedAt = new Date().toISOString()
    const result = await inTransaction(async () => {
      const session = await getSessionForOwner(request.params.sessionId, request.user)
      if (!session) return 'missingSession'
      const update = await database.prepare(`
        UPDATE music_requests
        SET status = 'played', played_at = ?
        WHERE id = ? AND session_id = ?
      `).run(playedAt, request.params.requestId, session.id)
      if (update.changes === 0) return 'missingRequest'
      let currentRequestId = session.currentRequestId || null
      if (currentRequestId === request.params.requestId) {
        await database.prepare('UPDATE music_sessions SET current_request_id = NULL WHERE id = ? AND current_request_id = ?')
          .run(session.id, request.params.requestId)
        currentRequestId = null
      }
      return { currentRequestId }
    })
    if (result === 'missingSession') return response.status(404).json({ error: 'This music request session could not be found.' })
    if (result === 'missingRequest') return response.status(404).json({ error: 'This song request could not be found.' })
    response.json({ status: 'played', playedAt, currentRequestId: result.currentRequestId })
  })

  app.post('/api/music/sessions/:sessionId/requests/:requestId/remove', requireUser, async (request, response) => {
    const result = await inTransaction(async () => {
      const session = await getSessionForOwner(request.params.sessionId, request.user)
      if (!session) return 'missingSession'
      const update = await database.prepare(`
        UPDATE music_requests
        SET status = 'pending', approved_at = NULL
        WHERE id = ? AND session_id = ? AND status = 'approved'
      `).run(request.params.requestId, session.id)
      if (update.changes === 0) return 'missingRequest'
      let currentRequestId = session.currentRequestId || null
      if (currentRequestId === request.params.requestId) {
        await database.prepare('UPDATE music_sessions SET current_request_id = NULL WHERE id = ? AND current_request_id = ?')
          .run(session.id, request.params.requestId)
        currentRequestId = null
      }
      return { currentRequestId }
    })
    if (result === 'missingSession') return response.status(404).json({ error: 'This music request session could not be found.' })
    if (result === 'missingRequest') return response.status(404).json({ error: 'This approved song request could not be found.' })
    response.json({ status: 'pending', currentRequestId: result.currentRequestId })
  })

  function ensureDeviceId(request, response) {
    const existingDeviceId = getCookie(request, DEVICE_COOKIE_NAME)
    if (DEVICE_ID_PATTERN.test(existingDeviceId)) return existingDeviceId
    const generatedDeviceId = randomBytes(24).toString('base64url')
    response.append('Set-Cookie', `${DEVICE_COOKIE_NAME}=${generatedDeviceId}; Path=/; HttpOnly; Max-Age=${7 * 24 * 60 * 60}${cookieSecurityFlags(request)}`)
    return generatedDeviceId
  }

  app.get('/api/music/join/:token/status', async (request, response) => {
    const token = request.params.token
    if (!TOKEN_PATTERN.test(token)) return response.status(404).end()
    const row = await getSessionForJoin(token)
    if (!row || row.closedAt) return response.status(404).end()

    const deviceId = ensureDeviceId(request, response)
    const deviceHash = hashSessionToken(deviceId)
    const existing = await database.prepare(`
      SELECT id, song_name AS songName, artist, requestor_name AS requestorName, status, created_at AS createdAt
      FROM music_requests
      WHERE session_id = ? AND device_token_hash = ?
      LIMIT 1
    `).get(row.id, deviceHash)

    response.set('Cache-Control', 'no-store').json({
      title: row.title || 'Music Request',
      paused: Boolean(row.paused),
      hasBanner: Boolean(row.hasBanner),
      bannerUrl: row.hasBanner ? `/api/music/join/${encodeURIComponent(token)}/banner` : null,
      alreadySubmitted: Boolean(existing),
      submittedRequest: existing || null,
    })
  })

  app.post('/api/music/join/:token', rateLimitSubmission.guardIpFlood, async (request, response) => {
    const token = request.params.token
    if (!TOKEN_PATTERN.test(token)) return response.status(404).json({ error: 'This music request link is invalid.' })
    const session = await getSessionForJoin(token)
    if (!session || session.closedAt) {
      return response.status(404).json({ error: 'This music request session has ended.' })
    }
    if (session.paused) {
      return response.status(423).json({ error: 'The host has paused new song requests. Please try again shortly.' })
    }

    const songName = sanitizeText(request.body?.songName)
    const artist = sanitizeText(request.body?.artist)
    const requestorName = sanitizeText(request.body?.requestorName)

    const fieldErrors = {}
    if (!songName) fieldErrors.songName = 'Enter the name of the song.'
    else if (songName.length > SONG_NAME_MAX) fieldErrors.songName = `Song name must be ${SONG_NAME_MAX} characters or fewer.`

    if (!artist) fieldErrors.artist = 'Enter the artist name.'
    else if (artist.length > ARTIST_MAX) fieldErrors.artist = `Artist name must be ${ARTIST_MAX} characters or fewer.`

    if (!requestorName) fieldErrors.requestorName = 'Enter your name.'
    else if (requestorName.length > REQUESTOR_NAME_MAX) fieldErrors.requestorName = `Your name must be ${REQUESTOR_NAME_MAX} characters or fewer.`

    if (Object.keys(fieldErrors).length > 0) {
      const firstError = fieldErrors.songName || fieldErrors.artist || fieldErrors.requestorName
      return response.status(400).json({ error: firstError, fieldErrors })
    }

    const deviceId = ensureDeviceId(request, response)
    const deviceHash = hashSessionToken(deviceId)

    const id = randomUUID()
    const createdAt = new Date().toISOString()
    const outcome = await inTransaction(async () => {
      const current = await database.prepare('SELECT id, closed_at AS closedAt, paused FROM music_sessions WHERE id = ?').get(session.id)
      if (!current || current.closedAt) return { status: 'closed' }
      if (current.paused) return { status: 'paused' }

      const existing = await database.prepare(`
        SELECT id, song_name AS songName, artist, requestor_name AS requestorName, status, created_at AS createdAt
        FROM music_requests
        WHERE session_id = ? AND device_token_hash = ?
        LIMIT 1
      `).get(session.id, deviceHash)
      if (existing) return { status: 'duplicate', existing }

      try {
        await database.prepare(`
          INSERT INTO music_requests (id, session_id, song_name, artist, requestor_name, device_token_hash, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
        `).run(id, session.id, songName, artist, requestorName, deviceHash, createdAt)
      } catch (caught) {
        const message = String(caught?.message || '')
        if (caught?.code === 'ER_DUP_ENTRY' || message.includes('UNIQUE constraint')) {
          const raced = await database.prepare(`
            SELECT id, song_name AS songName, artist, requestor_name AS requestorName, status, created_at AS createdAt
            FROM music_requests
            WHERE session_id = ? AND device_token_hash = ?
            LIMIT 1
          `).get(session.id, deviceHash)
          return { status: 'duplicate', existing: raced || null }
        }
        throw caught
      }
      return { status: 'created' }
    })

    if (outcome.status === 'closed') return response.status(404).json({ error: 'This music request session has ended.' })
    if (outcome.status === 'paused') return response.status(423).json({ error: 'The host has paused new song requests. Please try again shortly.' })
    if (outcome.status === 'duplicate') {
      return response.status(409).json({
        error: 'You have already submitted a song request for this session.',
        alreadySubmitted: true,
        submittedRequest: outcome.existing || null,
      })
    }

    if (!rateLimitSubmission.consumeDeviceQuota(request, response, { getCookie, cookieSecurityFlags })) return

    response.status(201).json({
      id,
      status: 'pending',
      songName,
      artist,
      requestorName,
      createdAt,
    })
  })

  async function requireMusicDisplay(request, response, next) {
    response.set('Cache-Control', 'no-store')
    const token = request.get('X-Music-Display-Token') || request.query.token
    if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) {
      return response.status(403).json({ error: 'This live-screen link is invalid. Copy a new OBS URL from the host screen.' })
    }
    const hash = hashSessionToken(token)
    const session = await database.prepare(`
      SELECT id, title, owner_user_id AS ownerUserId, paused, closed_at AS closedAt,
        rotation_seconds AS rotationSeconds, current_request_id AS currentRequestId,
        display_image_1 IS NOT NULL AS hasDisplayImage1,
        display_image_2 IS NOT NULL AS hasDisplayImage2
      FROM music_sessions
      WHERE id = ? AND (display_token_hash = ? OR id IN (
        SELECT session_id FROM music_session_links WHERE display_token_hash = ?
      ))
    `).get(request.params.sessionId, hash, hash)
    if (!session) return response.status(404).json({ error: 'This live-screen link is invalid.' })
    request.musicDisplaySession = session
    request.musicDisplayToken = token
    next()
  }

  app.get('/api/music/display/:sessionId/image/:slot', requireMusicDisplay, async (request, response) => {
    return sendDisplayCornerImage(request.musicDisplaySession.id, request.params.slot, response)
  })

  app.get('/api/music/display/:sessionId/requests', requireMusicDisplay, async (request, response) => {
    const session = request.musicDisplaySession
    const currentRequest = session.currentRequestId
      ? await database.prepare(`
          SELECT id, song_name AS songName, artist, requestor_name AS requestorName, approved_at AS approvedAt
          FROM music_requests
          WHERE id = ? AND session_id = ? AND status = 'approved'
          LIMIT 1
        `).get(session.currentRequestId, session.id)
      : null
    response.json({
      currentRequest: currentRequest || null,
      title: session.title || 'Music Request',
      paused: Boolean(session.paused),
      closed: Boolean(session.closedAt),
      qrSession: await getDisplayQr(session),
      displayImage1Url: formatDisplayImageUrl(session.id, 1, Boolean(session.hasDisplayImage1), request.musicDisplayToken),
      displayImage2Url: formatDisplayImageUrl(session.id, 2, Boolean(session.hasDisplayImage2), request.musicDisplayToken),
    })
  })

  return {
    backfillLiveTokens,
    resolveThemeOwner,
    getSessionForJoin,
  }
}
