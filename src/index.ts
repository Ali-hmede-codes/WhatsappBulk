import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
  GroupMetadata
} from '@whiskeysockets/baileys'

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

type SendConfig = {
  message: string
  delayMs: number
  jitterMs: number
}

async function createSocket() {
  const { state, saveCreds } = await useMultiFileAuthState('sessions/main')
  const { version } = await fetchLatestBaileysVersion()
  const sock = makeWASocket({
    auth: state,
    version,
    browser: Browsers.windows('BulkGroups'),
    printQRInTerminal: true
  })
  sock.ev.on('creds.update', saveCreds)
  return sock
}

async function getAdminGroups(sock: ReturnType<typeof makeWASocket>) {
  const all = await sock.groupFetchAllParticipating()
  const me = sock.user?.id
  const groups = Object.values(all)
  return groups.filter((g: GroupMetadata) =>
    g.participants?.some((p) => p.id === me && (p.admin === 'admin' || p.admin === 'superadmin'))
  )
}

async function sendBulkToGroups(
  sock: ReturnType<typeof makeWASocket>,
  groups: GroupMetadata[],
  cfg: SendConfig
) {
  for (const g of groups) {
    try {
      await sock.sendMessage(g.id, { text: cfg.message })
    } catch {}
    const jitter = cfg.jitterMs > 0 ? Math.floor(Math.random() * cfg.jitterMs) : 0
    await sleep(cfg.delayMs + jitter)
  }
}

async function start(cfg: SendConfig) {
  let sock = await createSocket()
  let reconnectAttempts = 0
  const maxReconnectAttempts = 5

  sock.ev.on('connection.update', async (update) => {
    const connection = update.connection
    const lastDisconnect = update.lastDisconnect
    if (connection === 'open') {
      const groups = await getAdminGroups(sock)
      await sendBulkToGroups(sock, groups, cfg)
      process.exit(0)
    } else if (connection === 'close') {
      const statusCode = (lastDisconnect?.error as any)?.output?.statusCode
      const loggedOut = statusCode === DisconnectReason.loggedOut
      if (!loggedOut && reconnectAttempts < maxReconnectAttempts) {
        reconnectAttempts++
        const backoff = Math.min(1000 * 2 ** reconnectAttempts, 15000)
        await sleep(backoff)
        sock = await createSocket()
      } else {
        process.exit(1)
      }
    }
  })
}

function parseArgs(): SendConfig {
  const args = process.argv.slice(2)
  const get = (flag: string) => {
    const i = args.indexOf(flag)
    return i !== -1 && args[i + 1] ? args[i + 1] : undefined
  }
  const message = get('--message') ?? 'Hello'
  const delayMs = Number(get('--delay'))
  const jitterMs = Number(get('--jitter'))
  return {
    message,
    delayMs: Number.isFinite(delayMs) ? delayMs : 200,
    jitterMs: Number.isFinite(jitterMs) ? jitterMs : 0
  }
}

start(parseArgs())

