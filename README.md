# Clinical Photo Album Tool (PWA + Private Backend)

A mobile-first **Progressive Web App (PWA)** paired with a **small private Node.js relay** that lets you and your rotating clinical team capture printed discharge summaries, clinical photos, and X-rays and file them cleanly into your personal **Google Photos** albums—without ever sharing your personal Google password or exposing your personal Drive/Gmail/Photos.

## What It Does
- **Scans Page 1 of Printed Discharge Summaries** (barcode + on-device `Tesseract.js` OCR—no patient data sent to external AI servers).
  - **Extracts:** `Patient ID`, `Patient Name`, `Diagnosis`, `Procedure`, and `Admitted On` / `Discharged On` dates.
  - **Explicitly excludes:** `History And Presenting Complaints` (used only as the end marker for `Procedure`), `Guardian`, `Address`, `Phone`, `Pin Code`, `MLC`, `Ward/Room`, and `IP Number`.
- **Smart Matching by Permanent `Patient ID`:**
  - Always checks your companion Google Sheet (`Albums Log`) using **`Patient ID`** (never `IP Number` or name alone).
  - **New patient:** Creates a Google Photos album named **`Patient Name, Patient ID, Diagnosis`**.
  - **OPD review patient:** Appends newly captured photos straight into the existing tool-created album with a date divider (e.g., `OPD Review – 20 Dec 2026`).
- **WhatsApp / Gallery Import:** Tap **Add from Gallery / WhatsApp** to multi-select images already downloaded to your phone (or import the discharge summary photo itself).
- **Manual Additions Supported:** Tool-created albums behave like normal Google Photos albums. You can add photos manually in Google Photos anytime, and future OPD uploads through the tool keep appending to the same album.
- **Dynamic Team Member Management:** Add or remove rotating residents/fellows from the **Team** tab inside the app (backed by the `Team Members` tab in the same Google Sheet). Removing a member revokes access immediately while preserving historical `Uploaded By` records.
- **Offline Queue:** Saves pending visits locally in IndexedDB if hospital Wi-Fi/5G drops and retries automatically once reconnected.

## Project Structure
```
clinical-photo-album-tool/
├── backend/
│   ├── package.json
│   ├── .env.example
│   ├── Dockerfile
│   ├── scripts/
│   │   └── get-refresh-token.js   # One-time owner OAuth token helper
│   └── src/
│       ├── index.js               # Express API + static PWA server
│       ├── config.js              # Env config & least-privilege scopes
│       ├── googleAuth.js          # Single owner OAuth client + team ID token verifier
│       ├── sheets.js              # Auto-initialized Google Sheet (Albums Log + Team Members)
│       ├── photos.js              # Google Photos Library API v1 integration
│       └── middleware/auth.js     # Live allow-list auth check per request
├── frontend/
│   ├── index.html                 # Mobile-first PWA shell
│   ├── manifest.webmanifest       # Home Screen install metadata
│   ├── sw.js                      # Offline app-shell service worker
│   ├── icon.svg                   # App icon
│   ├── styles.css                 # Clinical mobile UI styles
│   └── js/
│       ├── app.js                 # Full workflow, cases log, queue & admin UI
│       ├── parser.js              # Ganga discharge summary Page 1 parser
│       ├── scanner.js             # BarcodeDetector + Tesseract.js OCR
│       └── queue.js               # IndexedDB offline queue
├── README.md
└── SETUP_GUIDE.md                 # Step-by-step setup & deployment guide
```

## Quick Start
See [SETUP_GUIDE.md](SETUP_GUIDE.md) for the complete walkthrough (Google Cloud OAuth, Sheet ID, one-time token generation, and cloud deployment).
