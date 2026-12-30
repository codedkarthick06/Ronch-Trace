# Ronch Trace

LED driver traceability, from MI Line to packed box. Live at https://ronch-trace.netlify.app

- `public/`: the site, no build step. `index.html` is the app, `dual.html` the two-station screen, `cloud.js` keeps the PC's copy of the shared records and sends and fetches changes, `app-config.js` the settings.
- `netlify/functions/api.mjs` and `server/app.mjs`: the server (sign-in, saving, sharing, QR serial numbers).
- `netlify/database/migrations/`: the database tables (Netlify Database, Postgres). Netlify applies them on deploy. Never edit one that is already live; add a new numbered file.
- `SETUP_CODE` (Netlify environment variable) is asked once, when the three passwords are first chosen.

After changing a site file, raise `CACHE` in `public/sw.js` and `BUILD_ID` in `public/index.html`, so station PCs pick it up.

Tests need an empty local Postgres (its tables are recreated each time):
`DATABASE_URL=postgres://postgres@127.0.0.1:5432/test npm test`, and `node tests/e2e.mjs` for the whole line in a browser.

`docs/firebase-old/` holds the settings of the earlier version, which used Firebase.
