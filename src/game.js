// Pure game logic for a room. No Cloudflare APIs in here, so it can be unit
// tested anywhere. The Durable Object in worker.js owns persistence/sockets and
// calls into these functions.

export const MAX_PLAYERS = 16;
export const NAME_MAX = 20;
export const HISTORY_MAX = 30; // cards kept in storage
export const HISTORY_SENT = 5; // cards sent to clients (they only render the top few)

export function createRoomState(code, now = Date.now(), packs = ['base', 'players']) {
  return {
    code,
    createdAt: now,
    phase: 'lobby', // 'lobby' | 'playing'
    hostId: null,
    settings: { packs }, // ids of the card packs in the deck
    players: [], // { id, token, name }  -- token is secret, never sent to clients
    turnIndex: 0, // index into players of whoever draws next
    deck: [], // remaining card ids, shuffled; draw from the end
    history: [], // { seq, cardId, text, playerId, playerName }
    seq: 0,
    nextPlayerId: 1,
  };
}

// ---------- helpers ----------

export function shuffle(array, rng = Math.random) {
  const a = array.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function sanitizeName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX)
    .trim();
  return name || null;
}

// "$p0 and $p2" -> 3 (needs three distinct player names). Plain cards -> 0.
export function playerSlots(text) {
  let max = -1;
  for (const m of text.matchAll(/\$p(\d)/g)) max = Math.max(max, Number(m[1]));
  return max + 1;
}

export function fillNames(text, players, rng = Math.random) {
  const names = shuffle(players.map((p) => p.name), rng);
  return text.replace(/\$p(\d)/g, (whole, n) => names[Number(n)] ?? whole);
}

function uniqueName(state, name) {
  const taken = new Set(state.players.map((p) => p.name.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  for (let n = 2; ; n++) {
    const suffix = ` ${n}`;
    const candidate = name.slice(0, NAME_MAX - suffix.length).trimEnd() + suffix;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

// ---------- players ----------

export function addPlayer(state, rawName, token) {
  if (state.players.length >= MAX_PLAYERS) return { error: 'This room is full.' };
  const clean = sanitizeName(rawName);
  if (!clean) return { error: 'Please enter a name.' };
  const player = { id: `p${state.nextPlayerId++}`, token, name: uniqueName(state, clean) };
  state.players.push(player);
  if (!state.hostId) state.hostId = player.id;
  return { player };
}

export function removePlayer(state, id, connectedIds = new Set()) {
  const i = state.players.findIndex((p) => p.id === id);
  if (i === -1) return false;
  state.players.splice(i, 1);
  if (i < state.turnIndex) state.turnIndex--;
  if (state.turnIndex >= state.players.length) state.turnIndex = 0;
  if (state.hostId === id) {
    const next = state.players.find((p) => connectedIds.has(p.id)) ?? state.players[0];
    state.hostId = next ? next.id : null;
  }
  return true;
}

// Anyone may take over as host, but only while the current host is offline.
export function claimHost(state, id, connectedIds) {
  if (state.hostId === id) return false;
  if (state.hostId && connectedIds.has(state.hostId)) return false;
  state.hostId = id;
  return true;
}

// ---------- game flow ----------

// Builds the deck from the selected packs. Cards carry the id of their pack.
export function startGame(state, cards, rng = Math.random) {
  const selected = new Set(state.settings.packs);
  const usable = cards.filter((c) => selected.has(c.pack));
  if (!usable.length) return { error: 'The selected packs have no cards in them.' };
  state.deck = shuffle(usable.map((c) => c.id), rng);
  state.history = [];
  state.turnIndex = 0;
  state.phase = 'playing';
  return { count: usable.length };
}

// Replaces the selected packs. Unknown ids are dropped; at least one must remain.
export function setPacks(state, requested, validIds) {
  if (!Array.isArray(requested)) return false;
  const valid = new Set(validIds);
  const packs = [...new Set(requested)].filter((id) => valid.has(id));
  if (!packs.length) return false;
  state.settings.packs = packs;
  return true;
}

export function resetToLobby(state) {
  state.phase = 'lobby';
  state.deck = [];
  state.history = [];
  state.turnIndex = 0;
}

export function skipTurn(state) {
  if (state.players.length) state.turnIndex = (state.turnIndex + 1) % state.players.length;
}

// Draws the next playable card for whoever's turn it is, then passes the turn on.
// Names are filled in here, once, so every client sees identical text.
export function drawCard(state, cards, rng = Math.random) {
  const drawer = state.players[state.turnIndex];
  if (!drawer) return { error: 'No players in the room.' };
  const byId = new Map(cards.map((c) => [c.id, c]));

  while (state.deck.length) {
    const card = byId.get(state.deck.pop());
    // Skip cards that need more names than there are players right now.
    if (!card || playerSlots(card.text) > state.players.length) continue;

    const entry = {
      seq: ++state.seq,
      cardId: card.id,
      text: fillNames(card.text, state.players, rng),
      playerId: drawer.id,
      playerName: drawer.name,
    };
    state.history.push(entry);
    if (state.history.length > HISTORY_MAX) state.history.splice(0, state.history.length - HISTORY_MAX);
    skipTurn(state);
    return { entry };
  }
  return { error: 'The deck is empty.' };
}

// ---------- what clients get to see ----------

export function publicState(state, connectedIds, youId) {
  return {
    code: state.code,
    phase: state.phase,
    hostId: state.hostId,
    turnId: state.players[state.turnIndex]?.id ?? null,
    settings: state.settings,
    players: state.players.map((p) => ({ id: p.id, name: p.name, connected: connectedIds.has(p.id) })),
    deckCount: state.deck.length,
    history: state.history.slice(-HISTORY_SENT),
    you: youId,
  };
}
