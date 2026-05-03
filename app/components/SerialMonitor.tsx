'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

type ThemeMode = 'light' | 'dark';
type Tab = 'monitor' | 'graphs';
type LineEnding = 'none' | 'lf' | 'cr' | 'crlf';

interface SerialLog {
  id: number;
  message: string;
  timestamp: string;
}

interface DataPoint {
  idx: number;
  t: string;
  v: number;
}

interface PortOption {
  key: string;
  label: string;
  port: SerialPort;
}

const BAUD_RATES = [300, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200] as const;
const MAX_POINTS = 100;

function lineEndingToSuffix(lineEnding: LineEnding): string {
  if (lineEnding === 'lf') return '\n';
  if (lineEnding === 'cr') return '\r';
  if (lineEnding === 'crlf') return '\r\n';
  return '';
}

function formatPortLabel(port: SerialPort, index: number): string {
  const info = port.getInfo();
  const vendor = info.usbVendorId;
  const product = info.usbProductId;
  if (typeof vendor === 'number' && typeof product === 'number') {
    return `USB VID:${vendor.toString(16).padStart(4, '0').toUpperCase()} PID:${product
      .toString(16)
      .padStart(4, '0')
      .toUpperCase()}`;
  }
  return `Port ${index + 1}`;
}

function parseValue(message: string): number | null {
  const dPrefixed = message.match(/D:\s*([-+]?\d+(\.\d+)?)/i);
  if (dPrefixed) return Number.parseFloat(dPrefixed[1]);
  const anyNum = message.match(/[-+]?\d+(\.\d+)?/);
  return anyNum ? Number.parseFloat(anyNum[0]) : null;
}

export default function SerialMonitor() {
  const [isConnected, setIsConnected] = useState(false);
  const [isSupported] = useState(() => typeof navigator !== 'undefined' && 'serial' in navigator);
  const [logs, setLogs] = useState<SerialLog[]>([]);
  const [dataPoints, setDataPoints] = useState<DataPoint[]>([]);
  const [ports, setPorts] = useState<PortOption[]>([]);
  const [selectedPortKey, setSelectedPortKey] = useState('');
  const [connectedLabel, setConnectedLabel] = useState('');
  const [baudRate, setBaudRate] = useState<number>(9600);
  const [sendText, setSendText] = useState('');
  const [lineEnding, setLineEnding] = useState<LineEnding>('lf');
  const [autoScroll, setAutoScroll] = useState(true);
  const [tab, setTab] = useState<Tab>('monitor');
  const [theme, setTheme] = useState<ThemeMode>(() => {
    if (typeof window === 'undefined') return 'light';
    const stored = window.localStorage.getItem('neoserial_theme');
    if (stored === 'dark' || stored === 'light') return stored;
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  });

  const selectedPortRef = useRef<SerialPort | null>(null);
  const portRef = useRef<SerialPort | null>(null);
  const readerRef = useRef<ReadableStreamDefaultReader<string> | null>(null);
  const readableClosedRef = useRef<Promise<void>>(Promise.resolve());
  const logCountRef = useRef(0);
  const pointCountRef = useRef(0);
  const logsEndRef = useRef<HTMLDivElement>(null);
  const sendQueueRef = useRef(Promise.resolve());
  const textEncoderRef = useRef(new TextEncoder());

  const latest = useMemo(() => (dataPoints.length > 0 ? dataPoints[dataPoints.length - 1].v : 0), [dataPoints]);
  const minVal = useMemo(() => (dataPoints.length > 0 ? Math.min(...dataPoints.map((d) => d.v)) : 0), [dataPoints]);
  const maxVal = useMemo(() => (dataPoints.length > 0 ? Math.max(...dataPoints.map((d) => d.v)) : 0), [dataPoints]);
  const avgVal = useMemo(() => {
    if (dataPoints.length === 0) return 0;
    const total = dataPoints.reduce((sum, point) => sum + point.v, 0);
    return total / dataPoints.length;
  }, [dataPoints]);
  const selectedPort = useMemo(
    () => ports.find((option) => option.key === selectedPortKey)?.port ?? null,
    [ports, selectedPortKey],
  );

  const refreshAuthorizedPorts = useCallback(async (preferredPort?: SerialPort) => {
    if (!isSupported) return;
    try {
      const authorized = await navigator.serial.getPorts();
      const options: PortOption[] = authorized.map((port, index) => ({
        key: `${index}-${formatPortLabel(port, index)}`,
        label: formatPortLabel(port, index),
        port,
      }));
      setPorts(options);

      if (preferredPort) {
        const match = options.find((option) => option.port === preferredPort);
        if (match) {
          setSelectedPortKey(match.key);
          selectedPortRef.current = match.port;
          return;
        }
      }

      const selected = options.find((option) => option.key === selectedPortKey) ?? options[0];
      setSelectedPortKey(selected?.key ?? '');
      selectedPortRef.current = selected?.port ?? null;
    } catch (error) {
      console.error('Failed to refresh serial ports:', error);
      setPorts([]);
      setSelectedPortKey('');
      selectedPortRef.current = null;
    }
  }, [isSupported, selectedPortKey]);

  const cleanupSerial = useCallback(async () => {
    const reader = readerRef.current;
    const port = portRef.current;
    readerRef.current = null;
    portRef.current = null;

    if (reader) {
      try {
        await reader.cancel();
      } catch (error) {
        console.error('Failed to cancel reader:', error);
      }
      reader.releaseLock();
    }

    try {
      await readableClosedRef.current;
    } catch (error) {
      console.error('Readable stream close failed:', error);
    } finally {
      readableClosedRef.current = Promise.resolve();
    }

    if (port) {
      try {
        await port.close();
      } catch (error) {
        console.error('Failed to close port:', error);
      }
    }
  }, []);

  const readLoop = useCallback(async (reader: ReadableStreamDefaultReader<string>) => {
    let buffer = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;

        buffer += value;
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const message = rawLine.trim();
          if (!message) continue;

          const now = new Date();
          const timestamp = now.toLocaleTimeString('en-US', {
            hour12: false,
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          });

          setLogs((prev) => [...prev, { id: logCountRef.current++, message, timestamp }]);
          const valueNum = parseValue(message);
          if (valueNum !== null) {
            setDataPoints((prev) => {
              const next = [...prev, { idx: pointCountRef.current++, t: timestamp, v: valueNum }];
              return next.length > MAX_POINTS ? next.slice(-MAX_POINTS) : next;
            });
          }
        }
      }
    } catch (error) {
      console.error('Serial read loop failed:', error);
    } finally {
      await cleanupSerial();
      setIsConnected(false);
      setConnectedLabel('');
    }
  }, [cleanupSerial]);

  const connectSelectedPort = useCallback(async (port: SerialPort, nextBaudRate: number) => {
    try {
      await cleanupSerial();
      await port.open({ baudRate: nextBaudRate });
      portRef.current = port;
      setConnectedLabel(formatPortLabel(port, 0));

      const decoder = new TextDecoderStream();
      readableClosedRef.current = (port.readable as ReadableStream<Uint8Array>).pipeTo(
        decoder.writable as WritableStream<Uint8Array>,
      );

      const reader = decoder.readable.getReader();
      readerRef.current = reader;
      setIsConnected(true);
      void readLoop(reader);
    } catch (error) {
      console.error('Failed to connect serial port:', error);
      await cleanupSerial();
      setIsConnected(false);
      setConnectedLabel('');
    }
  }, [cleanupSerial, readLoop]);

  const disconnect = useCallback(async () => {
    await cleanupSerial();
    setIsConnected(false);
    setConnectedLabel('');
  }, [cleanupSerial]);

  const send = useCallback(() => {
    sendQueueRef.current = sendQueueRef.current
      .then(async () => {
        const port = portRef.current;
        if (!port) return;
        const payload = sendText + lineEndingToSuffix(lineEnding);
        if (!payload) return;

        const writer = port.writable.getWriter();
        try {
          await writer.write(textEncoderRef.current.encode(payload));
        } finally {
          writer.releaseLock();
        }
        setSendText('');
      })
      .catch((error) => console.error('Failed to send serial payload:', error));
  }, [lineEnding, sendText]);

  const addPort = useCallback(async () => {
    try {
      const port = await navigator.serial.requestPort();
      await refreshAuthorizedPorts(port);
    } catch (error) {
      if ((error as Error).name !== 'NotAllowedError') {
        console.error('Failed to authorize port:', error);
      }
    }
  }, [refreshAuthorizedPorts]);

  const exportCsv = useCallback(() => {
    const rows = ['Timestamp,Message', ...logs.map((log) => `"${log.timestamp}","${log.message.replaceAll('"', '""')}"`)];
    const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `serial_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(link.href);
  }, [logs]);

  useEffect(() => {
    if (!isSupported) return;
    let isActive = true;
    void navigator.serial
      .getPorts()
      .then((authorized) => {
        if (!isActive) return;
        const options: PortOption[] = authorized.map((port, index) => ({
          key: `${index}-${formatPortLabel(port, index)}`,
          label: formatPortLabel(port, index),
          port,
        }));
        setPorts(options);
        setSelectedPortKey((prev) => {
          if (options.some((option) => option.key === prev)) return prev;
          return options[0]?.key ?? '';
        });
      })
      .catch((error) => console.error('Initial serial port refresh failed:', error));

    return () => {
      isActive = false;
    };
  }, [isSupported]);

  useEffect(() => {
    const found = ports.find((option) => option.key === selectedPortKey);
    selectedPortRef.current = found?.port ?? null;
  }, [ports, selectedPortKey]);

  useEffect(() => {
    if (!autoScroll) return;
    logsEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [autoScroll, logs]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    window.localStorage.setItem('neoserial_theme', theme);
  }, [theme]);

  useEffect(() => {
    return () => {
      void cleanupSerial();
    };
  }, [cleanupSerial]);

  if (!isSupported) {
    return (
      <div style={{ minHeight: '100vh', background: 'var(--bg)', color: 'var(--text)', display: 'grid', placeItems: 'center' }}>
        <div style={{ border: '1px solid var(--border)', borderRadius: 6, padding: 24, width: 'min(90vw, 420px)' }}>
          <div style={{ fontWeight: 600, marginBottom: 8 }}>Web Serial API not supported</div>
          <div style={{ color: 'var(--muted)', fontSize: 12 }}>Use Chrome, Edge, or Opera.</div>
        </div>
      </div>
    );
  }

  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg)', color: 'var(--text)', display: 'flex', flexDirection: 'column' }}>
      <header
        style={{
          borderBottom: '1px solid var(--border)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '12px 20px',
        }}
      >
        <div style={{ fontSize: 13, fontWeight: 600, letterSpacing: '0.04em' }}>serial monitor</div>
        <button
          type="button"
          onClick={() => setTheme((curr) => (curr === 'dark' ? 'light' : 'dark'))}
          style={{ border: '1px solid var(--border)', borderRadius: 4, padding: '4px 10px', fontSize: 11, color: 'var(--muted)' }}
        >
          {theme === 'dark' ? 'light' : 'dark'}
        </button>
      </header>

      <div style={{ display: 'grid', gridTemplateColumns: '260px 1fr', gap: 20, padding: 20, flex: 1 }}>
        <aside style={{ borderRight: '1px solid var(--border)', paddingRight: 16 }}>
          <div style={{ fontSize: 10, color: 'var(--muted)', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.08em' }}>
            connection
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <select
              value={selectedPortKey}
              onChange={(event) => setSelectedPortKey(event.target.value)}
              style={{ flex: 1, border: '1px solid var(--border)', borderRadius: 4, padding: '7px 10px', background: 'var(--surface)' }}
            >
              <option value="" disabled>
                {ports.length === 0 ? 'no ports authorized' : 'select port…'}
              </option>
              {ports.map((option) => (
                <option key={option.key} value={option.key}>
                  {option.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => void addPort()}
              style={{ border: '1px solid var(--border)', borderRadius: 4, padding: '7px 10px', background: 'var(--surface)' }}
            >
              + add
            </button>
          </div>

          <div style={{ marginTop: 12, fontSize: 11, color: 'var(--muted)' }}>baud rate</div>
          <select
            value={baudRate}
            onChange={async (event) => {
              const next = Number(event.target.value);
              setBaudRate(next);
              if (isConnected && selectedPortRef.current) {
                await disconnect();
                await connectSelectedPort(selectedPortRef.current, next);
              }
            }}
            style={{ width: '100%', border: '1px solid var(--border)', borderRadius: 4, padding: '7px 10px', background: 'var(--surface)' }}
          >
            {BAUD_RATES.map((rate) => (
              <option key={rate} value={rate}>
                {rate}
              </option>
            ))}
          </select>

          <div style={{ marginTop: 10, display: 'flex', gap: 8 }}>
            {!isConnected ? (
              <button
                type="button"
                onClick={() => {
                  if (selectedPort) void connectSelectedPort(selectedPort, baudRate);
                }}
                disabled={!selectedPort}
                style={{
                  flex: 1,
                  border: '1px solid var(--text)',
                  background: 'var(--text)',
                  color: 'var(--bg)',
                  borderRadius: 4,
                  padding: '8px 10px',
                  opacity: selectedPort ? 1 : 0.5,
                }}
              >
                connect
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void disconnect()}
                style={{ flex: 1, border: '1px solid var(--red)', background: 'var(--red)', color: '#fff', borderRadius: 4, padding: '8px 10px' }}
              >
                disconnect
              </button>
            )}
          </div>

          <div style={{ marginTop: 12, fontSize: 11, color: isConnected ? 'var(--green)' : 'var(--red)' }}>
            {isConnected ? connectedLabel || 'connected' : 'disconnected'}
          </div>

          <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
            <button type="button" onClick={() => { setLogs([]); setDataPoints([]); }} style={{ border: '1px solid var(--border)', borderRadius: 4, padding: '7px 10px', background: 'transparent' }}>
              clear
            </button>
            <button
              type="button"
              onClick={exportCsv}
              disabled={logs.length === 0}
              style={{ border: '1px solid var(--border)', borderRadius: 4, padding: '7px 10px', background: 'transparent', opacity: logs.length ? 1 : 0.5 }}
            >
              export .csv
            </button>
            <button type="button" onClick={() => void refreshAuthorizedPorts()} style={{ border: '1px solid var(--border)', borderRadius: 4, padding: '7px 10px', background: 'transparent' }}>
              refresh
            </button>
          </div>
        </aside>

        <main style={{ minWidth: 0, display: 'flex', flexDirection: 'column' }}>
          <div style={{ display: 'flex', borderBottom: '1px solid var(--border)' }}>
            {(['monitor', 'graphs'] as Tab[]).map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => setTab(value)}
                style={{
                  border: 'none',
                  background: 'none',
                  padding: '8px 16px',
                  fontSize: 12,
                  color: tab === value ? 'var(--text)' : 'var(--muted)',
                  borderBottom: tab === value ? '2px solid var(--text)' : '2px solid transparent',
                }}
              >
                {value}
              </button>
            ))}
          </div>

          {tab === 'monitor' && (
            <div style={{ border: '1px solid var(--border)', borderTop: 'none', background: 'var(--surface)', flex: 1, display: 'flex', flexDirection: 'column' }}>
              <div style={{ padding: '8px 12px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--muted)' }}>
                <span>output</span>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <input type="checkbox" checked={autoScroll} onChange={(event) => setAutoScroll(event.target.checked)} />
                  scroll
                </label>
              </div>

              <div style={{ padding: '12px', overflowY: 'auto', height: 'min(36rem, 62vh)' }}>
                {logs.length === 0 ? (
                  <div style={{ color: 'var(--muted)', fontSize: 12 }}>waiting for data…</div>
                ) : (
                  logs.map((log) => (
                    <div key={log.id} style={{ display: 'flex', gap: 10, fontSize: 12, marginBottom: 2 }}>
                      <span style={{ color: 'var(--muted)', fontSize: 11, flexShrink: 0 }}>{log.timestamp}</span>
                      <span style={{ color: 'var(--green)', wordBreak: 'break-all' }}>{log.message}</span>
                    </div>
                  ))
                )}
                <div ref={logsEndRef} />
              </div>

              <div style={{ borderTop: '1px solid var(--border)', padding: '10px 12px', display: 'flex', gap: 8, background: 'var(--bg)' }}>
                <select
                  value={lineEnding}
                  onChange={(event) => setLineEnding(event.target.value as LineEnding)}
                  disabled={!isConnected}
                  style={{ border: '1px solid var(--border)', borderRadius: 4, padding: '7px 10px', background: 'var(--surface)', opacity: isConnected ? 1 : 0.5 }}
                >
                  <option value="none">no ending</option>
                  <option value="lf">newline \n</option>
                  <option value="cr">return \r</option>
                  <option value="crlf">both \r\n</option>
                </select>

                <form
                  style={{ display: 'contents' }}
                  onSubmit={(event) => {
                    event.preventDefault();
                    send();
                  }}
                >
                  <input
                    value={sendText}
                    onChange={(event) => setSendText(event.target.value)}
                    disabled={!isConnected}
                    placeholder={isConnected ? 'type message…' : 'connect to send'}
                    style={{ flex: 1, border: '1px solid var(--border)', borderRadius: 4, padding: '8px 10px', background: 'var(--surface)', opacity: isConnected ? 1 : 0.5 }}
                  />
                  <button
                    type="submit"
                    disabled={!isConnected}
                    style={{ border: 'none', borderRadius: 4, padding: '8px 16px', background: 'var(--text)', color: 'var(--bg)', opacity: isConnected ? 1 : 0.5 }}
                  >
                    send
                  </button>
                </form>
              </div>
            </div>
          )}

          {tab === 'graphs' && (
            <div style={{ border: '1px solid var(--border)', borderTop: 'none', background: 'var(--surface)', padding: 14 }}>
              {dataPoints.length === 0 ? (
                <div style={{ height: 300, display: 'grid', placeItems: 'center', color: 'var(--muted)', fontSize: 12 }}>
                  no numeric data yet — connect and receive data
                </div>
              ) : (
                <>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 10, marginBottom: 12 }}>
                    {[
                      ['latest', latest.toFixed(1)],
                      ['min', minVal.toFixed(1)],
                      ['max', maxVal.toFixed(1)],
                      ['avg', avgVal.toFixed(1)],
                    ].map(([label, value]) => (
                      <div key={label} style={{ border: '1px solid var(--border)', borderRadius: 4, padding: '10px 12px' }}>
                        <div style={{ fontSize: 20, fontWeight: 700 }}>{value}</div>
                        <div style={{ fontSize: 10, color: 'var(--muted)', letterSpacing: '0.06em', textTransform: 'uppercase' }}>{label}</div>
                      </div>
                    ))}
                  </div>
                  <ResponsiveContainer width="100%" height={320}>
                    <LineChart data={dataPoints}>
                      <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                      <XAxis dataKey="t" tick={{ fontSize: 10, fill: 'var(--muted)' }} interval="preserveStartEnd" />
                      <YAxis tick={{ fontSize: 10, fill: 'var(--muted)' }} width={36} />
                      <Tooltip
                        contentStyle={{
                          background: 'var(--surface)',
                          border: '1px solid var(--border)',
                          color: 'var(--text)',
                          borderRadius: 4,
                          fontSize: 11,
                        }}
                      />
                      <Line type="monotone" dataKey="v" stroke="#6366f1" strokeWidth={2} dot={false} />
                    </LineChart>
                  </ResponsiveContainer>
                </>
              )}
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
