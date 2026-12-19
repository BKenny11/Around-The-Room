import { DurableObject } from 'cloudflare:workers';
import '../public/cards.js'; // defines globalThis.data (same file the browser loads)
import {
  createRoomState,
  addPlayer,
  removePlayer,
  claimHost,
  startGame,
  setPacks,
  resetToLobby,
  skipTurn,
  drawCard,
  publicState,
} from './game.js';

const CARDS = globalThis.data.cards;
const PACK_IDS = globalThis.data.packs.map((p) => p.id);
const DEFAULT_PACKS = globalThis.data.packs.filter((p) => p.defaultOn).map((p) => p.id);

// Letters only, minus the ones that are easy to misread out loud (I, L, O).
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 4;
const CODE_RE = new RegExp(`^[A-Za-z]{${CODE_LENGTH}}$`);

// A room with nobody connected is deleted after this long.
const IDLE_MS = 6 * 60 * 60 * 1000;
const OPEN = 1; // WebSocket.OPEN

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function randomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

function roomStub(env, code) {
  return env.ROOMS.get(env.ROOMS.idFromName(code.toUpperCase()));
}

// ---------------------------------------------------------------------------
// Worker entry: only /api/* reaches this (static files are served directly by
// the assets layer, see run_worker_first in wrangler.jsonc).
// ---------------------------------------------------------------------------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // POST /api/rooms -> create a room, returns { code }
    if (url.pathname === '/api/rooms' && request.method === 'POST') {
      for (let attempt = 0; attempt < 8; attempt++) {
        const code = randomCode();
        const res = await roomStub(env, code).fetch('https://room/create', {
          method: 'POST',
          body: JSON.stringify({ code }),
        });
        if (res.status === 201) return json({ code }, 201);
        // 409 means that code is taken: try another.
      }
      return json({ error: 'Could not allocate a room code, try again.' }, 503);
    }

    // GET /api/rooms/ABCD        -> { exists: true } or 404
    // GET /api/rooms/ABCD/ws     -> WebSocket upgrade
    const m = url.pathname.match(/^\/api\/rooms\/([^/]+)(\/ws)?$/);
    if (m && request.method === 'GET') {
      if (!CODE_RE.test(m[1])) return json({ error: 'Room not found.' }, 404);
      const stub = roomStub(env, m[1]);

      if (!m[2]) return stub.fetch('https://room/exists');

      if (request.headers.get('Upgrade') !== 'websocket') {
        return json({ error: 'Expected a WebSocket upgrade.' }, 426);
      }
      // Browsers always send Origin on WebSocket handshakes; refuse other sites.
      const origin = request.headers.get('Origin');
      if (origin && new URL(origin).host !== url.host) return json({ error: 'Forbidden.' }, 403);
      return stub.fetch(request);
    }

    return json({ error: 'Not found.' }, 404);
  },
};

// ---------------------------------------------------------------------------
// One Durable Object per room. It holds the authoritative game state, so every
// player sees the same cards, and uses WebSocket hibernation so an idle room
// costs nothing while everyone's phone is asleep.
// ---------------------------------------------------------------------------
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.state = null;
    ctx.blockConcurrencyWhile(async () => {
      this.state = (await ctx.storage.get('state')) ?? null;
      // Rooms saved before card packs existed have no `packs` setting.
      if (this.state && !this.state.settings.packs) {
        this.state.settings = { packs: DEFAULT_PACKS };
      }
    });
    // Keepalive pings from clients are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === '/create' && request.method === 'POST') {
      if (this.state) return new Response(null, { status: 409 });
      const { code } = await request.json();
      this.state = createRoomState(code, Date.now(), DEFAULT_PACKS);
      await this.save();
      return new Response(null, { status: 201 });
    }

    if (url.pathname === '/exists') {
      return this.state ? json({ exists: true }) : json({ error: 'Room not found.' }, 404);
    }

    if (url.pathname.endsWith('/ws')) {
      if (!this.state) return json({ error: 'Room not found.' }, 404);
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response(null, { status: 404 });
  }

  // ----- persistence -----

  async save() {
    await this.ctx.storage.put('state', this.state);
    await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
  }

  async alarm() {
    if (this.openSockets().length > 0) {
      await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
      return;
    }
    this.state = null;
    await this.ctx.storage.deleteAll();
  }

  // ----- sockets -----

  openSockets(exclude) {
    return this.ctx.getWebSockets().filter((ws) => ws !== exclude && ws.readyState === OPEN);
  }

  connectedIds(exclude) {
    const ids = new Set();
    for (const ws of this.openSockets(exclude)) {
      const playerId = ws.deserializeAttachment()?.playerId;
      if (playerId) ids.add(playerId);
    }
    return ids;
  }

  send(ws, message) {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      /* socket already gone */
    }
  }

  sendError(ws, message) {
    this.send(ws, { type: 'error', message });
  }

  // Sends every joined socket its own view of the room.
  broadcast(exclude) {
    if (!this.state) return;
    const connected = this.connectedIds(exclude);
    for (const ws of this.openSockets(exclude)) {
      const playerId = ws.deserializeAttachment()?.playerId;
      if (!playerId) continue;
      if (!this.state.players.some((p) => p.id === playerId)) {
        // Removed (kicked, or left from another tab).
        this.send(ws, { type: 'kicked' });
        ws.close(1000, 'Removed from room');
        continue;
      }
      this.send(ws, { type: 'state', state: publicState(this.state, connected, playerId) });
    }
  }

  async commit() {
    await this.save();
    this.broadcast();
  }

  // ----- incoming messages -----

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > 1000) return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    const state = this.state;
    if (!state) {
      ws.close(1000, 'Room closed');
      return;
    }

    if (msg.type === 'join') return this.onJoin(ws, msg);

    const playerId = ws.deserializeAttachment()?.playerId;
    const me = state.players.find((p) => p.id === playerId);
    if (!me) return this.sendError(ws, 'Join the room first.');

    const isHost = state.hostId === me.id;
    const needHost = () => {
      if (isHost) return false;
      this.sendError(ws, 'Only the host can do that.');
      return true;
    };

    switch (msg.type) {
      case 'start': {
        if (needHost() || state.phase !== 'lobby') return;
        const started = startGame(state, CARDS);
        if (started.error) return this.sendError(ws, started.error);
        return this.commit();
      }

      case 'draw': {
        if (state.phase !== 'playing') return;
        if (state.players[state.turnIndex]?.id !== me.id && !isHost) {
          return this.sendError(ws, "It's not your turn.");
        }
        const result = drawCard(state, CARDS);
        if (result.error) return this.sendError(ws, result.error);
        return this.commit();
      }

      case 'skip':
        if (needHost() || state.phase !== 'playing') return;
        skipTurn(state);
        return this.commit();

      case 'newGame':
        if (needHost()) return;
        resetToLobby(state);
        return this.commit();

      case 'settings':
        if (needHost() || state.phase !== 'lobby') return;
        if (!setPacks(state, msg.packs, PACK_IDS)) return this.sendError(ws, 'Pick at least one pack.');
        return this.commit();

      case 'kick': {
        if (needHost() || msg.id === me.id) return;
        if (removePlayer(state, msg.id, this.connectedIds())) return this.commit();
        return;
      }

      case 'claimHost':
        if (claimHost(state, me.id, this.connectedIds())) return this.commit();
        return this.sendError(ws, 'The host is still connected.');

      case 'leave':
        removePlayer(state, me.id, this.connectedIds(ws));
        await this.save();
        this.send(ws, { type: 'kicked' });
        ws.close(1000, 'Left room');
        return this.broadcast(ws);
    }
  }

  async onJoin(ws, msg) {
    const state = this.state;
    let player =
      typeof msg.token === 'string' && msg.token
        ? state.players.find((p) => p.token === msg.token)
        : undefined;

    if (!player) {
      const result = addPlayer(state, msg.name, crypto.randomUUID());
      if (result.error) {
        this.sendError(ws, result.error);
        ws.close(1000, 'Could not join');
        return;
      }
      player = result.player;
    }

    ws.serializeAttachment({ playerId: player.id });
    this.send(ws, { type: 'joined', id: player.id, token: player.token });
    await this.commit();
  }

  async webSocketClose(ws) {
    try {
      ws.close(1000, 'Closing');
    } catch {
      /* already closed */
    }
    this.broadcast(ws); // update the "connected" dots for everyone else
  }

  async webSocketError(ws) {
    this.broadcast(ws);
  }
}
