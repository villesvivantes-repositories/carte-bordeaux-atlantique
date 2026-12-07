import { useEffect, useState } from 'react';
import { AuthProvider } from './lib/AuthContext';
import { InternalStudioApp } from './studio/InternalStudioApp';
import { PublicMapViewer } from './viewer/PublicMapViewer';
import { ColabWorkerPage } from './worker/ColabWorkerPage';
import { LidarPainterlyLab } from './lab3d/LidarPainterlyLab';

type AppRoute = 'explorer' | 'atelier' | 'viewer' | 'worker';

function readRoute(): AppRoute {
  const path = window.location.pathname.toLowerCase();
  const hash = window.location.hash.toLowerCase();
  if (path.startsWith('/worker') || hash.startsWith('#/worker')) return 'worker';
  if (path.startsWith('/atelier') || hash.startsWith('#/atelier')) return 'atelier';
  if (path.startsWith('/viewer') || hash.startsWith('#/viewer')) return 'viewer';
  return 'explorer';
}

export default function App() {
  const [route, setRoute] = useState<AppRoute>(() => readRoute());
  const [labCoords, setLabCoords] = useState<{ centerE?: number; centerN?: number }>({});
  const [darkMode, setDarkMode] = useState<boolean>(false);
  const [gmpQuotaExceeded, setGmpQuotaExceeded] = useState<boolean>(false);

  useEffect(() => {
    const onQuotaExceeded = () => setGmpQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', onQuotaExceeded);
    return () => window.removeEventListener('gmp-quota-exceeded', onQuotaExceeded);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) root.classList.add('dark');
    else root.classList.remove('dark');
  }, [darkMode]);

  useEffect(() => {
    const onNav = () => setRoute(readRoute());
    window.addEventListener('popstate', onNav);
    window.addEventListener('hashchange', onNav);
    return () => {
      window.removeEventListener('popstate', onNav);
      window.removeEventListener('hashchange', onNav);
    };
  }, []);

  const openExplorer = (centerE?: number, centerN?: number) => {
    window.history.pushState({}, '', '/');
    setLabCoords({ centerE, centerN });
    setRoute('explorer');
  };

  const openPublicViewer = () => {
    window.history.pushState({}, '', '/viewer');
    setRoute('viewer');
  };

  const openAtelier = () => {
    window.history.pushState({}, '', '/atelier');
    setRoute('atelier');
  };

  const quotaBanner = gmpQuotaExceeded ? (
    <div
      role="alert"
      className="fixed top-3 left-1/2 -translate-x-1/2 z-[100] max-w-2xl w-[94vw] bg-amber-50 border border-amber-300 text-amber-950 px-4 py-2.5 rounded-xl shadow-lg flex items-start justify-between gap-3 text-xs"
    >
      <div className="leading-relaxed">
        <span className="font-semibold">Google Maps demo API key quota reached.</span>{' '}
        The shared demo key has temporarily hit its usage limit. To continue uninterrupted,
        configure your own Google Maps Platform API key.{' '}
        <a
          href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
          target="_blank"
          rel="noopener noreferrer"
          className="underline font-semibold text-amber-900 hover:text-amber-700"
        >
          Learn how to resolve quota errors
        </a>
      </div>
      <button
        type="button"
        onClick={() => setGmpQuotaExceeded(false)}
        className="shrink-0 px-2 py-0.5 rounded-md bg-amber-200/70 hover:bg-amber-200 text-amber-950 font-semibold cursor-pointer"
        aria-label="Fermer l'alerte quota Google Maps"
      >
        ×
      </button>
    </div>
  ) : null;

  if (route === 'worker') {
    return (
      <>
        {quotaBanner}
        <ColabWorkerPage />
      </>
    );
  }

  if (route === 'explorer') {
    return (
      <>
        {quotaBanner}
        <LidarPainterlyLab
          initialCenterE={labCoords.centerE}
          initialCenterN={labCoords.centerN}
        />
      </>
    );
  }

  return (
    <AuthProvider>
      {quotaBanner}
      {route === 'viewer' ? (
        <PublicMapViewer
          onOpenStudio={openAtelier}
          darkMode={darkMode}
          onToggleDarkMode={() => setDarkMode((d) => !d)}
        />
      ) : (
        <InternalStudioApp
          onBackToPublicViewer={openPublicViewer}
          onOpenLidarLab={openExplorer}
          darkMode={darkMode}
          onToggleDarkMode={() => setDarkMode((d) => !d)}
        />
      )}
    </AuthProvider>
  );
}

