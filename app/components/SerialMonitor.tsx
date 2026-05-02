'use client';

import { useState, useEffect, useRef } from 'react';

interface SerialLog {
  id: number;
  message: string;
  timestamp: string;
}

type LineEnding = 'none' | 'lf' | 'cr' | 'crlf';

type ThemeMode = 'dark' | 'light';

function lineEndingToSuffix(mode: LineEnding): string {
  switch (mode) {
    case 'none':
      return '';
    case 'lf':
      return '\n';
    case 'cr':
      return '\r';
    case 'crlf':
      return '\r\n';
    default:
      return '\n';
  }
}

type PortOption = {
  key: string;
  label: string;
  port: SerialPort;
};

const BAUD_RATES = [300, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200] as const;

function portLabel(port: SerialPort, fallbackIndex: number): string {
  const anyPort = port as unknown as { displayName?: string; productName?: string; name?: string };
  const info = port.getInfo?.();
  const vid = info?.usbVendorId;
  const pid = info?.usbProductId;

  const name = anyPort.displayName || anyPort.productName || anyPort.name;
  if (name && name.trim().length > 0) return name.trim();

  if (typeof vid === 'number' && typeof pid === 'number') {
    const v = vid.toString(16).padStart(4, '0').toUpperCase();
    const p = pid.toString(16).padStart(4, '0').toUpperCase();
    return `USB VID:${v} PID:${p}`;
  }

  return `Authorized Port ${fallbackIndex + 1}`;
}

function escapeCsvCell(value: string): string {
  const s = value.replace(/\r?\n/g, ' ').trim();
  if (/[",]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

export default function SerialMonitor() {
  const [isConnected, setIsConnected] = useState(false);
  const [logs, setLogs] = useState<SerialLog[]>([]);
  const [baudRate, setBaudRate] = useState(9600);
  const [sendText, setSendText] = useState('');
  const [lineEnding, setLineEnding] = useState<LineEnding>('lf');
  const [autoScroll, setAutoScroll] = useState(true);

  const [ports, setPorts] = useState<PortOption[]>([]);
  const [selectedPortKey, setSelectedPortKey] = useState<string>('');
  const selectedPortRef = useRef<SerialPort | null>(null);
  const [connectedLabel, setConnectedLabel] = useState<string>('');

  const [theme, setTheme] = useState<ThemeMode>(() => {
    if (typeof window === 'undefined') return 'dark';
    const stored = window.localStorage.getItem('neoserial_theme');
    if (stored === 'dark' || stored === 'light') return stored;
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  });

  const [isSupported] = useState(
    () => typeof navigator !== 'undefined' && 'serial' in navigator,
  );
  const logsEndRef = useRef<HTMLDivElement>(null);
  const logCountRef = useRef(0);
  /** Live handles for teardown — React state can be cleared while the port stays open. */
  const portRef = useRef<SerialPort | null>(null);
  const readerRef = useRef<ReadableStreamDefaultReader<string> | null>(null);
  /** Resolves when port.readable → TextDecoder pipe is fully closed (required before port.close()). */
  const readableClosedRef = useRef<Promise<void>>(Promise.resolve());
  const cleanupInFlightRef = useRef<Promise<void> | null>(null);
  /** Serialize writes — only one `writable.getWriter()` at a time. */
  const sendQueueRef = useRef(Promise.resolve());
  const textEncoderRef = useRef(new TextEncoder());
  const reconnectInFlightRef = useRef<Promise<void> | null>(null);

  const cleanupSerialResources = async () => {
    if (cleanupInFlightRef.current) {
      await cleanupInFlightRef.current;
      return;
    }
    cleanupInFlightRef.current = (async () => {
      const r = readerRef.current;
      const p = portRef.current;
      readerRef.current = null;
      portRef.current = null;

      if (r) {
        try {
          await r.cancel();
        } catch {
          /* ignore */
        }
      }
      try {
        await readableClosedRef.current;
      } catch {
        /* pipeTo may reject when canceling */
      }
      readableClosedRef.current = Promise.resolve();

      if (p) {
        try {
          await p.close();
        } catch {
          /* ignore */
        }
      }
    })();
    try {
      await cleanupInFlightRef.current;
    } finally {
      cleanupInFlightRef.current = null;
    }
  };

  useEffect(() => {
    if (!autoScroll) return;
    logsEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [logs]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const html = document.documentElement;
    html.classList.toggle('dark', theme === 'dark');
    // Also set data attribute as backup
    html.setAttribute('data-theme', theme);
    try {
      window.localStorage.setItem('neoserial_theme', theme);
    } catch {
      /* ignore */
    }
  }, [theme]);

  const refreshAuthorizedPorts = async (preferredPort?: SerialPort) => {
    if (!isSupported) return;
    try {
      const authorized = await navigator.serial.getPorts();
      const options: PortOption[] = authorized.map((p, idx) => ({
        key: `${idx}:${portLabel(p, idx)}`,
        label: portLabel(p, idx),
        port: p,
      }));
      setPorts(options);

      if (preferredPort) {
        const match = options.find((o) => o.port === preferredPort);
        if (match) {
          setSelectedPortKey(match.key);
          selectedPortRef.current = match.port;
          return;
        }
      }

      const stillSelected = options.find((o) => o.key === selectedPortKey);
      const next = stillSelected ?? options[0];
      setSelectedPortKey(next?.key ?? '');
      selectedPortRef.current = next?.port ?? null;
    } catch (e) {
      console.error('Failed to list ports:', e);
      setPorts([]);
      setSelectedPortKey('');
      selectedPortRef.current = null;
    }
  };

  useEffect(() => {
    if (!isSupported) return;
    refreshAuthorizedPorts().catch(() => void 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSupported]);

  useEffect(() => {
    const found = ports.find((p) => p.key === selectedPortKey);
    selectedPortRef.current = found?.port ?? null;
  }, [ports, selectedPortKey]);

  const connectSelectedPort = async (port: SerialPort, nextBaudRate = baudRate) => {
    try {
      await cleanupSerialResources();

      try {
        await port.open({ baudRate: nextBaudRate });
      } catch (e) {
        if (
          e instanceof DOMException &&
          e.name === 'InvalidStateError' &&
          /already open/i.test(e.message)
        ) {
          portRef.current = port;
          await cleanupSerialResources();
          await port.open({ baudRate: nextBaudRate });
        } else {
          throw e;
        }
      }

      portRef.current = port;
      setConnectedLabel(portLabel(port, 0));

      const textDecoder = new TextDecoderStream();
      readableClosedRef.current = port.readable.pipeTo(
        textDecoder.writable as WritableStream<Uint8Array>,
      );
      const reader = textDecoder.readable.getReader();

      readerRef.current = reader;
      setIsConnected(true);

      readFromPort(reader);
    } catch (error) {
      await cleanupSerialResources();
      setIsConnected(false);
      setConnectedLabel('');
      if ((error as Error).name !== 'NotAllowedError') {
        console.error('Failed to open port:', error);
      }
    }
  };

  const readFromPort = async (reader: ReadableStreamDefaultReader<string>) => {
    let buffer = '';

    try {
      while (true) {
        const { value, done } = await reader.read() as { value?: string; done: boolean };
        if (done) {
          break;
        }
        if (value) {
          buffer += value;
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          lines.forEach((line) => {
            if (line.trim()) {
              const now = new Date();
              const timeStr = now.toLocaleTimeString('en-US', {
                hour12: false,
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
              });

              setLogs((prevLogs) => [
                ...prevLogs,
                {
                  id: logCountRef.current++,
                  message: line.trim(),
                  timestamp: timeStr,
                },
              ]);
            }
          });
        }
      }
    } catch (error) {
      console.error('Error reading from port:', error);
    } finally {
      await cleanupSerialResources();
      setIsConnected(false);
      setConnectedLabel('');
    }
  };

  const disconnectPort = async () => {
    await cleanupSerialResources();
    setIsConnected(false);
    setConnectedLabel('');
  };

  const clearLogs = () => {
    setLogs([]);
  };

  const exportCsv = () => {
    const header = 'Timestamp,Message';
    const rows = logs.map((l) => `${escapeCsvCell(l.timestamp)},${escapeCsvCell(l.message)}`);
    const csv = [header, ...rows].join('\n');

    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    const date = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `serial_logs_${date}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const sendToArduino = () => {
    sendQueueRef.current = sendQueueRef.current
      .then(async () => {
        const port = portRef.current;
        if (!port) return;

        const suffix = lineEndingToSuffix(lineEnding);
        const payload = sendText + suffix;
        if (payload.length === 0) return;

        const writer = port.writable.getWriter();
        try {
          await writer.write(textEncoderRef.current.encode(payload));
        } catch (e) {
          console.error('Send failed:', e);
        } finally {
          writer.releaseLock();
        }

        setSendText('');
      })
      .catch((e) => console.error('Send queue:', e));
  };

  const addPort = async () => {
    try {
      const newPort = await navigator.serial.requestPort();
      await refreshAuthorizedPorts(newPort);
    } catch (e) {
      if ((e as Error).name !== 'NotAllowedError') console.error('Add port failed:', e);
    }
  };

  const connectClick = async () => {
    const port = selectedPortRef.current;
    if (!port) return;
    await connectSelectedPort(port, baudRate);
  };

  const onBaudRateChange = (next: number) => {
    setBaudRate(next);
    if (!isConnected) return;

    reconnectInFlightRef.current = (reconnectInFlightRef.current ?? Promise.resolve())
      .then(async () => {
        const port = selectedPortRef.current;
        if (!port) return;
        await disconnectPort();
        await connectSelectedPort(port, next);
      })
      .catch((e) => console.error('Reconnect failed:', e));
  };

  if (!isSupported) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-white dark:bg-slate-950">
        <div className="max-w-md w-full rounded-2xl border border-slate-200 dark:border-white/10 bg-slate-50 dark:bg-white/5 backdrop-blur p-6 text-slate-900 dark:text-white shadow-xl">
          <h1 className="text-2xl font-bold mb-2">Web Serial API Not Supported</h1>
          <p className="text-slate-600 dark:text-white/70">
            Please use a Chromium-based browser (Chrome, Edge, Opera) for this app.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen text-slate-900 dark:text-white">
      <div className="fixed inset-0 -z-10 bg-white dark:bg-slate-950" />
      <div className="fixed inset-0 -z-10 dark:bg-[radial-gradient(1200px_circle_at_20%_10%,rgba(99,102,241,0.35),transparent_55%),radial-gradient(900px_circle_at_90%_30%,rgba(168,85,247,0.28),transparent_55%),radial-gradient(900px_circle_at_50%_90%,rgba(34,211,238,0.18),transparent_55%)]" />
      <div className="fixed inset-0 -z-10 opacity-[0.03] dark:opacity-[0.06] [background-image:linear-gradient(to_right,rgba(0,0,0,.1)_1px,transparent_1px),linear-gradient(to_bottom,rgba(0,0,0,.1)_1px,transparent_1px)] dark:[background-image:linear-gradient(to_right,rgba(255,255,255,.6)_1px,transparent_1px),linear-gradient(to_bottom,rgba(255,255,255,.6)_1px,transparent_1px)] [background-size:64px_64px]" />

      <header className="sticky top-0 z-20 border-b border-slate-200 dark:border-white/10 bg-white/60 dark:bg-slate-950/60 backdrop-blur">
        <div className="mx-auto max-w-6xl px-4 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-xl bg-slate-100 dark:bg-white/5 border border-slate-300 dark:border-white/10 grid place-items-center dark:shadow-[0_0_30px_rgba(99,102,241,0.35)]">
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
                className="text-cyan-600 dark:text-cyan-300"
              >
                <path
                  d="M12 2C7.6 2 4 5.6 4 10v3.2c0 .6-.3 1.2-.8 1.6l-1 1c-.4.4-.2 1 .3 1.2l2.2.9c.3.1.5.4.5.7V21c0 .6.4 1 1 1h2c.6 0 1-.4 1-1v-1h6v1c0 .6.4 1 1 1h2c.6 0 1-.4 1-1v-1.4c0-.3.2-.6.5-.7l2.2-.9c.5-.2.7-.8.3-1.2l-1-1c-.5-.4-.8-1-.8-1.6V10c0-4.4-3.6-8-8-8Z"
                  stroke="currentColor"
                  strokeWidth="1.5"
                />
                <path
                  d="M9 11.5h.01M15 11.5h.01"
                  stroke="currentColor"
                  strokeWidth="3"
                  strokeLinecap="round"
                />
                <path
                  d="M9.5 16c.8.7 1.7 1 2.5 1s1.7-.3 2.5-1"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
            </div>
            <div className="leading-tight">
              <div className="text-lg font-bold tracking-wide">
                Neo<span className="text-cyan-600 dark:text-cyan-300">Serial</span>
              </div>
              <div className="text-xs text-slate-600 dark:text-white/60">Web Serial Monitor for Arduino</div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
              className="rounded-xl border border-slate-300 dark:border-white/10 bg-slate-100 dark:bg-white/5 px-3 py-2 text-sm text-slate-700 dark:text-white/90 hover:bg-slate-200 dark:hover:bg-white/10 transition"
              aria-label="Toggle theme"
              title="Toggle theme"
            >
              {theme === 'dark' ? '🌙' : '☀️'}
            </button>
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-6xl px-4 py-8">
        <div className="grid gap-4 lg:grid-cols-[420px_1fr]">
          <section className="rounded-2xl border border-slate-200 dark:border-white/10 bg-slate-50 dark:bg-white/5 backdrop-blur p-4 dark:shadow-[0_0_40px_rgba(168,85,247,0.12)]">
            <div className="flex items-center justify-between gap-3 mb-4">
              <h2 className="text-sm font-semibold tracking-wide text-slate-800 dark:text-white/90">Connection</h2>
              <div className="flex items-center gap-2">
                <span
                  className={`inline-flex h-2.5 w-2.5 rounded-full ${
                    isConnected ? 'bg-emerald-500 dark:bg-emerald-400 dark:shadow-[0_0_18px_rgba(52,211,153,0.7)]' : 'bg-rose-500 dark:bg-rose-400'
                  }`}
                />
                <span className="text-xs font-semibold text-slate-700 dark:text-white/80">
                  {isConnected ? 'Connected' : 'Disconnected'}
                </span>
              </div>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-slate-600 dark:text-white/70 mb-1">
                  Select Port
                </label>
                <div className="flex gap-2">
                  <select
                    value={selectedPortKey}
                    onChange={(e) => setSelectedPortKey(e.target.value)}
                    className="flex-1 rounded-xl border border-slate-300 dark:border-white/10 bg-white dark:bg-slate-950/50 px-3 py-2.5 text-sm text-slate-900 dark:text-white outline-none focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/20"
                  >
                    <option value="" disabled>
                      {ports.length === 0 ? 'No authorized ports' : 'Select a port…'}
                    </option>
                    {ports.map((p) => (
                      <option key={p.key} value={p.key}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={addPort}
                    className="rounded-xl border border-slate-300 dark:border-white/10 bg-slate-100 dark:bg-white/5 px-3 py-2.5 text-sm font-semibold text-slate-700 dark:text-white/90 hover:bg-slate-200 dark:hover:bg-white/10 transition"
                    title="Add/authorize a new port"
                  >
                    Add Port
                  </button>
                </div>
                <div className="mt-1 text-[11px] text-slate-500 dark:text-white/50">
                  Tip: “Select Port” lists already-authorized devices. Use “Add Port” to authorize a new one.
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 dark:text-white/70 mb-1">
                  Baud Rate
                </label>
                <select
                  value={baudRate}
                  onChange={(e) => onBaudRateChange(Number(e.target.value))}
                  className="w-full rounded-xl border border-slate-300 dark:border-white/10 bg-white dark:bg-slate-950/50 px-3 py-2.5 text-sm text-slate-900 dark:text-white outline-none focus:border-fuchsia-400/60 focus:ring-2 focus:ring-fuchsia-400/20"
                >
                  {BAUD_RATES.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
                <div className="mt-1 text-[11px] text-slate-500 dark:text-white/50">
                  Changing baud while connected will reconnect automatically.
                </div>
              </div>

              <div className="flex flex-wrap gap-2 pt-1">
                {!isConnected ? (
                  <button
                    type="button"
                    onClick={connectClick}
                    disabled={!selectedPortRef.current}
                    className="flex-1 rounded-xl bg-cyan-500 hover:bg-cyan-600 dark:bg-cyan-500/90 dark:hover:bg-cyan-400 text-slate-950 font-semibold py-2.5 transition disabled:opacity-40 disabled:cursor-not-allowed dark:shadow-[0_0_28px_rgba(34,211,238,0.35)]"
                  >
                    Connect
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={disconnectPort}
                    className="flex-1 rounded-xl bg-rose-500 hover:bg-rose-600 dark:bg-rose-500/90 dark:hover:bg-rose-400 text-slate-950 font-semibold py-2.5 transition dark:shadow-[0_0_28px_rgba(244,63,94,0.25)]"
                  >
                    Disconnect
                  </button>
                )}

                <button
                  type="button"
                  onClick={clearLogs}
                  className="rounded-xl border border-slate-300 dark:border-white/10 bg-slate-100 dark:bg-white/5 px-4 py-2.5 text-sm font-semibold text-slate-700 dark:text-white/90 hover:bg-slate-200 dark:hover:bg-white/10 transition"
                >
                  Clear Logs
                </button>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 dark:border-white/10 bg-slate-100 dark:bg-slate-950/30 px-3 py-2">
                <div className="text-xs text-slate-600 dark:text-white/70">
                  <span className="font-semibold text-slate-700 dark:text-white/85">Connected to:</span>{' '}
                  {isConnected ? connectedLabel || 'Serial Port' : '—'}
                </div>
                <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-white/80 select-none">
                  <input
                    type="checkbox"
                    checked={autoScroll}
                    onChange={(e) => setAutoScroll(e.target.checked)}
                    className="h-4 w-4 accent-cyan-600 dark:accent-cyan-400"
                  />
                  Auto-scroll
                </label>
              </div>

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={exportCsv}
                  disabled={logs.length === 0}
                  className="flex-1 rounded-xl border border-slate-300 dark:border-white/10 bg-slate-100 dark:bg-white/5 px-4 py-2.5 text-sm font-semibold text-slate-700 dark:text-white/90 hover:bg-slate-200 dark:hover:bg-white/10 transition disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  Export CSV
                </button>
                <button
                  type="button"
                  onClick={() => refreshAuthorizedPorts().catch(() => void 0)}
                  className="rounded-xl border border-slate-300 dark:border-white/10 bg-slate-100 dark:bg-white/5 px-4 py-2.5 text-sm font-semibold text-slate-700 dark:text-white/90 hover:bg-slate-200 dark:hover:bg-white/10 transition"
                  title="Refresh authorized ports list"
                >
                  Refresh
                </button>
              </div>
            </div>
          </section>

          <section className="rounded-2xl border border-slate-200 dark:border-white/10 bg-slate-50 dark:bg-white/5 backdrop-blur overflow-hidden dark:shadow-[0_0_50px_rgba(34,211,238,0.10)]">
            <div className="border-b border-slate-200 dark:border-white/10 px-4 py-3 flex items-center justify-between gap-3">
              <div className="text-sm font-semibold text-slate-900 dark:text-white/90">Serial Output</div>
              <div className="text-xs text-slate-500 dark:text-white/55">
                Messages: <span className="text-slate-700 dark:text-white/80 font-semibold">{logs.length}</span>
              </div>
            </div>

            <div className="bg-white dark:bg-black/70">
              <div className="h-[min(30rem,60vh)] overflow-y-auto p-4 font-mono text-[13px] leading-relaxed">
                {logs.length === 0 ? (
                  <div className="text-slate-400 dark:text-white/45">Waiting for data…</div>
                ) : (
                  logs.map((log) => (
                    <div
                      key={log.id}
                      className="mb-1 text-emerald-600 dark:text-emerald-200/90 dark:[text-shadow:0_0_18px_rgba(52,211,153,0.15)]"
                    >
                      <span className="text-slate-400 dark:text-white/35">[{log.timestamp}]</span>{' '}
                      <span className="text-slate-800 dark:text-white/90">{log.message}</span>
                    </div>
                  ))
                )}
                <div ref={logsEndRef} />
              </div>

              <div className="border-t border-slate-200 dark:border-white/10 bg-slate-100 dark:bg-slate-950/40 px-4 py-4">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-cyan-600 dark:text-cyan-300/90 mb-2">
                  Send
                </div>
                <form
                  className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center"
                  onSubmit={(e) => {
                    e.preventDefault();
                    sendToArduino();
                  }}
                >
                  <select
                    id="line-ending"
                    value={lineEnding}
                    onChange={(e) => setLineEnding(e.target.value as LineEnding)}
                    disabled={!isConnected}
                    title="Line ending"
                    aria-label="Line ending"
                    className="w-full sm:w-auto shrink-0 rounded-xl border border-slate-300 dark:border-white/10 bg-white dark:bg-slate-950/60 px-3 py-3 text-sm text-slate-900 dark:text-white outline-none focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/20 disabled:cursor-not-allowed disabled:opacity-50 sm:min-w-[12rem]"
                  >
                    <option value="none">No line ending</option>
                    <option value="lf">Newline</option>
                    <option value="cr">Carriage return</option>
                    <option value="crlf">Both NL &amp; CR</option>
                  </select>
                  <input
                    id="send-input"
                    type="text"
                    value={sendText}
                    onChange={(e) => setSendText(e.target.value)}
                    disabled={!isConnected}
                    placeholder={
                      isConnected
                        ? 'Type message, press Enter or click Send…'
                        : 'Connect to enable sending'
                    }
                    autoComplete="off"
                    spellCheck={false}
                    aria-label="Message to send over serial"
                    className="min-h-12 w-full min-w-0 flex-1 rounded-xl border border-slate-300 dark:border-white/10 bg-white dark:bg-slate-950/70 px-4 py-3 text-base text-slate-900 dark:text-white outline-none placeholder:text-slate-400 dark:placeholder:text-white/35 focus:border-fuchsia-400/60 focus:ring-2 focus:ring-fuchsia-400/20 disabled:cursor-not-allowed disabled:opacity-60"
                  />
                  <button
                    type="submit"
                    disabled={!isConnected}
                    className="min-h-12 shrink-0 rounded-xl bg-fuchsia-600 hover:bg-fuchsia-700 dark:bg-fuchsia-500/90 dark:hover:bg-fuchsia-400 text-white dark:text-slate-950 font-semibold px-6 py-3 transition disabled:opacity-40 disabled:cursor-not-allowed dark:shadow-[0_0_30px_rgba(168,85,247,0.35)]"
                  >
                    Send
                  </button>
                </form>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
