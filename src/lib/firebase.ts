import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const GOOGLE_DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive.file'] as const;
export const googleAuthProvider = new GoogleAuthProvider();
export const googleDriveAuthProvider = new GoogleAuthProvider();
for (const scope of GOOGLE_DRIVE_SCOPES) {
  googleAuthProvider.addScope(scope);
  googleDriveAuthProvider.addScope(scope);
}
googleAuthProvider.setCustomParameters({
  include_granted_scopes: 'true',
});
googleDriveAuthProvider.setCustomParameters({
  prompt: 'consent',
  include_granted_scopes: 'true',
});

export function createGoogleDriveProvider(options?: {
  forceConsent?: boolean;
  loginHint?: string | null;
}): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  for (const scope of GOOGLE_DRIVE_SCOPES) {
    provider.addScope(scope);
  }
  const params: Record<string, string> = {
    include_granted_scopes: 'true',
  };
  if (options?.forceConsent) {
    params.prompt = 'consent';
  }
  if (options?.loginHint) {
    params.login_hint = options.loginHint;
  }
  provider.setCustomParameters(params);
  return provider;
}
