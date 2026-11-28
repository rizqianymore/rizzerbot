export const connectionState = {
  isPluginsLoaded: false,
  cleanIntervalStarted: false,
  primarySock: null,
  isStarting: false,
  reconnectTimer: null,
  keepAliveStop: null,
  stabilityStop: null,
  lastDisconnectAt: 0,
  reconnectAttempts: 0,
  pairingHintSent: false,
  unregisteredFailures: 0,
  // Di-set hanya saat koneksi WhatsApp benar-benar "open", bukan saat modul di-load.
  // Dipakai sebagai garis waktu "fresh": pesan yang lebih tua dari ini adalah history.
  startedAtSec: 0,
  isReady: false,
};

export function getPrimarySock() {
  return connectionState.primarySock;
}
