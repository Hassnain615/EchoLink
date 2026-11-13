import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Session } from './core/session.js';
import { setSession, useAppState } from './ui/context.js';
import { HostApp } from './ui/HostApp.js';
import { FatalScreen, GuestApp, JoinScreen } from './ui/GuestApp.js';
import './styles.css';

const role = location.pathname.replace(/\/+$/, '') === '/host' ? 'host' : 'guest';
const session = new Session(role);
setSession(session);
(window as unknown as { __echolink: Session }).__echolink = session; // diagnostics & tests

function App() {
  const st = useAppState();
  if (st.phase === 'loading') return <div className="app splash" aria-busy="true"><div className="splash__ring" /></div>;
  if (st.phase === 'fatal') return <FatalScreen />;
  if (st.phase === 'join') return <JoinScreen />;
  return st.role === 'host' ? <HostApp /> : <GuestApp />;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

void session.init();

if ('serviceWorker' in navigator && (window.isSecureContext || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('/sw.js').catch(() => undefined);
}
