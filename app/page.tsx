'use client';

import dynamic from 'next/dynamic';

const SerialMonitor = dynamic(() => import('./components/SerialMonitor'), {
  ssr: false,
  loading: () => (
    <div className="flex min-h-screen items-center justify-center bg-gray-900 text-sm text-gray-400">
      Loading serial monitor…
    </div>
  ),
});

export default function Home() {
  return <SerialMonitor />;
}
