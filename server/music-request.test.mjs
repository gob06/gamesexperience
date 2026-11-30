import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

test('QR Music Request enforces auth, validation, rate limits, moderation privacy, and restart persistence', { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'roomvote-music-test-'))
  const filename = path.join(directory, 'test.sqlite')
  const listener = net.createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = listener.address().port
  await new Promise((resolve) => listener.close(resolve))

  const startServer = () => spawn(process.execPath, ['server/index.js'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: {
      ...process.env,
      PORT: String(port),
      DB_DRIVER: 'sqlite',
      SQLITE_PATH: filename,
      DATA_DIR: directory,
      MUSIC_DEVICE_RATE_LIMIT_PER_MINUTE: '4',
      MUSIC_IP_RATE_LIMIT_PER_MINUTE: '100',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let server = startServer()
  let logs = ''
  let database
  server.stdout.on('data', (chunk) => { logs += chunk })
  server.stderr.on('data', (chunk) => { logs += chunk })

  t.after(async () => {
    database?.close()
    if (server.exitCode === null) {
      const exited = once(server, 'exit')
      server.kill()
      await exited
    }
    await rm(directory, { recursive: true, force: true })
  })

  const base = `http://127.0.0.1:${port}`
  async function waitForServer() {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (server.exitCode !== null) assert.fail(`Test server exited: ${logs}`)
      try {
        if ((await fetch(`${base}/api/auth/status`)).ok) return
      } catch (error) {
        if (attempt === 99) throw new Error(`Test server did not start: ${logs}`, { cause: error })
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.fail(`Test server did not become ready: ${logs}`)
  }
  await waitForServer()

  const json = () => ({ 'Content-Type': 'application/json' })
  const setup = await fetch(`${base}/api/auth/setup`, {
    method: 'POST',
    headers: json(),
    body: JSON.stringify({ username: 'superhost', password: randomBytes(24).toString('hex') }),
  })
  assert.equal(setup.status, 201)
  const superCookie = setup.headers.get('set-cookie').split(';')[0]

  const createHost = async (username, role) => {
    const pw = randomBytes(24).toString('hex')
    const res = await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: { Cookie: superCookie, ...json() },
      body: JSON.stringify({ username, password: pw, role }),
    })
    assert.equal(res.status, 201)
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: json(),
      body: JSON.stringify({ username, password: pw }),
    })
    assert.equal(login.status, 200)
    return login.headers.get('set-cookie').split(';')[0]
  }

  const hostACookie = await createHost('dj-alpha', 'host')
  const hostBCookie = await createHost('dj-bravo', 'host')

  // Host A creates a session with QR logo, audience page image, and left/right OBS display corner images
  const pngBytes = (marker) => Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]),
    Buffer.from(marker),
  ])
  const qrLogoPng = pngBytes('QR_LOGO')
  const bannerPng = pngBytes('BANNER_IMG')
  const leftPng = pngBytes('LEFT_TOP_IMG')
  const rightPng = pngBytes('RIGHT_TOP_IMG')

  assert.equal((await fetch(`${base}/api/music/sessions`, { method: 'POST', headers: json(), body: '{}' })).status, 401)

  const invalidImageForm = new FormData()
  invalidImageForm.append('title', 'Invalid')
  invalidImageForm.append('banner', new Blob([Buffer.from('not-an-image')], { type: 'image/png' }), 'bad.png')
  assert.equal((await fetch(`${base}/api/music/sessions`, { method: 'POST', headers: { Cookie: hostACookie }, body: invalidImageForm })).status, 400)

  const createForm = new FormData()
  createForm.append('title', '  Friday   Night Lounge  ')
  createForm.append('qrLogo', new Blob([qrLogoPng], { type: 'image/png' }), 'qr-logo.png')
  createForm.append('banner', new Blob([bannerPng], { type: 'image/png' }), 'banner.png')
  createForm.append('displayImage1', new Blob([leftPng], { type: 'image/png' }), 'left.png')
  createForm.append('displayImage2', new Blob([rightPng], { type: 'image/png' }), 'right.png')
  const created = await fetch(`${base}/api/music/sessions`, {
    method: 'POST',
    headers: { Cookie: hostACookie },
    body: createForm,
  })
  assert.equal(created.status, 201)
  const session = await created.json()
  assert.equal(session.title, 'Friday Night Lounge')
  assert.match(session.joinToken, /^[A-Za-z0-9_-]{43}$/)
  assert.match(session.displayToken, /^[A-Za-z0-9_-]{43}$/)
  assert.notEqual(session.joinToken, session.displayToken)
  assert.ok(session.qrLogoUrl)
  assert.ok(session.bannerUrl)
  assert.ok(session.displayImage1Url)
  assert.ok(session.displayImage2Url)

  // Tokens are hashed at rest
  database = new DatabaseSync(filename)
  const row = database.prepare('SELECT join_token_hash, display_token_hash FROM music_sessions WHERE id = ?').get(session.id)
  assert.equal(row.join_token_hash.length, 64)
  assert.equal(row.display_token_hash.length, 64)
  assert.notEqual(row.join_token_hash, session.joinToken)
  assert.notEqual(row.display_token_hash, session.displayToken)

  // Host B cannot access or manage Host A's session
  assert.equal((await (await fetch(`${base}/api/music/sessions`, { headers: { Cookie: hostBCookie } })).json()).sessions.length, 0)
  for (const [suffix, method] of [['links', 'POST'], ['requests', 'GET'], ['pause', 'POST'], ['show-qr', 'POST'], ['close', 'POST']]) {
    assert.equal((await fetch(`${base}/api/music/sessions/${session.id}/${suffix}`, { method, headers: { Cookie: hostBCookie, ...json() }, body: method === 'POST' ? '{}' : undefined })).status, 404, suffix)
  }
  assert.equal((await fetch(`${base}/api/music/sessions/${session.id}`, { method: 'DELETE', headers: { Cookie: hostBCookie } })).status, 404)

  // Theme resolution for public join and token-authenticated display
  assert.equal((await fetch(`${base}/api/theme?kind=music-join&id=${session.joinToken}`)).status, 200)
  assert.equal((await fetch(`${base}/api/theme?kind=music-display&id=${session.id}`)).status, 404)
  assert.equal((await fetch(`${base}/api/theme?kind=music-display&id=${session.id}`, { headers: { 'X-Music-Display-Token': session.displayToken } })).status, 200)

  // Invalid links / bad tokens fail safely
  assert.equal((await fetch(`${base}/api/music/join/bad-token/status`)).status, 404)
  assert.equal((await fetch(`${base}/api/music/display/${session.id}/requests`)).status, 403)
  assert.equal((await fetch(`${base}/api/music/display/${session.id}/requests`, { headers: { 'X-Music-Display-Token': session.joinToken } })).status, 404)

  // Audience status check issues guest device cookie (for venue Wi-Fi device isolation) and reports audience banner
  const statusA = await fetch(`${base}/api/music/join/${session.joinToken}/status`)
  assert.equal(statusA.status, 200)
  const statusABody = await statusA.json()
  assert.equal(statusABody.alreadySubmitted, false)
  assert.equal(statusABody.hasBanner, true)
  assert.equal(statusABody.bannerUrl, `/api/music/join/${session.joinToken}/banner`)
  assert.deepEqual(Buffer.from(await (await fetch(`${base}${statusABody.bannerUrl}`)).arrayBuffer()), bannerPng)
  assert.deepEqual(Buffer.from(await (await fetch(`${base}${session.qrLogoUrl}`)).arrayBuffer()), qrLogoPng)
  const deviceACookie = statusA.headers.get('set-cookie').split(';')[0]
  const statusB = await fetch(`${base}/api/music/join/${session.joinToken}/status`)
  assert.equal(statusB.status, 200)
  const deviceBCookie = statusB.headers.get('set-cookie').split(';')[0]
  const statusC = await fetch(`${base}/api/music/join/${session.joinToken}/status`)
  assert.equal(statusC.status, 200)
  const deviceCCookie = statusC.headers.get('set-cookie').split(';')[0]
  assert.notEqual(deviceACookie, deviceBCookie)
  assert.notEqual(deviceBCookie, deviceCCookie)

  // Client/server validation: blank, whitespace-only, over-limit rejected
  for (const badPayload of [
    { songName: '   ', artist: 'Daft Punk', requestorName: 'Alex' },
    { songName: 'One More Time', artist: '', requestorName: 'Alex' },
    { songName: 'One More Time', artist: 'Daft Punk', requestorName: '\t\n ' },
    { songName: 'S'.repeat(101), artist: 'Daft Punk', requestorName: 'Alex' },
    { songName: 'One More Time', artist: 'A'.repeat(101), requestorName: 'Alex' },
    { songName: 'One More Time', artist: 'Daft Punk', requestorName: 'R'.repeat(51) },
  ]) {
    const bad = await fetch(`${base}/api/music/join/${session.joinToken}`, {
      method: 'POST',
      headers: { Cookie: deviceACookie, ...json() },
      body: JSON.stringify(badPayload),
    })
    assert.equal(bad.status, 400)
    const body = await bad.json()
    assert.ok(body.error && body.fieldErrors)
  }

  // Valid submission sanitizes whitespace & control chars and lands in Pending
  const subRes = await fetch(`${base}/api/music/join/${session.joinToken}`, {
    method: 'POST',
    headers: { Cookie: deviceACookie, ...json() },
    body: JSON.stringify({
      songName: '  Bohemian\u0007   Rhapsody  ',
      artist: '  Queen\n ',
      requestorName: '  Freddie   M  ',
    }),
  })
  assert.equal(subRes.status, 201)
  const req1 = await subRes.json()
  assert.equal(req1.status, 'pending')
  assert.equal(req1.songName, 'Bohemian Rhapsody')
  assert.equal(req1.artist, 'Queen')
  assert.equal(req1.requestorName, 'Freddie M')

  // 1 song submission per audience: reloading /status shows alreadySubmitted and 2nd POST returns 409
  const statusAAfter = await (await fetch(`${base}/api/music/join/${session.joinToken}/status`, { headers: { Cookie: deviceACookie } })).json()
  assert.equal(statusAAfter.alreadySubmitted, true)
  assert.equal(statusAAfter.submittedRequest.songName, 'Bohemian Rhapsody')
  const secondA = await fetch(`${base}/api/music/join/${session.joinToken}`, {
    method: 'POST',
    headers: { Cookie: deviceACookie, ...json() },
    body: JSON.stringify({ songName: 'Another Song', artist: 'Queen', requestorName: 'Freddie M' }),
  })
  assert.equal(secondA.status, 409)
  const secondABody = await secondA.json()
  assert.equal(secondABody.alreadySubmitted, true)
  assert.equal(secondABody.submittedRequest.id, req1.id)

  // Host A uploads a music ad video; audience playback resolves to Host A's video and Host B cannot see it
  const musicVideoBytes = Buffer.alloc(24)
  musicVideoBytes.writeUInt32BE(24, 0)
  musicVideoBytes.write('ftypisom', 4, 'ascii')
  musicVideoBytes.write('MUSIC_AD', 16, 'ascii')
  const videoForm = new FormData()
  videoForm.append('video', new Blob([musicVideoBytes], { type: 'video/mp4' }), 'music-ad.mp4')
  const uploadAd = await fetch(`${base}/api/admin/ad-videos/music`, { method: 'PUT', headers: { Cookie: hostACookie }, body: videoForm })
  assert.equal(uploadAd.status, 200)
  const hostBVideos = await (await fetch(`${base}/api/admin/ad-videos`, { headers: { Cookie: hostBCookie } })).json()
  assert.equal(hostBVideos.music.available, false)
  const audienceAdMeta = await (await fetch(`${base}/api/ad-videos/music?id=${encodeURIComponent(session.joinToken)}`)).json()
  assert.equal(audienceAdMeta.available, true)
  const audienceAdFile = await fetch(`${base}${audienceAdMeta.url}`)
  assert.equal(audienceAdFile.status, 200)
  assert.deepEqual(Buffer.from(await audienceAdFile.arrayBuffer()), musicVideoBytes)

  // Host sees Pending request; OBS display shows only QR (currentRequest === null)
  const hostQueue1 = await (await fetch(`${base}/api/music/sessions/${session.id}/requests`, { headers: { Cookie: hostACookie } })).json()
  assert.equal(hostQueue1.requests.length, 1)
  assert.equal(hostQueue1.requests[0].status, 'pending')
  assert.equal(hostQueue1.currentRequestId, null)

  const displayHeaders = { 'X-Music-Display-Token': session.displayToken }
  const obs1 = await (await fetch(`${base}/api/music/display/${session.id}/requests`, { headers: displayHeaders })).json()
  assert.equal(obs1.currentRequest, null)
  assert.equal(obs1.qrSession.id, session.id)
  assert.ok(obs1.displayImage1Url && obs1.displayImage2Url)
  assert.deepEqual(Buffer.from(await (await fetch(`${base}${obs1.displayImage1Url}`)).arrayBuffer()), leftPng)
  assert.deepEqual(Buffer.from(await (await fetch(`${base}${obs1.displayImage2Url}`)).arrayBuffer()), rightPng)
  assert.equal((await fetch(`${base}/api/music/display/${session.id}/image/1`)).status, 403)
  assert.equal((await fetch(`${base}/api/music/display/${session.id}/image/3?token=${session.displayToken}`)).status, 404)
  assert.deepEqual(Buffer.from(await (await fetch(`${base}/api/music/sessions/${session.id}/display-image/1`, { headers: { Cookie: hostACookie } })).arrayBuffer()), leftPng)
  assert.equal((await fetch(`${base}/api/music/sessions/${session.id}/display-image/1`, { headers: { Cookie: hostBCookie } })).status, 404)

  // Sibling audience devices B & C on the same venue Wi-Fi IP each succeed once independently
  const sub2 = await fetch(`${base}/api/music/join/${session.joinToken}`, {
    method: 'POST',
    headers: { Cookie: deviceBCookie, ...json() },
    body: JSON.stringify({ songName: 'Dreams', artist: 'Fleetwood Mac', requestorName: 'Stevie' }),
  })
  assert.equal(sub2.status, 201)
  const req2 = await sub2.json()

  const sub3 = await fetch(`${base}/api/music/join/${session.joinToken}`, {
    method: 'POST',
    headers: { Cookie: deviceCCookie, ...json() },
    body: JSON.stringify({ songName: 'Blinding Lights', artist: 'The Weeknd', requestorName: 'Abel' }),
  })
  assert.equal(sub3.status, 201)
  const req3 = await sub3.json()

  // Approve req1 -> appears on OBS; Reject pending req2 -> does NOT affect OBS display
  assert.equal((await fetch(`${base}/api/music/sessions/${session.id}/requests/${req1.id}/approve`, { method: 'POST', headers: { Cookie: hostACookie } })).status, 200)
  assert.equal((await fetch(`${base}/api/music/sessions/${session.id}/requests/${req2.id}/reject`, { method: 'POST', headers: { Cookie: hostACookie } })).status, 200)

  const obs2 = await (await fetch(`${base}/api/music/display/${session.id}/requests`, { headers: displayHeaders })).json()
  assert.equal(obs2.currentRequest.id, req1.id)
  assert.equal(obs2.currentRequest.songName, 'Bohemian Rhapsody')

  // Host B cannot moderate Host A's request
  assert.equal((await fetch(`${base}/api/music/sessions/${session.id}/requests/${req3.id}/approve`, { method: 'POST', headers: { Cookie: hostBCookie } })).status, 404)

  // Approving req3 replaces req1 on OBS and automatically marks req1 as Played
  assert.equal((await fetch(`${base}/api/music/sessions/${session.id}/requests/${req3.id}/approve`, { method: 'POST', headers: { Cookie: hostACookie } })).status, 200)
  const obs3 = await (await fetch(`${base}/api/music/display/${session.id}/requests`, { headers: displayHeaders })).json()
  assert.equal(obs3.currentRequest.id, req3.id)

  const hostQueueAfterSwap = await (await fetch(`${base}/api/music/sessions/${session.id}/requests`, { headers: { Cookie: hostACookie } })).json()
  assert.equal(hostQueueAfterSwap.currentRequestId, req3.id)
  assert.equal(hostQueueAfterSwap.requests.find((r) => r.id === req1.id).status, 'played')
  assert.equal(hostQueueAfterSwap.requests.find((r) => r.id === req3.id).status, 'approved')

  // Show QR clears current song, marks it Played, and returns OBS display to QR
  const showQrRes = await fetch(`${base}/api/music/sessions/${session.id}/show-qr`, { method: 'POST', headers: { Cookie: hostACookie } })
  assert.equal(showQrRes.status, 200)
  const obs4 = await (await fetch(`${base}/api/music/display/${session.id}/requests`, { headers: displayHeaders })).json()
  assert.equal(obs4.currentRequest, null)
  const hostQueueAfterQr = await (await fetch(`${base}/api/music/sessions/${session.id}/requests`, { headers: { Cookie: hostACookie } })).json()
  assert.equal(hostQueueAfterQr.currentRequestId, null)
  assert.equal(hostQueueAfterQr.requests.find((r) => r.id === req3.id).status, 'played')

  // Removing the currently showing request returns display to QR and sets request back to Pending
  assert.equal((await fetch(`${base}/api/music/sessions/${session.id}/requests/${req3.id}/approve`, { method: 'POST', headers: { Cookie: hostACookie } })).status, 200)
  assert.equal((await fetch(`${base}/api/music/sessions/${session.id}/requests/${req3.id}/remove`, { method: 'POST', headers: { Cookie: hostACookie } })).status, 200)
  const obsAfterRemove = await (await fetch(`${base}/api/music/display/${session.id}/requests`, { headers: displayHeaders })).json()
  assert.equal(obsAfterRemove.currentRequest, null)
  const hostQueueAfterRemove = await (await fetch(`${base}/api/music/sessions/${session.id}/requests`, { headers: { Cookie: hostACookie } })).json()
  assert.equal(hostQueueAfterRemove.requests.find((r) => r.id === req3.id).status, 'pending')

  // Re-approve req1 so it is showing during pause & restart tests
  assert.equal((await fetch(`${base}/api/music/sessions/${session.id}/requests/${req1.id}/approve`, { method: 'POST', headers: { Cookie: hostACookie } })).status, 200)

  // Device A can still submit 1 song in a DIFFERENT session (limit is 1 per session)
  const session2Res = await fetch(`${base}/api/music/sessions`, {
    method: 'POST',
    headers: { Cookie: hostACookie, ...json() },
    body: JSON.stringify({ title: 'Afterparty' }),
  })
  assert.equal(session2Res.status, 201)
  const session2 = await session2Res.json()
  assert.equal((await fetch(`${base}/api/music/join/${session2.joinToken}`, {
    method: 'POST',
    headers: { Cookie: deviceACookie, ...json() },
    body: JSON.stringify({ songName: 'Afterparty Track', artist: 'DJ', requestorName: 'Guest A' }),
  })).status, 201)

  // Pause blocks new submissions cleanly with 423
  const statusD = await fetch(`${base}/api/music/join/${session.joinToken}/status`)
  const deviceDCookie = statusD.headers.get('set-cookie').split(';')[0]
  await fetch(`${base}/api/music/sessions/${session.id}/pause`, {
    method: 'POST',
    headers: { Cookie: hostACookie, ...json() },
    body: JSON.stringify({ paused: true }),
  })
  assert.equal((await fetch(`${base}/api/music/join/${session.joinToken}`, {
    method: 'POST',
    headers: { Cookie: deviceDCookie, ...json() },
    body: JSON.stringify({ songName: 'While Paused', artist: 'Band', requestorName: 'Guest D' }),
  })).status, 423)

  // Server restart retains session & current OBS request
  const exited = once(server, 'exit')
  server.kill()
  await exited
  server = startServer()
  server.stdout.on('data', (chunk) => { logs += chunk })
  server.stderr.on('data', (chunk) => { logs += chunk })
  await waitForServer()

  const obsAfterRestart = await (await fetch(`${base}/api/music/display/${session.id}/requests`, { headers: displayHeaders })).json()
  assert.equal(obsAfterRestart.currentRequest.songName, 'Bohemian Rhapsody')
  assert.equal(obsAfterRestart.paused, true)

  // Cannot delete open session; closing blocks new submissions while currently showing song stays until cleared
  assert.equal((await fetch(`${base}/api/music/sessions/${session.id}`, { method: 'DELETE', headers: { Cookie: hostACookie } })).status, 409)
  assert.equal((await fetch(`${base}/api/music/sessions/${session.id}/close`, { method: 'POST', headers: { Cookie: hostACookie } })).status, 204)
  assert.equal((await fetch(`${base}/api/music/join/${session.joinToken}/status`)).status, 404)
  assert.equal((await fetch(`${base}/api/music/join/${session.joinToken}/banner`)).status, 404)
  assert.equal((await fetch(`${base}/api/music/join/${session.joinToken}`, {
    method: 'POST',
    headers: { Cookie: deviceBCookie, ...json() },
    body: JSON.stringify({ songName: 'After Close', artist: 'Band', requestorName: 'Guest B' }),
  })).status, 404)

  const obsWhileClosed = await (await fetch(`${base}/api/music/display/${session.id}/requests`, { headers: displayHeaders })).json()
  assert.equal(obsWhileClosed.closed, true)
  assert.equal(obsWhileClosed.currentRequest.id, req1.id)

  assert.equal((await fetch(`${base}/api/music/sessions/${session.id}/show-qr`, { method: 'POST', headers: { Cookie: hostACookie } })).status, 200)
  const obsClosedCleared = await (await fetch(`${base}/api/music/display/${session.id}/requests`, { headers: displayHeaders })).json()
  assert.equal(obsClosedCleared.currentRequest, null)

  assert.equal((await fetch(`${base}/api/music/sessions/${session.id}`, { method: 'DELETE', headers: { Cookie: hostACookie } })).status, 204)
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM music_requests WHERE session_id = ?').get(session.id).count, 0)
})
