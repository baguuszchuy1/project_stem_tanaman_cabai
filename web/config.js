// Firebase web config MEMANG aman dipublikasikan. Proteksi data dilakukan oleh
// Authentication dan Realtime Database Rules, bukan dengan menyembunyikan API key.
// Isi nilai berikut dari Firebase Console > Project settings > Your apps > Web app.
export const firebaseConfig = {
  apiKey: "AIzaSyBAHNMp9c2EAEeY1l0-GB7nf1t4GTIaqZ0",
  authDomain: "smart-irrigation-c1f4b.firebaseapp.com",
  databaseURL: "https://smart-irrigation-c1f4b-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "smart-irrigation-c1f4b",
  appId: "1:349815492744:web:1e945a6c560867ee020f3d",
};

export const appConfig = {
  // "auto": demo jika config belum diisi; "always": selalu demo; "never": wajib Firebase.
  demoMode: "auto",

  // false = monitoring publik read-only (default rules).
  // true  = dashboard baru dibuka setelah login. Gunakan juga database.rules.private.json.
  requireAuthForMonitoring: false,

  offlineAfterSeconds: 10,
  historyLimit: 200,
};

export function isFirebaseConfigured() {
  const required = ["apiKey", "authDomain", "databaseURL", "projectId", "appId"];
  return required.every((key) => {
    const value = firebaseConfig[key];
    return (
      typeof value === "string" &&
      value.length > 0 &&
      !value.includes("MASUKKAN") &&
      !value.includes("PROJECT_ID")
    );
  });
}
