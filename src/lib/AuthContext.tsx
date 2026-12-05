import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import { auth, createGoogleDriveProvider } from './firebase';
import {
  getDriveAccessToken,
  getDriveAutoSyncPreference,
  isDriveAutoSyncEnabled,
  onDriveSyncStatusChange,
  setDriveAccessToken,
  setDriveAutoSyncEnabled,
  setDriveAutoSyncPreference,
} from './googleDriveSync';

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  authError: string | null;
  driveConnected: boolean;
  driveAutoSync: boolean;
  driveAutoSyncWanted: boolean;
  driveTokenExpired: boolean;
  signInWithGoogle: () => Promise<boolean>;
  connectGoogleDrive: (forceConsent?: boolean) => Promise<boolean>;
  toggleDriveAutoSync: (enabled: boolean) => void;
  signOutUser: () => Promise<void>;
  getIdToken: () => Promise<string | null>;
}

const AuthContext = createContext<AuthContextValue>({
  user: null,
  loading: true,
  authError: null,
  driveConnected: false,
  driveAutoSync: false,
  driveAutoSyncWanted: false,
  driveTokenExpired: false,
  signInWithGoogle: async () => false,
  connectGoogleDrive: async () => false,
  toggleDriveAutoSync: () => {},
  signOutUser: async () => {},
  getIdToken: async () => null,
});

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [driveConnected, setDriveConnected] = useState(false);
  const [driveAutoSync, setDriveAutoSync] = useState(false);
  const [driveAutoSyncWanted, setDriveAutoSyncWanted] = useState<boolean>(() =>
    getDriveAutoSyncPreference(),
  );
  const [driveTokenExpired, setDriveTokenExpired] = useState(false);
  const isSigningInRef = useRef(false);

  useEffect(() => {
    const unsubDrive = onDriveSyncStatusChange((status) => {
      setDriveConnected(status.connected);
      setDriveAutoSync(status.autoSyncEnabled);
      setDriveAutoSyncWanted(status.autoSyncWanted);
      setDriveTokenExpired(status.tokenExpired);
    });
    return () => unsubDrive();
  }, []);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setLoading(false);
      if (!nextUser) {
        setDriveAccessToken(null);
        setDriveConnected(false);
        setDriveAutoSync(false);
      } else if (!isSigningInRef.current && !getDriveAccessToken()) {
        // Token is kept strictly in memory (never persisted to localStorage)
        setDriveConnected(false);
        setDriveAutoSync(false);
      }
    });
    return () => unsub();
  }, []);

  const runGooglePopupSignIn = useCallback(
    async (enableAutoSyncOnSuccess: boolean, forceDriveConsent: boolean): Promise<boolean> => {
      setAuthError(null);
      isSigningInRef.current = true;
      try {
        const provider = createGoogleDriveProvider({
          forceConsent: forceDriveConsent,
          loginHint: auth.currentUser?.email ?? null,
        });
        const result = await signInWithPopup(auth, provider);
        const credential = GoogleAuthProvider.credentialFromResult(result);
        if (credential?.accessToken) {
          setDriveAccessToken(credential.accessToken);
          setDriveConnected(true);
          const shouldAutoSync = enableAutoSyncOnSuccess || getDriveAutoSyncPreference();
          if (shouldAutoSync) {
            setDriveAutoSyncPreference(true);
            setDriveAutoSyncEnabled(true);
            setDriveAutoSync(true);
          }
          return true;
        }
        setDriveConnected(false);
        return false;
      } catch (err) {
        setAuthError(
          err instanceof Error ? err.message : 'Échec de la connexion Google. Veuillez réessayer.',
        );
        return false;
      } finally {
        isSigningInRef.current = false;
      }
    },
    [],
  );

  const signInWithGoogle = useCallback(async () => {
    return runGooglePopupSignIn(false, false);
  }, [runGooglePopupSignIn]);

  const connectGoogleDrive = useCallback(
    async (forceConsent = false) => {
      return runGooglePopupSignIn(true, forceConsent);
    },
    [runGooglePopupSignIn],
  );

  const toggleDriveAutoSync = useCallback((enabled: boolean) => {
    setDriveAutoSyncPreference(enabled);
    setDriveAutoSyncEnabled(enabled);
    setDriveAutoSync(isDriveAutoSyncEnabled());
  }, []);

  const signOutUser = useCallback(async () => {
    setAuthError(null);
    setDriveAccessToken(null);
    setDriveConnected(false);
    setDriveAutoSync(false);
    await signOut(auth);
  }, []);

  const getIdToken = useCallback(async () => {
    if (!auth.currentUser) return null;
    return auth.currentUser.getIdToken();
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        authError,
        driveConnected,
        driveAutoSync,
        driveAutoSyncWanted,
        driveTokenExpired,
        signInWithGoogle,
        connectGoogleDrive,
        toggleDriveAutoSync,
        signOutUser,
        getIdToken,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
