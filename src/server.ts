import express, { Request, Response } from 'express'
import path from 'path'
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
  GroupMetadata
} from '@whiskeysockets/baileys'
import { toDataURL } from 'qrcode'

type SendConfig = {
  message: string
  delayMs: number
  jitterMs: number
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

const app = express()
app.use(express.json())
app.use(express.static(path.join(process.cwd(), 'public')))

type SSEClient = { res: Response }
const clients: SSEClient[] = []
let lastQR: string | null = null
let isReady = false

function broadcast(type: string, data: any) {
  const payload = `event: ${type}\n` + `data: ${JSON.stringify(data)}\n\n`
  for (const c of clients) c.res.write(payload)
}

app.get('/events', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders()
  const client: SSEClient = { res }
  clients.push(client)
  const statusPayload = { ready: isReady, qrImage: lastQR }
  res.write(`event: status\n` + `data: ${JSON.stringify(statusPayload)}\n\n`)
  if (!isReady && lastQR) {
    res.write(`event: qr\n` + `data: ${JSON.stringify({ image: lastQR })}\n\n`)
  }
  req.on('close', () => {
    const i = clients.indexOf(client)
    if (i >= 0) clients.splice(i, 1)
  })
})

let sock: ReturnType<typeof makeWASocket> | null = null

async function createSocket() {
  const { state, saveCreds } = await useMultiFileAuthState('sessions/main')
  const { version } = await fetchLatestBaileysVersion()
  const s = makeWASocket({
    auth: state,
    version,
    browser: Browsers.windows('BulkGroups-UI'),
    printQRInTerminal: false
  })
  s.ev.on('creds.update', saveCreds)
  s.ev.on('connection.update', async (u) => {
    if (u.qr) {
      const img = await toDataURL(u.qr)
      lastQR = img
      isReady = false
      broadcast('qr', { image: img })
      broadcast('status', { ready: isReady, qrImage: lastQR })
    }
    if (u.connection === 'open') {
      isReady = true
      lastQR = null
      broadcast('ready', { ready: true })
      broadcast('status', { ready: isReady, qrImage: lastQR })
    } else if (u.connection === 'close') {
      isReady = false
      const code = (u.lastDisconnect?.error as any)?.output?.statusCode
      const loggedOut = code === DisconnectReason.loggedOut
      broadcast('closed', { loggedOut })
      broadcast('status', { ready: isReady, qrImage: lastQR })
      if (!loggedOut) {
        await sleep(1000)
        sock = await createSocket()
      }
    }
  })
  return s
}

function isMeParticipant(meId: string | undefined, p: GroupMetadata['participants'][number]) {
  if (!meId) return false
  if (p.id === meId) return true
  if (p.lid && p.lid === meId) return true
  if (p.phoneNumber && meId.includes(p.phoneNumber)) return true
  const bareMe = meId.split('@')[0].split(':')[0]
  if (p.phoneNumber && p.phoneNumber === bareMe) return true
  return false
}

async function getAdminGroups(s: ReturnType<typeof makeWASocket>) {
  const all = await s.groupFetchAllParticipating()
  const me = s.user?.id
  const groups = Object.values(all)
  return groups.filter((g: GroupMetadata) =>
    g.participants?.some(
      (p) =>
        isMeParticipant(me, p) && (p.isAdmin || p.isSuperAdmin || p.admin === 'admin' || p.admin === 'superadmin')
    )
  )
}

type GroupInfo = {
  id: string
  subject: string
  count: number
  isAdmin: boolean
  announce: boolean | undefined
  meta: GroupMetadata
}

async function getAllGroups(s: ReturnType<typeof makeWASocket>): Promise<GroupInfo[]> {
  const all = await s.groupFetchAllParticipating()
  const me = s.user?.id
  const groups = Object.values(all)
  return groups.map((g) => {
    const amAdmin = g.participants?.some(
      (p) => isMeParticipant(me, p) && (p.isAdmin || p.isSuperAdmin || p.admin === 'admin' || p.admin === 'superadmin')
    )
    return {
      id: g.id,
      subject: g.subject,
      count: g.participants?.length || 0,
      isAdmin: !!amAdmin,
      announce: g.announce,
      meta: g
    }
  })
}

async function sendBulkToGroups(
  s: ReturnType<typeof makeWASocket>,
  groups: GroupMetadata[],
  cfg: SendConfig
) {
  let sent = 0
  for (const g of groups) {
    try {
      await s.sendMessage(g.id, { text: cfg.message })
      sent++
      broadcast('progress', { sent, total: groups.length })
    } catch {}
    const jitter = cfg.jitterMs > 0 ? Math.floor(Math.random() * cfg.jitterMs) : 0
    await sleep(cfg.delayMs + jitter)
  }
  broadcast('done', { total: groups.length })
}

let sending = false
app.post('/send', async (req: Request, res: Response) => {
  if (!sock || !isReady) return res.status(400).json({ error: 'not_ready' })
  if (sending) return res.status(429).json({ error: 'in_progress' })
  const message = String(req.body?.message || '')
  const delayMs = Number(req.body?.delayMs)
  const jitterMs = Number(req.body?.jitterMs)
  const groupIds = Array.isArray(req.body?.groupIds) ? req.body.groupIds.map(String) : []
  if (!message) return res.status(400).json({ error: 'message_required' })
  if (!groupIds.length) return res.status(400).json({ error: 'groups_required' })
  const cfg: SendConfig = {
    message,
    delayMs: Number.isFinite(delayMs) ? delayMs : 250,
    jitterMs: Number.isFinite(jitterMs) ? jitterMs : 100
  }
  sending = true
  try {
    const all = await getAllGroups(sock)
    const selectedInfo = all.filter((g) => groupIds.includes(g.id))
    const allowedInfo = selectedInfo.filter((g) => (g.announce ? g.isAdmin : true))
    const selectedMeta = allowedInfo.map((g) => g.meta)
    broadcast('groups', { count: selectedMeta.length })
    await sendBulkToGroups(sock, selectedMeta, cfg)
    res.json({ ok: true, groups: selectedMeta.length, skipped: selectedInfo.length - selectedMeta.length })
  } catch (e) {
    res.status(500).json({ error: 'send_failed' })
  } finally {
    sending = false
  }
})

app.get('/status', (req: Request, res: Response) => {
  res.json({ ready: isReady })
})

app.get('/groups', async (req: Request, res: Response) => {
  if (!sock || !isReady) return res.status(400).json({ error: 'not_ready' })
  try {
    const groups = await getAllGroups(sock)
    const mapped = groups
      .sort((a, b) => Number(b.isAdmin) - Number(a.isAdmin) || a.subject.localeCompare(b.subject))
      .map((g) => ({ id: g.id, subject: g.subject, count: g.count, isAdmin: g.isAdmin, announce: !!g.announce }))
    res.json({ groups: mapped })
  } catch {
    res.status(500).json({ error: 'failed' })
  }
})

async function main() {
  sock = await createSocket()
  const port = Number(process.env.PORT || 3000)
  app.listen(port, () => {
    console.log(`http://localhost:${port}/`)
  })
}

main()
