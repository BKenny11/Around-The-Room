# Around the Room

A drinking card game. Play on one shared device, or create a **room** so everyone joins from their own phone and sees each card pull live.

## How multiplayer works

- `public/` – the static site (served by Cloudflare as static assets).
- `src/worker.js` – a Cloudflare Worker. It only handles `/api/*`:
  - `POST /api/rooms` creates a room and returns a 4-letter code
  - `GET /api/rooms/ABCD` checks a room exists
  - `GET /api/rooms/ABCD/ws` upgrades to a WebSocket for that room
- `Room` (a **Durable Object**, one per room code) holds the authoritative game state: players, turn order, the shuffled deck and recent cards. Every action goes through it, so everyone sees the same card text, in the same order.
- `src/game.js` – pure game rules (no Cloudflare APIs), covered by `test/game.test.js`.

Game flow: the host creates a room and shares the code/link → players join with a name → host picks the card packs and starts → players take turns drawing (the host can draw for anyone, e.g. if someone's phone dies, and can skip or remove players). Cards using `$p0`/`$p1`/`$p2` get real player names filled in once, server-side. Reconnecting after a refresh or a screen lock puts you back in your seat. Rooms with nobody connected are deleted after 6 hours.

## Local development

```bash
npm install
npm run dev      # http://localhost:8787 – open it in two browser windows to try a room
npm test         # game-rule unit tests
```

## Deploy

```bash
npx wrangler login   # once
npm run deploy
```

This publishes to `https://aroundtheroom.<your-subdomain>.workers.dev`.

To deploy on every `git push`, in the Cloudflare dashboard go to **Workers & Pages → Create → Import a repository**, pick this repo, leave the build command empty and use `npx wrangler deploy` as the deploy command.

> Durable Objects run on Workers, not Pages, so if the site is currently a Pages project, create this Worker and then move your custom domain (if any) over to it.

## Editing cards

Cards live in `public/cards.js`, grouped into **packs** (Base, Player Specific, Christmas). The host ticks which packs go into the deck in the room lobby. The instructions for adding cards and packs are at the top of that file. The single-device game and the server share the same file, so redeploy after changing it.

Single-device mode uses Base for Quick Start and Base + Player Specific for Enter Players.
