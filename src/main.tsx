import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';

// Guard against Firestore SDK internal watch target assertion errors (ID: ca9 / b815)
// Guard against Firestore SDK internal watch target assertion errors and daily free-tier quota limits
window.addEventListener('unhandledrejection', (event) => {
  const reason = event?.reason;
  const msg = typeof reason === 'string' ? reason : reason?.message || '';
  const code = (reason as any)?.code;
  if (
    (msg.includes('FIRESTORE') && (msg.includes('INTERNAL ASSERTION') || msg.includes('ca9') || msg.includes('b815'))) ||
    code === 'resource-exhausted' ||
    msg.toLowerCase().includes('quota') ||
    msg.toLowerCase().includes('free daily read units')
  ) {
    console.warn('[Firestore Quota / Handled Notice]:', msg);
    event.preventDefault();
  }
});

window.addEventListener('error', (event) => {
  const msg = event?.message || '';
  const reason = (event as any)?.error;
  const code = reason?.code;
  const reasonMsg = typeof reason === 'string' ? reason : reason?.message || '';
  if (
    (msg.includes('FIRESTORE') && (msg.includes('INTERNAL ASSERTION') || msg.includes('ca9') || msg.includes('b815'))) ||
    code === 'resource-exhausted' ||
    msg.toLowerCase().includes('quota') ||
    reasonMsg.toLowerCase().includes('quota') ||
    msg.toLowerCase().includes('free daily read units')
  ) {
    console.warn('[Firestore Quota / Handled Error Notice]:', msg || reasonMsg);
    event.preventDefault();
  }
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
