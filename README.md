# Ronch Trace

LED driver traceability, from MI Line to packed box. Live at https://ronch-trace.netlify.app

Static site with no build step: the files here are the site.

- Data and logins: Firebase project `ronch-crm`, collections `tr_*`. Settings are in `firebase-config.js`.
- `firestore.rules` and `firestore.indexes.json` are published in the Firebase console, not by Netlify. The rules file also covers Ronch CRM.
- After changing any site file, raise the version in `CACHE` in `sw.js`, so station PCs pick up the change.
- More: `TWO-STATIONS.md`, `LINK-WITH-CRM.md`, `SETUP-GUIDE.md` (the original guide; its GitHub Pages section describes the earlier hosting).
