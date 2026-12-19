// Re-exports only the Firebase APIs Concur uses. Bundled once into public/vendor/firebase.bundle.js.
export { initializeApp } from 'firebase/app';
export { initializeAppCheck, ReCaptchaV3Provider, ReCaptchaEnterpriseProvider } from 'firebase/app-check';
// initializeAuth (not getAuth) so no popup/redirect resolver is bundled: getAuth would load
// https://apis.google.com/js/api.js, which the CSP blocks and the app never needs.
export { initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, signInAnonymously, onAuthStateChanged, connectAuthEmulator } from 'firebase/auth';
export {
  getDatabase, ref, get, set, update, remove, onValue, onDisconnect, serverTimestamp,
  query, orderByValue, limitToFirst, connectDatabaseEmulator, goOnline, goOffline
} from 'firebase/database';
