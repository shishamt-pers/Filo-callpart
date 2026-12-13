# Filo callpart

A React single-page client for direct, two-person WebRTC calls. A separate Node.js WebSocket worker owns room membership and call deadlines; Vercel serves the static client and authenticated admin API.

## Files

```text
.
├── .gitignore
├── .env.example
├── api/admin/[...path].js    Vercel admin API (login, live metrics, sessions, signed recording URLs)
├── dev.js                    Starts Vite and the signaling worker together
├── lib/model.js              MongoDB session and login-rate-limit schemas
├── src.jsx                   Home, call and two-tab admin interfaces
├── style.css                 Responsive application styles
├── worker.js                 WebSocket signaling, room lifecycle and Tigris recording ingestion
├── index.html
├── package-lock.json
├── package.json
├── vite.config.js
├── vercel.json
└── README.md
```

## Run locally

1. Use Node.js 20.19 or newer. Copy `.env.example` to `.env`, generate unique values for both secrets, and set a MongoDB URI. Never commit `.env`.
2. Set Tigris credentials and bucket details to enable recording. Set `INTERNAL_API_SECRET` to the same random value for the worker and Vercel deployment.
3. Configure `ALLOWED_ORIGIN`, `VITE_WORKER_URL`, and `PUBLIC_WORKER_HTTP_URL` for the browser's origin and worker host.
4. Install dependencies and run both the frontend and signaling worker together:

   ```sh
   npm install
   npm run dev
   ```

   The worker requires a reachable MongoDB instance configured as `MONGO_URI`; calls won't be available if it cannot connect. In development, Vite proxies signaling and recording through the same origin, including forwarded Codespaces URLs. For frontend-only work, use `npm run dev:frontend`.

`npm run build` creates the Vercel static bundle. `npm run check` performs Node syntax checks.

## Deployment

Deploy the Vite frontend and `api/admin` functions to Vercel. Deploy `worker.js` as a persistent Node.js service that supports WebSockets and HTTP uploads; configure the same MongoDB, Tigris, and `INTERNAL_API_SECRET` values there. Set `VITE_WORKER_URL` to the public WebSocket URL at Vercel build time. Set `PUBLIC_WORKER_HTTP_URL` and `ALLOWED_ORIGIN` to the worker HTTP URL and deployed frontend origin. The admin function requires `ADMIN_PASSWORD`, a unique `ADMIN_SESSION_SECRET` of at least 32 characters, and `MONGO_URI`.

The worker's in-memory room coordinator is intentionally a single-worker deployment: do not run multiple worker replicas behind a load balancer. It supports concurrent rooms in one event loop, but horizontal room distribution requires a shared coordinator and sticky WebSocket routing. Configure production TURN servers using `VITE_ICE_SERVERS_JSON`; the built-in public STUN server alone cannot connect peers behind every NAT/firewall. Set realistic worker memory/network limits and monitor `/health`.

The first caller is labeled Host and the second Participant for admin/call diagnostics only; both remain peers. Leaving permanently ends that room code. Completed room IDs are checked against MongoDB and cannot be reused; create a fresh call link for a new session. Session records store who ended the call and whether it was an explicit hang-up, a client-reported network issue, a lost connection, the time limit, or a server event.

## Recording and privacy

Calls are peer-to-peer. Recording is off by default and cannot begin with fewer than two peers. Both participants must explicitly consent in the call UI; recording then starts automatically, both see the active recording state, and either participant can withdraw consent to stop it. The consenting participant's browser composes both video tracks and audio tracks and streams the recording to the worker in bounded chunks. The worker stores multipart uploads in Tigris, never media in MongoDB. Only an authenticated admin can request a five-minute signed playback/download URL. Chat content is relayed in memory and is not stored.

Participants can share their screen from the call controls; the peer video track switches to the selected display and returns to the camera when sharing stops. Video playback is resumed when a tab becomes visible again. Browser and operating-system background restrictions can still pause camera or media processing, especially on mobile; keep the call tab open for best reliability.

Admin login throttling is persisted in MongoDB. Session cookies are HttpOnly, SameSite=Strict, Secure on HTTPS, and expire after eight hours. Live quality and room metrics are in-memory snapshots from the worker.