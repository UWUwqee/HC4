import { createRoot } from 'react-dom/client';
import { ClerkProvider } from '@clerk/react';
import App from './App.tsx';
import './index.css';

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/service-worker.js')
    .catch((error: unknown) => console.error('Offline scanner service worker could not be registered:', error));
}

const root = createRoot(document.getElementById('root')!);
const isOfflineScanner = new URLSearchParams(window.location.search).get('offline-scan') === '1';

if (isOfflineScanner) {
  void import('./components/OfflineAppointmentScanner')
    .then(({ OfflineAppointmentScanner }) => root.render(<OfflineAppointmentScanner />))
    .catch((error: unknown) => {
      console.error('Offline appointment scanner could not be loaded:', error);
      root.render(<main className="p-6 text-center text-sm text-rose-800">The scanner could not be loaded. Reconnect to the internet, open the scanner once, and try again.</main>);
    });
} else {
  const publishableKey =
    (import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined)
    || (import.meta.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY as string | undefined);

  if (!publishableKey) {
    throw new Error('Missing Clerk publishable key. Set VITE_CLERK_PUBLISHABLE_KEY (or NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY).');
  }

  root.render(
    <ClerkProvider
      publishableKey={publishableKey}
      localization={{ signIn: { start: {
        title: 'Sign in to Health Center',
        titleCombined: 'Sign in to Health Center',
      } } }}
    >
      <App />
    </ClerkProvider>,
  );
}
