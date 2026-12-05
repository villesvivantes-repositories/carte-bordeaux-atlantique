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

  if (route === 'worker') {
    return <ColabWorkerPage />;
  }

  if (route === 'explorer') {
    return (
      <LidarPainterlyLab
        initialCenterE={labCoords.centerE}
        initialCenterN={labCoords.centerN}
      />
    );
  }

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

  return (
    <AuthProvider>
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
