# Project Structure & Code Flow

This document describes the **current structure** of the repo and the **runtime flow** of the Arduino Serial Monitor UI. Keep it updated as new features land.

## Repo layout (current)

```
arduino-serial-monitor/
  app/
    components/
      SerialMonitor.tsx
    globals.css
    layout.tsx
    page.tsx
  public/
    file.svg
    vercel.svg
    window.svg
  .gitignore
  AGENTS.md
  CLAUDE.md
  eslint.config.mjs
  next.config.ts
  package-lock.json
  package.json
  postcss.config.mjs
  README.md
  serial.d.ts
  tsconfig.json
```

## What each file does

### `app/` (Next.js App Router)
- **`app/layout.tsx`**: Root layout, loads fonts, imports `globals.css`, renders `{children}`.
- **`app/page.tsx`**: Home page. It’s a **Client Component** and loads `SerialMonitor` with `next/dynamic` using `ssr: false` so the Web Serial code runs only in the browser.
- **`app/globals.css`**: Tailwind v4 import and basic theme variables.
- **`app/components/SerialMonitor.tsx`**: The main UI + Web Serial integration (connect/read/send/cleanup).

### Type declarations
- **`serial.d.ts`**: Adds TypeScript types for the Web Serial API (`navigator.serial`, `SerialPort`, etc.). This enables type-safe use of the API in the client component.

### Tooling / config
- **`package.json`**: Scripts (`dev`, `build`, `start`, `lint`) and dependencies (Next 16, React 19, Tailwind 4).
- **`eslint.config.mjs`**: ESLint configuration (Next core-web-vitals + TypeScript rules).
- **`postcss.config.mjs`**: PostCSS configured for Tailwind v4.
- **`next.config.ts`**: Currently minimal (no custom options).
- **`tsconfig.json`**: TypeScript settings; `strict: true`, `moduleResolution: "bundler"`, alias `@/*`.

## Runtime flow (how the app works)

### 1) Page loads (client-only)
- `app/page.tsx` dynamically imports `SerialMonitor` with `ssr: false`.
- This avoids server-rendering Web Serial checks (the server has no `navigator`).

### 2) Serial monitor UI state
`app/components/SerialMonitor.tsx` maintains:
- **Connection state**: `isConnected`
- **Logs**: `logs` (`{ id, message, timestamp }[]`)
- **Settings**: `baudRate`, `lineEnding`
- **Send input**: `sendText`
- **Environment check**: `isSupported` checks for `navigator.serial`

### 3) Connect sequence (`connectPort`)
- Calls `navigator.serial.requestPort()` (user picks a device).
- Opens the port with `selectedPort.open({ baudRate })`.
- Creates a `TextDecoderStream()` and pipes `port.readable` into it.
- Grabs a reader (`textDecoder.readable.getReader()`) and starts `readFromPort(reader)`.

### 4) Read loop (`readFromPort`)
- Reads chunks continuously from the port via `reader.read()`.
- Buffers text and splits on `\n` to create “lines”.
- Each non-empty trimmed line becomes a log entry with a timestamp.
- On error or completion: triggers cleanup and marks disconnected.

### 5) Send flow (Arduino Serial Monitor style)
- The send bar is rendered under the log window.
- Submitting the form (Enter or Send button) calls `sendToArduino()`:
  - Appends a selectable line ending (none / LF / CR / CRLF).
  - Writes bytes using `TextEncoder`.
  - Uses a promise queue (`sendQueueRef`) to serialize writes (avoids multiple writers at once).

### 6) Disconnect / cleanup
- `disconnectPort()` triggers cleanup and sets `isConnected` false.
- `cleanupSerialResources()` cancels the reader, waits for the readable pipe to close, then closes the port.
  - Uses refs (`portRef`, `readerRef`) so cleanup works even if React state changes.
  - Uses `cleanupInFlightRef` to prevent concurrent cleanup races.

## How to run (dev vs prod)
- **Dev (recommended while coding)**:
  - `npm run dev`
- **Production build (required if using `npm run start`)**:
  - `npm run build`
  - `npm run start`

## Notes / constraints
- The Web Serial API requires a **Chromium-based browser** (Chrome / Edge / Opera).
- Serial receive parsing currently splits only on `\n`. Devices that send `\r\n` will still work (the `\r` may remain unless trimmed/handled).

