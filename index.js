/**
 * dsh-gomoku — play Gomoku on gomoku.com from DeepSeek Harness.
 *
 * The plugin speaks the site's Socket.IO protocol directly (Engine.IO v4 over
 * WebSocket), so it replaces the web frontend instead of driving a browser.
 * It exposes model tools to create/join private rooms, inspect the 15x15
 * board, move, resign, request a rematch, and leave. Turn and result events
 * are delivered back to the owning Agent as non-human follow-up messages.
 *
 * No runtime dependencies: Node 22+ provides WebSocket and fetch globally.
 */
import { randomUUID } from 'node:crypto'

const BOARD_SIZE = 15
const SITE_ORIGIN = 'https://gomoku.com'
const WS_URL = 'wss://gomoku.com/socket.io/?EIO=4&transport=websocket'
const DEFAULT_NICKNAME = 'DSH'
const EMPTY = 0
const BLACK = 1
const WHITE = 2

const AUTH_INFO = Object.freeze({
  isAuthenticated: false,
  realUsername: null,
  hasAvatar: false,
  avatarUrl: null,
  isProfilePublic: false,
  clientDeviceType: 'Desktop',
})

const NO_PARAMS = Object.freeze({
  type: 'object',
  properties: {},
  additionalProperties: false,
})

/** Normalize and validate plugin configuration. */
function normalizeConfig(input) {
  const cfg = input !== null && typeof input === 'object' ? input : {}
  let nickname = typeof cfg.nickname === 'string' ? cfg.nickname.trim() : ''
  if (nickname === '') nickname = DEFAULT_NICKNAME
  if (nickname.length > 20) throw new Error('nickname 必须是 1 到 20 个字符')
  return { ...cfg, nickname }
}

/** Standard Schema surface consumed by Cordis when it resolves the row config. */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-gomoku',
    validate(input) {
      try {
        return { value: normalizeConfig(input) }
      } catch (error) {
        return { issues: [{ message: error instanceof Error ? error.message : String(error) }] }
      }
    },
  },
}

export const name = 'dsh-gomoku'
export const inject = ['tools', 'agents']

function emptyBoard() {
  return Array.from({ length: BOARD_SIZE }, () => Array(BOARD_SIZE).fill(EMPTY))
}

function normalizeBoard(input) {
  const board = emptyBoard()
  if (!Array.isArray(input)) return board
  for (let r = 0; r < BOARD_SIZE; r++) {
    const row = Array.isArray(input[r]) ? input[r] : []
    for (let c = 0; c < BOARD_SIZE; c++) {
      const value = Number(row[c])
      board[r][c] = value === BLACK || value === WHITE ? value : EMPTY
    }
  }
  return board
}

function countStones(board) {
  let n = 0
  for (const row of board) for (const cell of row) if (cell !== EMPTY) n++
  return n
}

function validCell(row, col) {
  return Number.isInteger(row) && Number.isInteger(col)
    && row >= 0 && row < BOARD_SIZE && col >= 0 && col < BOARD_SIZE
}

function validMove(move) {
  return move !== null && typeof move === 'object' && validCell(move.row, move.col)
}

function colorZh(color) {
  if (color === 'black') return '黑'
  if (color === 'white') return '白'
  return color || '未知'
}

function boardRows(board) {
  return board.map(row => row.map(cell => (cell === BLACK ? 'X' : cell === WHITE ? 'O' : '.')).join(''))
}

function stonesList(board) {
  const stones = []
  for (let r = 0; r < BOARD_SIZE; r++) {
    for (let c = 0; c < BOARD_SIZE; c++) {
      const cell = board[r][c]
      if (cell === EMPTY) continue
      stones.push({ row: r, col: c, color: cell === BLACK ? 'black' : 'white' })
    }
  }
  return stones
}

/** Human- and model-readable 15x15 board with coordinates and stone list. */
function boardText(board) {
  const lines = []
  lines.push('棋盘 15×15（row 0..14 从上到下；col 0..14 从左到右；X=黑棋，O=白棋，.=空位）')
  const header = '    ' + Array.from({ length: BOARD_SIZE }, (_, c) => String(c).padStart(2, ' ')).join(' ')
  lines.push(header)
  const rows = boardRows(board)
  for (let r = 0; r < BOARD_SIZE; r++) {
    const cells = rows[r].split('').map(ch => ch.padStart(2, ' ')).join(' ')
    lines.push(` ${String(r).padStart(2, ' ')} ${cells}`)
  }
  const stones = stonesList(board)
  const stoneText = stones.length === 0
    ? '无'
    : stones.map(s => `(${s.row},${s.col})=${s.color === 'black' ? '黑' : '白'}`).join(', ')
  lines.push(`已落子坐标 (row,col): ${stoneText}`)
  lines.push(`空位: 其余 ${BOARD_SIZE * BOARD_SIZE - stones.length} 个坐标（. 表示空位）`)
  return lines.join('\n')
}

function inviteUrl(roomId, token) {
  return `${SITE_ORIGIN}/zh-cn/online-battle/?room=${encodeURIComponent(roomId)}&token=${encodeURIComponent(token)}`
}

/** Extract room and token from a full invite URL, a query string, or a bare room code. */
function parseInvite(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === '') return { roomId: '', token: '' }
  try {
    const url = new URL(text)
    return {
      roomId: url.searchParams.get('room') || '',
      token: url.searchParams.get('token') || '',
    }
  } catch { /* not a URL; fall through */ }
  const queryAt = text.indexOf('?')
  if (queryAt >= 0) {
    const params = new URLSearchParams(text.slice(queryAt + 1))
    return { roomId: params.get('room') || '', token: params.get('token') || '' }
  }
  if (/^[A-Za-z0-9_-]+$/.test(text)) return { roomId: text, token: '' }
  return { roomId: '', token: '' }
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function resultText(outcome, data) {
  const reason = data && typeof data.reason === 'string' && data.reason ? `（${data.reason}）` : ''
  if (outcome === 'win') return `你赢了${reason}`
  if (outcome === 'lose') return `你输了${reason}`
  if (outcome === 'draw') return '平局'
  if (outcome === 'gone') return '对局已结束或房间已回收'
  return `对局结束${reason}`
}

class GomokuClient {
  constructor(ctx, config) {
    this.ctx = ctx
    this.nickname = config.nickname
    this.guestId = `g_${randomUUID()}`
    this.wsImpl = typeof globalThis.WebSocket === 'function' ? globalThis.WebSocket : undefined
    this.ws = null
    this.connected = false
    this.socketId = null
    this.connectPromise = null
    this.connectResolve = null
    this.connectReject = null
    this.connectTimer = null
    this.manualClose = false
    this.disposed = false
    this.reconnectTimer = null
    this.reconnectAttempts = 0
    this.needsRejoin = false
    this.heartbeatTimer = null
    this.turnCheckTimer = null
    this.room = null
    this.ownerSessionId = null
    this.pending = Object.create(null)
    this.lastTurnTriggerKey = null
    this.suppressEndTriggerForGame = null
    this.gameSeq = 0
  }

  log(...args) {
    try { this.ctx.logger?.info?.('gomoku:', ...args) } catch { /* logging is best effort */ }
  }

  warn(...args) {
    try { this.ctx.logger?.warn?.('gomoku:', ...args) } catch { /* logging is best effort */ }
  }

  newRoomState(overrides = {}) {
    return {
      roomId: null,
      accessToken: null,
      inviteUrl: null,
      isCreator: false,
      myColor: null,
      opponentName: null,
      opponentId: null,
      board: emptyBoard(),
      currentPlayer: 'black',
      moveNumber: 0,
      lastMove: null,
      gameActive: false,
      gameStarted: false,
      ended: false,
      result: null,
      status: 'idle',
      resumeToken: null,
      left: false,
      opponentDisconnected: false,
      rematchRequestedBy: null,
      gameId: 0,
      reconnecting: false,
      ...overrides,
    }
  }

  // ---------------------------------------------------------------- transport

  async resolveWebSocket() {
    if (this.wsImpl) return this.wsImpl
    try {
      const mod = await import('ws')
      this.wsImpl = mod.WebSocket ?? mod.default
    } catch {
      throw new Error('当前环境没有可用的 WebSocket 实现（需要 Node 22+ 或 ws 包）')
    }
    if (!this.wsImpl) throw new Error('当前环境没有可用的 WebSocket 实现')
    return this.wsImpl
  }

  async connect() {
    if (this.connected && this.ws) return
    if (this.connectPromise) return this.connectPromise
    this.manualClose = false
    const WS = await this.resolveWebSocket()
    this.connectPromise = new Promise((resolve, reject) => {
      this.connectResolve = resolve
      this.connectReject = reject
      let ws
      try {
        ws = new WS(WS_URL)
      } catch (error) {
        this.connectResolve = null
        this.connectReject = null
        reject(error)
        return
      }
      this.ws = ws
      this.connected = false
      ws.addEventListener('open', () => { /* wait for Engine.IO open packet */ })
      ws.addEventListener('message', (event) => {
        this.handleRaw(event.data).catch(error => this.warn('message handling failed', error))
      })
      ws.addEventListener('error', () => {
        this.rejectConnect(new Error('连接 gomoku.com 失败'))
      })
      ws.addEventListener('close', (event) => {
        this.handleSocketClosed(ws, event)
      })
      this.connectTimer = setTimeout(() => {
        this.rejectConnect(new Error('连接 gomoku.com 超时'))
        try { ws.close() } catch { /* ignore */ }
      }, 15000)
      this.connectTimer.unref?.()
    }).finally(() => {
      this.connectPromise = null
    })
    return this.connectPromise
  }

  rejectConnect(error) {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
    const reject = this.connectReject
    this.connectResolve = null
    this.connectReject = null
    if (reject) reject(error)
  }

  rawSend(packet) {
    try {
      if (this.ws && this.ws.readyState === 1) {
        this.ws.send(packet)
        return true
      }
    } catch { /* ignore */ }
    return false
  }

  send(event, payload) {
    if (!this.rawSend(`42${JSON.stringify([event, payload])}`)) {
      throw new Error('与 gomoku.com 的连接未就绪')
    }
  }

  async handleRaw(data) {
    let raw
    if (typeof data === 'string') raw = data
    else if (data && typeof data.text === 'function') raw = await data.text()
    else raw = String(data)
    if (raw === '') return

    if (raw === '2') {
      this.rawSend('3')
      return
    }
    if (raw[0] === '0') {
      this.rawSend(`40${JSON.stringify({ guestId: this.guestId, token: '', v: 2 })}`)
      return
    }
    if (raw.startsWith('40')) {
      let payload = {}
      try { payload = JSON.parse(raw.slice(2)) } catch { /* ignore */ }
      if (payload && typeof payload.sid === 'string') this.socketId = payload.sid
      this.connected = true
      this.reconnectAttempts = 0
      if (this.connectTimer) {
        clearTimeout(this.connectTimer)
        this.connectTimer = null
      }
      const resolve = this.connectResolve
      this.connectResolve = null
      this.connectReject = null
      if (resolve) resolve()
      this.onSocketConnected()
      return
    }
    if (raw.startsWith('42')) {
      const match = /^42(\d*)(.*)$/s.exec(raw)
      if (!match) return
      const ackId = match[1]
      let payload
      try { payload = JSON.parse(match[2]) } catch { return }
      if (!Array.isArray(payload) || payload.length === 0) return
      const [event, ...args] = payload
      if (event === 'liveness-ping' && ackId !== '') {
        this.rawSend(`43${ackId}[1]`)
      }
      this.handleEvent(String(event), args)
      return
    }
    if (raw.startsWith('41')) {
      this.handleSocketClosed(this.ws, { code: 1000, reason: 'server disconnect' })
      return
    }
    if (raw.startsWith('44')) {
      let message = 'Socket.IO 连接被拒绝'
      try {
        const parsed = JSON.parse(raw.slice(2))
        if (parsed && typeof parsed.message === 'string') message = parsed.message
      } catch { /* ignore */ }
      this.rejectConnect(new Error(message))
    }
  }

  onSocketConnected() {
    if (!this.needsRejoin || !this.room || this.room.left) return
    this.needsRejoin = false
    const r = this.room
    try {
      if (r.resumeToken) {
        this.send('join-game', {
          playerName: this.nickname,
          roomId: r.roomId,
          resumeToken: r.resumeToken,
          gameMode: 'gomoku',
        })
      } else if (r.roomId && r.accessToken) {
        this.send('join-game', this.joinGamePayload(r.roomId, r.accessToken))
      }
    } catch (error) {
      this.warn('rejoin failed', error)
      this.needsRejoin = true
      this.scheduleReconnect()
    }
  }

  handleSocketClosed(ws, event) {
    if (this.ws !== ws) return
    this.ws = null
    this.connected = false
    this.socketId = null
    this.stopHeartbeat()
    if (this.connectTimer) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
    this.rejectConnect(new Error('与 gomoku.com 的连接已断开'))
    this.rejectAllPending(new Error('与 gomoku.com 的连接已断开'))
    if (this.disposed || this.manualClose) return
    const r = this.room
    if (!r || r.left) return
    r.reconnecting = true
    this.needsRejoin = true
    this.scheduleReconnect()
  }

  scheduleReconnect() {
    if (this.reconnectTimer || this.disposed || this.manualClose) return
    const delay = Math.min(10000, 1000 * (2 ** Math.min(this.reconnectAttempts, 4)))
    this.reconnectAttempts++
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.disposed || this.manualClose || !this.needsRejoin) return
      this.connect().catch(() => this.scheduleReconnect())
    }, delay)
    this.reconnectTimer.unref?.()
  }

  joinGamePayload(roomId, accessToken) {
    return {
      playerName: this.nickname,
      isPrivate: true,
      roomId: roomId ?? null,
      accessToken: accessToken ?? null,
      authInfo: AUTH_INFO,
      spectateEnabled: false,
      gameMode: 'gomoku',
      assistedMode: null,
    }
  }

  // ------------------------------------------------------------ pending waits

  expect(name, timeoutMs, signal, timeoutMessage) {
    if (this.pending[name]) throw new Error('已有操作正在进行，请稍候')
    if (signal?.aborted) throw new Error('操作已取消')
    let entry
    const promise = new Promise((resolve, reject) => {
      entry = { resolve, reject, timer: null, signal, onAbort: null }
      this.pending[name] = entry
      entry.timer = setTimeout(() => {
        if (this.pending[name] === entry) {
          this.pending[name] = null
          reject(new Error(timeoutMessage))
        }
      }, timeoutMs)
      entry.timer.unref?.()
      if (signal) {
        entry.onAbort = () => {
          if (this.pending[name] === entry) {
            this.pending[name] = null
            clearTimeout(entry.timer)
            reject(new Error('操作已取消'))
          }
        }
        signal.addEventListener('abort', entry.onAbort, { once: true })
      }
    })
    return promise
  }

  settlePending(name, value, error) {
    const entry = this.pending[name]
    if (!entry) return false
    this.pending[name] = null
    clearTimeout(entry.timer)
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort)
    if (error) entry.reject(error)
    else entry.resolve(value)
    return true
  }

  clearPending(name) {
    const entry = this.pending[name]
    if (!entry) return
    this.pending[name] = null
    clearTimeout(entry.timer)
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort)
  }

  rejectAllPending(error) {
    for (const key of Object.keys(this.pending)) this.settlePending(key, undefined, error)
  }

  // ------------------------------------------------------------- game events

  handleEvent(event, args) {
    const data = args.length > 0 ? args[0] : undefined
    switch (event) {
      case 'room-joined': this.onRoomJoined(data); break
      case 'waiting-for-player': this.onWaitingForPlayer(); break
      case 'game-start': this.onGameStart(data); break
      case 'move-made': this.onMoveMade(data); break
      case 'turn-change': this.onTurnChange(data); break
      case 'game-end': this.onGameEnd(data); break
      case 'game-restart': this.onGameRestart(data); break
      case 'game-reset': this.onGameReset(); break
      case 'move-rejected': this.onMoveRejected(data); break
      case 'game-state-sync': this.onGameStateSync(data); break
      case 'room-error': this.onRoomError(data); break
      case 'name-validation-error': this.onNameValidationError(data); break
      case 'rematch-requested': this.onRematchRequested(data); break
      case 'rematch-pending': this.onRematchPending(data); break
      case 'rematch-declined': this.settlePending('rematch', { ok: false, declined: true, data }); break
      case 'rematch-expired': this.settlePending('rematch', { ok: false, expired: true, data }); break
      case 'rematch-error': this.settlePending('rematch', { ok: false, error: data }); break
      case 'player-disconnected': this.onPlayerDisconnected(data); break
      case 'player-reconnected': if (this.room) this.room.opponentDisconnected = false; break
      case 'resume-failed': this.onResumeFailed(data); break
      case 'spectate-consent-required': this.onSpectateConsent(data); break
      case 'chat-message':
      case 'player-idle':
      case 'player-idle-cleared':
      case 'no-contest-notice':
      case 'no-contest-cleared':
      case 'draw-offer-received':
      case 'draw-declined':
      case 'rating-update':
      case 'creator-reconnected':
      case 'room-info':
        break
      default:
        break
    }
  }

  onRoomJoined(data) {
    const d = data && typeof data === 'object' ? data : {}
    const r = this.room
    if (!r) return
    if (typeof d.roomId === 'string') r.roomId = d.roomId
    if (typeof d.accessToken === 'string' && d.accessToken) {
      r.accessToken = d.accessToken
      if (r.roomId) r.inviteUrl = inviteUrl(r.roomId, d.accessToken)
    }
    if (!r.ended && !r.gameStarted) r.status = 'waiting'
    this.settlePending('create', { ok: true, data: d })
  }

  onWaitingForPlayer() {
    const r = this.room
    if (!r) return
    if (!r.gameStarted) r.status = 'waiting'
  }

  onGameStart(data) {
    const d = data && typeof data === 'object' ? data : {}
    if (!this.room) this.room = this.newRoomState()
    const r = this.room
    if (typeof d.roomId === 'string') r.roomId = d.roomId
    if (typeof d.resumeToken === 'string' && d.resumeToken) r.resumeToken = d.resumeToken
    const players = Array.isArray(d.players) ? d.players : []
    const me = players.find(p => p && p.id === this.socketId) || players.find(p => p && p.name === this.nickname)
    const opp = players.find(p => p && p !== me) || null
    if (me) {
      r.myColor = me.color === 'black' || me.color === 'white' ? me.color : r.myColor
      if (typeof me.name === 'string' && me.name) r.nickname = me.name
    }
    if (opp) {
      r.opponentName = typeof opp.name === 'string' ? opp.name : null
      r.opponentId = typeof opp.id === 'string' ? opp.id : null
    }
    const isResume = d.resume === true
    if (!isResume) {
      r.board = Array.isArray(d.board) ? normalizeBoard(d.board) : emptyBoard()
      r.moveNumber = countStones(r.board)
      r.lastMove = null
      r.gameId = ++this.gameSeq
      r.ended = false
      r.result = null
      r.rematchRequestedBy = null
      this.lastTurnTriggerKey = null
      this.suppressEndTriggerForGame = null
    } else {
      r.board = normalizeBoard(d.board)
      r.moveNumber = typeof d.moveCount === 'number' ? d.moveCount : countStones(r.board)
      r.lastMove = validMove(d.lastMove) ? { row: d.lastMove.row, col: d.lastMove.col } : null
      if (!r.gameId) r.gameId = ++this.gameSeq
    }
    r.currentPlayer = d.currentPlayer === 'white' ? 'white' : 'black'
    r.gameActive = true
    r.gameStarted = true
    r.ended = false
    r.status = 'in_game'
    r.reconnecting = false
    r.opponentDisconnected = false
    this.startHeartbeat()
    const toolWaiting = Boolean(this.pending.join || this.pending.rematch)
    this.settlePending('join', { ok: true, data: d })
    this.settlePending('rematch', { ok: true, status: 'started', data: d })
    if (toolWaiting) return
    if (isResume) this.maybeTriggerTurn()
    else this.triggerGameStart()
  }

  onMoveMade(data) {
    const d = data && typeof data === 'object' ? data : {}
    const r = this.room
    if (!r) return
    if (validCell(d.row, d.col)) {
      if (d.stoneType === BLACK || d.stoneType === WHITE) r.board[d.row][d.col] = d.stoneType
      r.lastMove = { row: d.row, col: d.col }
      r.moveNumber = Math.max(r.moveNumber + 1, countStones(r.board))
    }
    if (d.stoneType === BLACK) r.currentPlayer = 'white'
    else if (d.stoneType === WHITE) r.currentPlayer = 'black'
    else r.currentPlayer = r.currentPlayer === 'black' ? 'white' : 'black'
    if (d.playerId === this.socketId) {
      r.opponentDisconnected = false
      this.settlePending('move', { ok: true, data: d })
    }
    // The server sends turn-change only when play continues (not after a
    // winning move), so the turn trigger is scheduled from onTurnChange.
  }

  onTurnChange(data) {
    const r = this.room
    if (!r) return
    const next = typeof data === 'string' ? data : (data && typeof data.currentPlayer === 'string' ? data.currentPlayer : null)
    if (next !== 'black' && next !== 'white') return
    r.currentPlayer = next
    this.scheduleTurnCheck()
  }

  scheduleTurnCheck() {
    if (this.turnCheckTimer) return
    this.turnCheckTimer = setTimeout(() => {
      this.turnCheckTimer = null
      this.maybeTriggerTurn()
    }, 40)
    this.turnCheckTimer.unref?.()
  }

  clearTurnCheck() {
    if (this.turnCheckTimer) {
      clearTimeout(this.turnCheckTimer)
      this.turnCheckTimer = null
    }
  }

  onGameEnd(data) {
    const d = data && typeof data === 'object' ? data : {}
    const r = this.room
    if (!r) return
    r.gameActive = false
    r.ended = true
    r.status = 'ended'
    r.result = this.buildResult(d)
    this.clearTurnCheck()
    this.stopHeartbeat()
    const hadPendingResign = Boolean(this.pending.resign)
    this.settlePending('move', { ok: false, ended: true, data: d })
    this.settlePending('resign', { ok: true, data: d })
    const suppressed = this.suppressEndTriggerForGame === r.gameId
    this.suppressEndTriggerForGame = null
    if (!suppressed && !hadPendingResign) this.trigger('game_end')
  }

  onGameRestart(data) {
    const d = data && typeof data === 'object' ? data : {}
    const r = this.room
    if (!r) return
    const players = Array.isArray(d.players) ? d.players : []
    const me = players.find(p => p && p.id === this.socketId) || players.find(p => p && p.name === this.nickname)
    const opp = players.find(p => p && p !== me) || null
    if (me) r.myColor = me.color === 'black' || me.color === 'white' ? me.color : r.myColor
    if (opp) {
      r.opponentName = typeof opp.name === 'string' ? opp.name : null
      r.opponentId = typeof opp.id === 'string' ? opp.id : null
    }
    r.board = normalizeBoard(d.boardState ?? d.board)
    r.currentPlayer = d.currentPlayer === 'white' ? 'white' : 'black'
    r.moveNumber = countStones(r.board)
    r.lastMove = null
    r.gameActive = true
    r.gameStarted = true
    r.ended = false
    r.result = null
    r.status = 'in_game'
    r.rematchRequestedBy = null
    r.opponentDisconnected = false
    r.gameId = ++this.gameSeq
    if (typeof d.resumeToken === 'string' && d.resumeToken) r.resumeToken = d.resumeToken
    this.lastTurnTriggerKey = null
    this.suppressEndTriggerForGame = null
    this.startHeartbeat()
    const toolWaiting = Boolean(this.pending.rematch)
    this.settlePending('rematch', { ok: true, status: 'started', data: d })
    if (!toolWaiting) this.triggerGameStart()
  }

  onGameReset() {
    const r = this.room
    if (!r) return
    r.board = emptyBoard()
    r.currentPlayer = 'black'
    r.moveNumber = 0
    r.lastMove = null
    r.gameActive = false
    r.gameStarted = false
    r.myColor = null
    r.opponentName = null
    r.opponentId = null
    r.status = 'waiting'
    r.ended = false
    r.result = null
    this.lastTurnTriggerKey = null
    this.clearTurnCheck()
    this.stopHeartbeat()
  }

  onMoveRejected(data) {
    const d = data && typeof data === 'object' ? data : {}
    const r = this.room
    if (!r) return
    if (Array.isArray(d.board)) r.board = normalizeBoard(d.board)
    if (d.currentPlayer === 'black' || d.currentPlayer === 'white') r.currentPlayer = d.currentPlayer
    if (typeof d.moveNumber === 'number') r.moveNumber = d.moveNumber
    if (validMove(d.lastMove)) r.lastMove = { row: d.lastMove.row, col: d.lastMove.col }
    if (typeof d.gameActive === 'boolean') r.gameActive = d.gameActive
    this.settlePending('move', {
      ok: false,
      rejected: { code: typeof d.code === 'string' ? d.code : 'UNKNOWN' },
      data: d,
    })
  }

  onGameStateSync(data) {
    const d = data && typeof data === 'object' ? data : {}
    const r = this.room
    if (!r) return
    if (d.code !== 'OK') {
      this.settlePending('state', { ok: false, code: typeof d.code === 'string' ? d.code : 'UNKNOWN', data: d })
      return
    }
    if (Array.isArray(d.board)) {
      r.board = normalizeBoard(d.board)
      r.moveNumber = typeof d.moveNumber === 'number' ? d.moveNumber : countStones(r.board)
      if (d.currentPlayer === 'black' || d.currentPlayer === 'white') r.currentPlayer = d.currentPlayer
      if (validMove(d.lastMove)) r.lastMove = { row: d.lastMove.row, col: d.lastMove.col }
      if (typeof d.gameActive === 'boolean') r.gameActive = d.gameActive
    }
    this.settlePending('state', { ok: true, data: d })
    this.maybeTriggerTurn()
  }

  onRoomError(data) {
    const message = typeof data === 'string'
      ? data
      : (data && typeof data.message === 'string' ? data.message : '未知房间错误')
    const error = new Error(`房间错误: ${message}`)
    const hadPending = Boolean(this.pending.create || this.pending.join || this.pending.rematch)
    this.settlePending('create', undefined, error)
    this.settlePending('join', undefined, error)
    this.settlePending('rematch', undefined, error)
    if (!hadPending && this.room && !this.room.left) {
      this.trigger('room_error', message)
    }
  }

  onNameValidationError(data) {
    const message = data && typeof data.message === 'string' ? data.message : '昵称未通过服务器校验，请修改配置中的 nickname'
    const error = new Error(`昵称错误: ${message}`)
    this.settlePending('create', undefined, error)
    this.settlePending('join', undefined, error)
  }

  onRematchRequested(data) {
    const d = data && typeof data === 'object' ? data : {}
    const r = this.room
    if (!r) return
    r.rematchRequestedBy = typeof d.by === 'string' ? d.by : null
    if (!this.pending.rematch) this.trigger('rematch_requested')
  }

  onRematchPending(data) {
    this.settlePending('rematch', { ok: true, status: 'requested', data })
  }

  onPlayerDisconnected(data) {
    const r = this.room
    if (!r) return
    const d = data && typeof data === 'object' ? data : {}
    if (typeof d.playerName === 'string' && d.playerName === this.nickname) return
    r.opponentDisconnected = true
  }

  onResumeFailed(data) {
    const r = this.room
    if (r) {
      r.ended = true
      r.gameActive = false
      r.status = 'ended'
      r.result = {
        outcome: 'gone',
        winner: null,
        loser: null,
        type: 'gone',
        reason: data && typeof data.reason === 'string' ? data.reason : null,
        text: resultText('gone', data),
      }
    }
    this.stopHeartbeat()
    this.trigger('resume_failed')
  }

  onSpectateConsent(data) {
    const d = data && typeof data === 'object' ? data : {}
    const roomId = typeof d.roomId === 'string' ? d.roomId : this.room?.roomId
    if (roomId && this.connected) {
      try { this.send('spectate-consent-response', { roomId, agreed: false }) } catch { /* ignore */ }
    }
  }

  // --------------------------------------------------------------- lifecycle

  startHeartbeat() {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      const r = this.room
      if (!r || !r.gameActive || r.ended || !this.connected) {
        this.stopHeartbeat()
        return
      }
      try {
        this.send('game-ping', { roomId: r.roomId, timestamp: new Date().toISOString() })
      } catch { /* reconnect handles it */ }
    }, 15000)
    this.heartbeatTimer.unref?.()
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  async leaveRoomInternal() {
    const r = this.room
    if (r && r.roomId && this.connected) {
      try { this.send('leave-room', { roomId: r.roomId }) } catch { /* ignore */ }
    }
    this.rejectAllPending(new Error('已离开房间'))
    this.clearTurnCheck()
    this.stopHeartbeat()
    this.manualClose = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.needsRejoin = false
    if (this.ws) {
      try { this.ws.close() } catch { /* ignore */ }
    }
    this.ws = null
    this.connected = false
    this.socketId = null
    this.room = null
    this.ownerSessionId = null
    this.lastTurnTriggerKey = null
    this.suppressEndTriggerForGame = null
    this.reconnectAttempts = 0
  }

  dispose() {
    this.disposed = true
    this.clearTurnCheck()
    this.stopHeartbeat()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.rejectAllPending(new Error('插件已卸载'))
    this.manualClose = true
    if (this.ws) {
      try { this.ws.close() } catch { /* ignore */ }
    }
    this.ws = null
    this.connected = false
    this.room = null
  }

  // ----------------------------------------------------------- triggers/text

  turnKey() {
    const r = this.room
    if (!r) return ''
    return `${r.roomId || ''}:${r.gameId}:${r.moveNumber}:${r.currentPlayer}`
  }

  maybeTriggerTurn() {
    const r = this.room
    if (!r || !r.gameActive || r.ended || !r.gameStarted) return
    if (!r.myColor || r.currentPlayer !== r.myColor) return
    if (this.pending.move) return
    const key = this.turnKey()
    if (this.lastTurnTriggerKey === key) return
    this.lastTurnTriggerKey = key
    this.trigger('your_turn')
  }

  triggerGameStart() {
    const r = this.room
    if (!r) return
    const myTurn = Boolean(r.gameActive && !r.ended && r.myColor && r.currentPlayer === r.myColor)
    if (myTurn) this.lastTurnTriggerKey = this.turnKey()
    this.trigger('game_start')
  }

  trigger(kind, detail) {
    const agent = this.ownerSessionId ? this.ctx.agents.get(this.ownerSessionId) : undefined
    if (!agent) return false
    const text = this.triggerText(kind, detail)
    const r = this.room
    let summary = '五子棋事件'
    if (kind === 'your_turn') summary = `五子棋：轮到你落子${r?.roomId ? `（房间 ${r.roomId}）` : ''}`
    else if (kind === 'game_start') summary = `五子棋：对局开始${r?.roomId ? `（房间 ${r.roomId}）` : ''}`
    else if (kind === 'game_end') summary = `五子棋：${r?.result?.text || '对局结束'}`
    else if (kind === 'rematch_requested') summary = '五子棋：对手请求再来一局'
    else if (kind === 'resume_failed') summary = '五子棋：回座失败'
    else if (kind === 'room_error') summary = `五子棋：房间错误 ${detail || ''}`.trim()
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'gomoku', form: 'notice', summary: summary.slice(0, 120) },
    }
    try {
      agent.followup(message)
      return true
    } catch (error) {
      this.warn('followup failed', error)
      return false
    }
  }

  triggerText(kind, detail) {
    const r = this.room
    const state = this.stateText()
    if (kind === 'your_turn') {
      return [
        '[五子棋事件] 轮到你落子。',
        `房间 #${r?.roomId || '?'}，你执${colorZh(r?.myColor)}，对手：${r?.opponentName || '未知'}，第 ${r?.moveNumber ?? 0} 手。`,
        '请立即调用 gomoku_move 工具落子：row、col 都是 0..14 的整数（row 从上到下，col 从左到右）。不要只在文字里说坐标，必须调用工具。',
        '如果不确定棋盘，先调用 gomoku_get_state 查看实时状态。',
        '',
        state,
      ].join('\n')
    }
    if (kind === 'game_start') {
      const myTurn = Boolean(r && r.gameActive && !r.ended && r.myColor && r.currentPlayer === r.myColor)
      if (myTurn) {
        return [
          '[五子棋事件] 对局开始，轮到你落子。',
          `房间 #${r?.roomId || '?'}，你执${colorZh(r?.myColor)}，对手：${r?.opponentName || '未知'}。`,
          '请立即调用 gomoku_move 工具落子（row、col 为 0..14 的整数）。',
          '',
          state,
        ].join('\n')
      }
      return [
        '[五子棋事件] 对局开始。',
        `房间 #${r?.roomId || '?'}，你执${colorZh(r?.myColor)}，对手：${r?.opponentName || '未知'}，当前由对方先手。`,
        '请等待对方落子，无需调用工具；可以简短回复用户对局已开始。',
        '',
        state,
      ].join('\n')
    }
    if (kind === 'game_end') {
      return [
        `[五子棋事件] 对局结束：${r?.result?.text || '未知结果'}。`,
        `房间 #${r?.roomId || '?'}，你执${colorZh(r?.myColor)}，对手：${r?.opponentName || '未知'}。`,
        '可以调用 gomoku_rematch 请求再来一局（若对手已请求则接受），或调用 gomoku_leave_room 离开房间。',
        '',
        state,
      ].join('\n')
    }
    if (kind === 'rematch_requested') {
      return [
        '[五子棋事件] 对手请求再来一局。',
        `对手 ${r?.rematchRequestedBy || r?.opponentName || '未知'} 想再来一局。调用 gomoku_rematch 接受并开始新局；调用 gomoku_rematch { "decline": true } 拒绝；或调用 gomoku_leave_room 离开。`,
        '',
        state,
      ].join('\n')
    }
    if (kind === 'resume_failed') {
      return [
        '[五子棋事件] 回座失败。',
        '房间可能已回收或对局已结束，无法继续当前对局。请告知用户，并可用 gomoku_create_room 重新开房。',
        '',
        state,
      ].join('\n')
    }
    if (kind === 'room_error') {
      return [
        `[五子棋事件] 房间错误：${detail || '未知错误'}。`,
        '请告知用户；如有需要可调用 gomoku_get_state 或 gomoku_leave_room。',
        '',
        state,
      ].join('\n')
    }
    return `[五子棋事件] ${kind}\n\n${state}`
  }

  stateText() {
    const r = this.room
    if (!r) return '当前没有房间。请先调用 gomoku_create_room 创建房间，或调用 gomoku_join_room 加入房间。'
    const statusMap = {
      connecting: '连接中',
      waiting: '等待对手加入',
      in_game: '对局中',
      ended: '已结束',
    }
    const lines = []
    lines.push(`房间: #${r.roomId || '(未创建)'}${r.inviteUrl ? `（邀请链接: ${r.inviteUrl}）` : ''}`)
    lines.push(`昵称: ${this.nickname}${r.myColor ? `（你执${colorZh(r.myColor)} / ${r.myColor}）` : ''}`)
    if (r.opponentName) lines.push(`对手: ${r.opponentName}`)
    const connection = !this.connected && r.status !== 'ended' && r.status !== 'waiting' ? '（连接已断开，正在重连）' : ''
    lines.push(`状态: ${statusMap[r.status] || r.status}${connection}`)
    if (r.gameStarted) {
      const turn = r.currentPlayer === 'black' ? 'black' : 'white'
      const whose = r.myColor ? (turn === r.myColor ? '（轮到你）' : '（对方）') : ''
      lines.push(`当前回合: ${turn}${whose}`)
      lines.push(`步数: ${r.moveNumber}`)
      if (r.lastMove) {
        const stone = r.board[r.lastMove.row]?.[r.lastMove.col]
        lines.push(`最后一手: (${r.lastMove.row}, ${r.lastMove.col}) ${stone === BLACK ? '黑' : '白'}`)
      }
    }
    if (r.result) lines.push(`结果: ${r.result.text}`)
    if (r.gameStarted) {
      lines.push('')
      lines.push(boardText(r.board))
    } else if (r.status === 'waiting') {
      lines.push('棋盘尚未开始；对手加入后会自动通知你。')
    }
    return lines.join('\n')
  }

  stateValue() {
    const r = this.room
    if (!r) {
      return {
        ok: true,
        hasRoom: false,
        text: this.stateText(),
      }
    }
    const stones = stonesList(r.board)
    const result = r.result
      ? {
        outcome: r.result.outcome ?? null,
        winner: r.result.winner ?? null,
        loser: r.result.loser ?? null,
        type: r.result.type ?? null,
        reason: r.result.reason ?? null,
        text: r.result.text ?? null,
      }
      : null
    return {
      ok: true,
      hasRoom: true,
      roomId: r.roomId ?? null,
      status: r.status ?? 'idle',
      nickname: this.nickname,
      yourColor: r.myColor ?? null,
      opponentName: r.opponentName ?? null,
      currentPlayer: r.currentPlayer ?? null,
      yourTurn: Boolean(r.gameActive && !r.ended && r.myColor && r.currentPlayer === r.myColor),
      moveNumber: Number.isFinite(r.moveNumber) ? r.moveNumber : 0,
      lastMove: r.lastMove ? { row: r.lastMove.row, col: r.lastMove.col } : null,
      gameActive: Boolean(r.gameActive),
      ended: Boolean(r.ended),
      result,
      inviteUrl: r.inviteUrl ?? null,
      boardSize: BOARD_SIZE,
      rows: boardRows(r.board),
      stones,
      emptyCount: BOARD_SIZE * BOARD_SIZE - stones.length,
      text: this.stateText(),
    }
  }

  buildResult(data) {
    const d = data && typeof data === 'object' ? data : {}
    let outcome = 'unknown'
    if (d.type === 'draw') outcome = 'draw'
    else if (d.winner === this.nickname) outcome = 'win'
    else if (d.loser === this.nickname) outcome = 'lose'
    else if (d.type === 'gone') outcome = 'gone'
    return {
      outcome,
      winner: typeof d.winner === 'string' ? d.winner : null,
      loser: typeof d.loser === 'string' ? d.loser : null,
      type: typeof d.type === 'string' ? d.type : null,
      reason: typeof d.reason === 'string' ? d.reason : null,
      text: resultText(outcome, d),
    }
  }

  // --------------------------------------------------------------- commands

  async createRoom(owner, signal) {
    if (this.disposed) throw new Error('插件已卸载')
    if (this.pending.create || this.pending.join || this.pending.move || this.pending.resign || this.pending.rematch) {
      throw new Error('已有操作正在进行，请稍候')
    }
    await this.leaveRoomInternal()
    this.ownerSessionId = owner.id
    this.room = this.newRoomState({ status: 'connecting', isCreator: true })
    try {
      await this.connect()
      const wait = this.expect('create', 15000, signal, '创建房间超时：gomoku.com 未返回房间信息')
      try {
        this.send('join-game', this.joinGamePayload(null, null))
      } catch (error) {
        this.clearPending('create')
        throw error
      }
      const res = await wait
      const r = this.room
      if (!r || !r.roomId) throw new Error('创建房间失败：未收到房间号')
      if (typeof res?.data?.accessToken === 'string' && !r.accessToken) r.accessToken = res.data.accessToken
      if (r.roomId && r.accessToken) r.inviteUrl = inviteUrl(r.roomId, r.accessToken)
      if (!r.gameStarted) r.status = 'waiting'
      return this.stateValue()
    } catch (error) {
      this.clearPending('create')
      if (this.room && !this.room.gameStarted) await this.leaveRoomInternal()
      throw error
    }
  }

  async joinRoom(owner, roomId, token, signal) {
    if (this.disposed) throw new Error('插件已卸载')
    if (this.pending.create || this.pending.join || this.pending.move || this.pending.resign || this.pending.rematch) {
      throw new Error('已有操作正在进行，请稍候')
    }
    if (!roomId) throw new Error('缺少房间号：请提供完整邀请链接，或同时提供 roomId 和 token')
    if (!token) throw new Error('缺少邀请 token：gomoku.com 私人房间必须使用带 token 的邀请链接')
    await this.leaveRoomInternal()
    this.ownerSessionId = owner.id
    this.room = this.newRoomState({
      roomId,
      accessToken: token,
      inviteUrl: inviteUrl(roomId, token),
      isCreator: false,
      status: 'connecting',
    })
    try {
      await this.connect()
      const wait = this.expect('join', 20000, signal, '加入房间超时：未收到开局事件（可能房间已满或邀请已失效）')
      try {
        this.send('join-game', this.joinGamePayload(roomId, token))
      } catch (error) {
        this.clearPending('join')
        throw error
      }
      await wait
      return this.stateValue()
    } catch (error) {
      this.clearPending('join')
      if (this.room && !this.room.gameStarted) await this.leaveRoomInternal()
      throw error
    }
  }

  async getState(refresh, signal) {
    const r = this.room
    if (!r) return this.stateValue()
    if (refresh && this.connected && r.roomId) {
      if (this.pending.state) return this.stateValue()
      try {
        const wait = this.expect('state', 5000, signal, '刷新状态超时')
        try {
          this.send('request-game-state', {
            roomId: r.roomId,
            moveNumber: r.moveNumber,
            currentPlayer: r.currentPlayer,
          })
        } catch (error) {
          this.clearPending('state')
          throw error
        }
        await wait
      } catch (error) {
        this.clearPending('state')
        const value = this.stateValue()
        value.text = `${value.text}\n\n（刷新服务器状态失败：${errorText(error)}；以上为本地实时状态）`
        return value
      }
    }
    return this.stateValue()
  }

  async move(row, col, signal) {
    const r = this.room
    if (!r) return this.failText('当前没有房间。请先创建或加入房间。')
    if (!this.connected) return this.failText('与 gomoku.com 的连接已断开，正在重连，请稍后再试。')
    if (!r.gameActive || r.ended) return this.failText('当前没有进行中的对局。')
    if (!r.myColor) return this.failText('尚未确定你的颜色，请先调用 gomoku_get_state 查看状态。')
    if (r.currentPlayer !== r.myColor) return this.failText(`还没轮到你落子（当前回合：${r.currentPlayer}，你执${r.myColor}）。`)
    if (!validCell(row, col)) return this.failText('坐标无效：row 和 col 必须是 0..14 的整数。')
    if (r.board[row][col] !== EMPTY) return this.failText(`坐标 (${row}, ${col}) 已经有棋子，请换一个空位。`)
    if (this.pending.move) return this.failText('上一手还在等待服务器确认，请稍候。')
    let wait
    try {
      wait = this.expect('move', 10000, signal, '落子确认超时：服务器未在 10 秒内回应')
    } catch (error) {
      return this.failText(errorText(error))
    }
    try {
      this.send('make-move', { roomId: r.roomId, row, col })
    } catch (error) {
      this.clearPending('move')
      return this.failText(errorText(error))
    }
    let res
    try {
      res = await wait
    } catch (error) {
      this.clearPending('move')
      const value = this.stateValue()
      return {
        ...value,
        ok: false,
        text: `落子 (${row}, ${col}) 未收到服务器确认：${errorText(error)}。\n请先调用 gomoku_get_state 查看最新棋盘，不要盲目重复落子。\n\n${value.text}`,
      }
    }
    if (res && res.ok) {
      const value = this.stateValue()
      return {
        ...value,
        ok: true,
        text: `落子成功：(${row}, ${col})。\n\n${value.text}`,
      }
    }
    if (res && res.rejected) {
      const value = this.stateValue()
      return {
        ...value,
        ok: false,
        text: `服务器拒绝落子 (${row}, ${col})：${res.rejected.code}。\n\n${value.text}`,
      }
    }
    const value = this.stateValue()
    return {
      ...value,
      ok: false,
      text: `落子 (${row}, ${col}) 未成功：对局已结束。\n\n${value.text}`,
    }
  }

  async resign(signal) {
    const r = this.room
    if (!r) return this.failText('当前没有房间。')
    if (!r.gameActive || r.ended) return this.failText('当前没有进行中的对局，无法认输。')
    if (!this.connected) return this.failText('与 gomoku.com 的连接已断开，正在重连，请稍后再试。')
    if (this.pending.resign) return this.failText('认输请求正在处理中。')
    this.suppressEndTriggerForGame = r.gameId
    let wait
    try {
      wait = this.expect('resign', 6000, signal, '认输后未收到对局结束确认')
    } catch (error) {
      this.suppressEndTriggerForGame = null
      return this.failText(errorText(error))
    }
    try {
      this.send('resign', { roomId: r.roomId })
    } catch (error) {
      this.clearPending('resign')
      this.suppressEndTriggerForGame = null
      return this.failText(errorText(error))
    }
    try {
      await wait
    } catch (error) {
      this.clearPending('resign')
      const value = this.stateValue()
      return {
        ...value,
        ok: false,
        text: `已发送认输，但未收到服务器确认：${errorText(error)}。\n\n${value.text}`,
      }
    }
    const value = this.stateValue()
    return {
      ...value,
      ok: true,
      text: `你已认输。\n\n${value.text}`,
    }
  }

  async rematch(decline, signal) {
    const r = this.room
    if (!r) return this.failText('当前没有房间。')
    if (!this.connected) return this.failText('与 gomoku.com 的连接已断开，正在重连，请稍后再试。')
    if (decline) {
      try {
        this.send('rematch-decline', { roomId: r.roomId })
      } catch (error) {
        return this.failText(errorText(error))
      }
      r.rematchRequestedBy = null
      return {
        ...this.stateValue(),
        ok: true,
        text: '已拒绝再来一局。',
      }
    }
    if (!r.ended) return this.failText('当前对局尚未结束，不能请求再来一局。')
    if (this.pending.rematch) return this.failText('再来一局请求正在处理中。')
    let wait
    try {
      wait = this.expect('rematch', 8000, signal, '再来一局请求超时')
    } catch (error) {
      return this.failText(errorText(error))
    }
    try {
      this.send('rematch', { roomId: r.roomId })
    } catch (error) {
      this.clearPending('rematch')
      return this.failText(errorText(error))
    }
    let res
    try {
      res = await wait
    } catch (error) {
      this.clearPending('rematch')
      return this.failText(`再来一局请求未成功：${errorText(error)}`)
    }
    if (res && res.ok && res.status === 'started') {
      const value = this.stateValue()
      const hint = value.yourTurn
        ? '新对局已开始，轮到你落子，请立即调用 gomoku_move。'
        : '新对局已开始，等待对方落子。'
      return { ...value, ok: true, text: `${hint}\n\n${value.text}` }
    }
    if (res && res.ok && res.status === 'requested') {
      return {
        ...this.stateValue(),
        ok: true,
        text: '已请求再来一局，等待对方接受。对方接受后会自动通知你。',
      }
    }
    return this.failText('对手拒绝或再来一局请求已失效。')
  }

  async leave() {
    const id = this.room?.roomId
    await this.leaveRoomInternal()
    return { ok: true, text: id ? `已离开房间 #${id}。` : '当前没有房间，已断开连接。' }
  }

  failText(message) {
    const value = this.stateValue()
    return {
      ...value,
      ok: false,
      text: `${message}\n\n${value.text}`,
    }
  }
}

// ------------------------------------------------------------------- tools

function makeTool(name, description, parameters, execute) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        additionalProperties: true,
      },
      render(_args, value) {
        if (value && typeof value === 'object' && typeof value.text === 'string') {
          return [{ type: 'text', text: value.text }]
        }
        return [{ type: 'text', text: JSON.stringify(value) }]
      },
    },
    async execute(args, exec) {
      try {
        return await execute(args && typeof args === 'object' ? args : {}, exec)
      } catch (error) {
        return { ok: false, text: `操作失败：${errorText(error)}` }
      }
    },
  }
}

function requireOwner(client, exec) {
  const agent = exec.agent
  if (!agent) throw new Error('此工具需要在会话中调用')
  if (client.ownerSessionId && agent.id !== client.ownerSessionId) {
    throw new Error('当前房间由另一个会话创建，请让该会话操作，或先离开房间')
  }
  return agent
}

function createTools(client) {
  const createRoom = makeTool(
    'gomoku_create_room',
    '在 gomoku.com 创建一个私人五子棋房间，返回房间号和邀请链接。使用配置中的昵称（默认 DSH）。创建后会等待对手；对手加入并开局时自动通知你。调用此工具会先离开当前房间。',
    NO_PARAMS,
    async (_args, exec) => {
      const agent = requireOwner(client, exec)
      const state = await client.createRoom(agent, exec.signal)
      const r = client.room
      const lines = [
        '已创建私人五子棋房间。',
        `房间号: #${r?.roomId || '?'}`,
        `邀请链接: ${r?.inviteUrl || '（未获取）'}`,
        `昵称: ${client.nickname}`,
        '把邀请链接发给对手，让对手在浏览器打开并输入昵称即可加入。',
        '对手加入并开局后会自动通知你；当前你可以结束回合。',
      ]
      return { ...state, ok: true, text: `${lines.join('\n')}\n\n${state.text}` }
    },
  )

  const joinRoom = makeTool(
    'gomoku_join_room',
    '加入 gomoku.com 的私人五子棋房间。可以传完整邀请链接 inviteUrl，或同时传 roomId 和 token。使用配置中的昵称（默认 DSH）。如果房间已有人等待，会立即开局；否则等待。调用此工具会先离开当前房间。',
    {
      type: 'object',
      properties: {
        inviteUrl: {
          type: 'string',
          description: '完整邀请链接，例如 https://gomoku.com/zh-cn/online-battle/?room=XXXX&token=YYYY。',
        },
        roomId: { type: 'string', description: '房间号（不带 token 时无效）。' },
        token: { type: 'string', description: '私人房间邀请 token（邀请链接中的 token 参数）。' },
      },
      additionalProperties: false,
    },
    async (args, exec) => {
      const agent = requireOwner(client, exec)
      let roomId = typeof args.roomId === 'string' ? args.roomId.trim() : ''
      let token = typeof args.token === 'string' ? args.token.trim() : ''
      if (typeof args.inviteUrl === 'string' && args.inviteUrl.trim() !== '') {
        const parsed = parseInvite(args.inviteUrl)
        if (parsed.roomId) roomId = parsed.roomId
        if (parsed.token) token = parsed.token
      }
      if (!roomId && !token) {
        return { ok: false, text: '请提供邀请链接 inviteUrl，或同时提供 roomId 和 token。' }
      }
      const state = await client.joinRoom(agent, roomId, token, exec.signal)
      const hint = state.yourTurn
        ? '现在轮到你落子，请立即调用 gomoku_move 工具落子。'
        : '等待对方落子；轮到你时会自动通知你。'
      return { ...state, ok: true, text: `已加入房间。${hint}\n\n${state.text}` }
    },
  )

  const getState = makeTool(
    'gomoku_get_state',
    '查看当前五子棋房间的状态：房间号、你执黑还是白、当前轮到谁、15×15 棋盘上每个坐标是空位还是黑/白棋、已落子坐标列表、结果和邀请链接。',
    {
      type: 'object',
      properties: {
        refresh: {
          type: 'boolean',
          description: '为 true 时先向 gomoku.com 服务器请求一次权威棋盘再返回；默认 false 读取本地实时状态。',
        },
      },
      additionalProperties: false,
    },
    async (args, exec) => {
      requireOwner(client, exec)
      return client.getState(args.refresh === true, exec.signal)
    },
  )

  const move = makeTool(
    'gomoku_move',
    '在当前五子棋对局中落子。row 和 col 是 0..14 的整数：row=0 是最上面一行，row=14 是最下面；col=0 是最左一列，col=14 是最右。只有轮到你且该坐标为空时才能落子。工具会等待服务器确认，并返回最新棋盘。',
    {
      type: 'object',
      properties: {
        row: { type: 'integer', description: '行号，0..14（0 在上）。' },
        col: { type: 'integer', description: '列号，0..14（0 在左）。' },
      },
      required: ['row', 'col'],
      additionalProperties: false,
    },
    async (args, exec) => {
      requireOwner(client, exec)
      return client.move(args.row, args.col, exec.signal)
    },
  )

  const resign = makeTool(
    'gomoku_resign',
    '在当前五子棋对局中认输。调用后本局以你失败结束；认输不会再次唤醒你，可用 gomoku_leave_room 离开房间。',
    NO_PARAMS,
    async (_args, exec) => {
      requireOwner(client, exec)
      return client.resign(exec.signal)
    },
  )

  const rematch = makeTool(
    'gomoku_rematch',
    '请求或接受再来一局。默认发送 rematch 请求；如果对手已经请求，这会接受并开始新局。传 decline:true 拒绝对手的请求。',
    {
      type: 'object',
      properties: {
        decline: { type: 'boolean', description: '为 true 时拒绝对手的再来一局请求。' },
      },
      additionalProperties: false,
    },
    async (args, exec) => {
      requireOwner(client, exec)
      return client.rematch(args.decline === true, exec.signal)
    },
  )

  const leave = makeTool(
    'gomoku_leave_room',
    '离开当前 gomoku.com 房间并断开连接。等待中的房间会关闭邀请，对局中的房间会离开。',
    NO_PARAMS,
    async (_args, exec) => {
      requireOwner(client, exec)
      return client.leave()
    },
  )

  return [createRoom, joinRoom, getState, move, resign, rematch, leave]
}

export function apply(ctx, config) {
  const cfg = normalizeConfig(config)
  const client = new GomokuClient(ctx, cfg)
  const disposers = []
  const dispose = () => {
    try { client.dispose() } catch { /* ignore */ }
    for (const disposer of disposers.splice(0)) {
      try { disposer() } catch { /* ignore */ }
    }
  }
  for (const tool of createTools(client)) {
    const disposer = ctx.tools.register(tool)
    if (typeof disposer === 'function') disposers.push(disposer)
  }
  ctx.effect(() => dispose)
  if (typeof ctx.on === 'function') {
    ctx.on('agent/disposed', (payload) => {
      try {
        const agent = payload && payload.agent
        if (agent && client.ownerSessionId && agent.id === client.ownerSessionId) {
          void client.leaveRoomInternal()
        }
      } catch { /* ignore */ }
    })
  }
}
