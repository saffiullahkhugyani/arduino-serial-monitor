'use client';

import dynamic from 'next/dynamic';

const SerialMonitor = dynamic(() => import('./components/SerialMonitor'), {
  ssr: false,
  loading: () => (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', color: 'var(--muted)', fontFamily: 'monospace', fontSize: 13 }}>
      loading...
    </div>
  ),
});

export default function Home() {
  return <SerialMonitor />;
}
