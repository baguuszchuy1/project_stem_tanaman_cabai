import { appConfig, firebaseConfig, isFirebaseConfigured } from "./config.js";

const FIREBASE_VERSION = "10.14.1";
const MQTT_WS_URL = "wss://broker.emqx.io:8084/mqtt";
const TOPIC_DEVICE = "aguscuy/irrigation/device";
const TOPIC_CONTROL = "aguscuy/irrigation/control";
const HISTORY_STORAGE_KEY = "aguscuy_irrigation_history";

function loadLocalHistory() {
  try {
    const saved = JSON.parse(localStorage.getItem(HISTORY_STORAGE_KEY) || "[]");
    if (Array.isArray(saved)) state.history = saved;
  } catch {
    state.history = [];
  }
}

function saveLocalHistory() {
  try {
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(state.history));
  } catch {}
}

const $ = (id) => document.getElementById(id);
const elements = {
  authDialog: $("auth-dialog"),
  authError: $("auth-error"),
  authGate: $("auth-gate"),
  authHeaderButton: $("auth-header-button"),
  chartMessage: $("chart-message"),
  confirmDialog: $("confirm-dialog"),
  confirmMessage: $("confirm-message"),
  confirmAccept: $("confirm-accept"),
  controlFeedback: $("control-feedback"),
  controlLock: $("control-lock"),
  dashboard: $("dashboard-content"),
  demoBadge: $("demo-badge"),
  deviceStatus: $("device-status"),
  deviceStatusText: $("device-status-text"),
  lastUpdate: $("last-update"),
  loginForm: $("login-form"),
  loginSubmit: $("login-submit"),
  modeAuto: $("mode-auto"),
  modeManual: $("mode-manual"),
  pumpOff: $("pump-off"),
  pumpOn: $("pump-on"),
};

const state = {
  auth: null,
  chart: null,
  control: { mode: "auto", pumpCommand: "off" },
  controlLoaded: false,
  lastCommandSentMs: 0,
  db: null,
  demo: false,
  demoControl: { mode: "auto", pumpCommand: "off" },
  demoHistoryTimer: 0,
  demoManualStartedAt: 0,
  device: null,
  firebase: null,
  history: [],
  lastHistorySavedMs: 0,
  mqttClient: null,
  mqttConnected: false,
  pendingCommand: false,
  range: 60,
  user: null,
};

const relativeTime = new Intl.RelativeTimeFormat("id", { numeric: "auto" });
const shortTime = new Intl.DateTimeFormat("id-ID", { hour: "2-digit", minute: "2-digit" });
const fullDateTime = new Intl.DateTimeFormat("id-ID", {
  dateStyle: "medium",
  timeStyle: "medium",
});
let confirmResolver = null;

function isDeviceOnline(device = state.device) {
  if (!device || !Number.isFinite(device.lastUpdate)) return false;
  return Date.now() - device.lastUpdate <= appConfig.offlineAfterSeconds * 1000;
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function formatRelativeTime(timestamp) {
  if (!Number.isFinite(timestamp)) return "belum pernah";
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 5) return "baru saja";
  if (seconds < 60) return `${seconds} detik lalu`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return relativeTime.format(-minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return relativeTime.format(-hours, "hour");
  return relativeTime.format(-Math.floor(hours / 24), "day");
}

function formatUptime(value) {
  const seconds = finiteNumber(value);
  if (seconds === null) return "—";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}h ${hours}j`;
  if (hours > 0) return `${hours}j ${minutes}m`;
  return `${minutes}m ${Math.floor(seconds % 60)}d`;
}

function renderDevice() {
  const device = state.device;
  const soil = finiteNumber(device?.soil);
  const soilRaw = finiteNumber(device?.soilRaw);
  const temperature = finiteNumber(device?.temperature);
  const humidity = finiteNumber(device?.humidity);
  const rssi = finiteNumber(device?.wifiRssi);
  const pump = device?.pump === true;

  if (!state.controlLoaded && device) {
    state.control.mode = device.mode === "manual" ? "manual" : "auto";
    state.control.pumpCommand = pump ? "on" : "off";
  }

  const effectiveMode = device?.mode || state.control.mode;

  $("soil-value").textContent = soil === null ? "—" : Math.round(soil);
  $("soil-raw").textContent = soilRaw === null ? "—" : Math.round(soilRaw);
  $("temperature-value").textContent = temperature === null ? "—" : temperature.toFixed(1);
  $("humidity-value").textContent = humidity === null ? "—" : Math.round(humidity);
  $("wifi-rssi").textContent = rssi === null ? "—" : `${Math.round(rssi)} dBm`;
  $("uptime").textContent = formatUptime(device?.uptime);
  $("current-mode").textContent = effectiveMode === "manual" ? "manual" : effectiveMode === "auto" ? "otomatis" : "—";

  const safeSoil = Math.max(0, Math.min(100, soil ?? 0));
  $("soil-progress-bar").style.width = `${safeSoil}%`;
  $("soil-progress").setAttribute("aria-valuenow", String(Math.round(safeSoil)));
  $("soil-progress").setAttribute("aria-valuetext", soil === null ? "Data tidak tersedia" : `${Math.round(safeSoil)} persen`);
  $("soil-condition").textContent = soil === null ? "—" : soil <= 30 ? "Perlu air" : soil >= 55 ? "Cukup air" : "Stabil";

  $("pump-value").textContent = device ? (pump ? "ON" : "OFF") : "—";
  $("pump-indicator").textContent = device ? (pump ? "Menyala" : "Berhenti") : "Menunggu";
  $("pump-card").classList.toggle("is-on", Boolean(device && pump));

  renderOnlineStatus();
  renderControl();
}

function renderOnlineStatus() {
  const online = isDeviceOnline();
  const hasTimestamp = Number.isFinite(state.device?.lastUpdate);
  elements.deviceStatus.classList.toggle("is-online", online);
  elements.deviceStatus.classList.toggle("is-offline", !online);
  elements.deviceStatusText.textContent = online ? "ESP Online" : hasTimestamp ? "ESP Offline" : "Menghubungkan";
  elements.lastUpdate.textContent = hasTimestamp
    ? `Diperbarui ${formatRelativeTime(state.device.lastUpdate)}`
    : "Menunggu data MQTT dari ESP32…";
  if (hasTimestamp) elements.lastUpdate.title = fullDateTime.format(new Date(state.device.lastUpdate));
}

function handleDeviceData(data) {
  if (!data || typeof data !== "object") return;
  const now = Date.now();
  state.device = {
    ...data,
    lastUpdate: data.lastUpdate || now,
  };

  // Sinkronkan tombol dengan status fisik aktual dari ESP32 (jeda 3 detik setelah klik tombol)
  if (now - state.lastCommandSentMs > 3000) {
    if (data.mode === "auto" || data.mode === "manual") {
      state.control.mode = data.mode;
    }
    if (typeof data.pump === "boolean") {
      state.control.pumpCommand = data.pump ? "on" : "off";
    }
  }

  // Tambahkan ke grafik riwayat tiap 60 detik
  if (now - state.lastHistorySavedMs >= 10000 || state.history.length === 0) {
    state.lastHistorySavedMs = now;
    const entry = {
      timestamp: now,
      soil: finiteNumber(data.soil),
      soilRaw: finiteNumber(data.soilRaw),
      temperature: finiteNumber(data.temperature),
      humidity: finiteNumber(data.humidity),
      pump: Boolean(data.pump),
      mode: data.mode || "auto",
    };
    state.history.push(entry);
    state.history = state.history.slice(-appConfig.historyLimit);
    saveLocalHistory();
    renderChart();
  }

  renderDevice();
}

function handleHistoryData(data) {
  const entries = data && typeof data === "object" ? Object.values(data) : [];
  const merged = [...entries, ...state.history]
    .filter((entry) => entry && Number.isFinite(entry.timestamp))
    .sort((a, b) => a.timestamp - b.timestamp);
  if (merged.length > 0) {
    state.history = merged.slice(-appConfig.historyLimit);
    saveLocalHistory();
    renderChart();
  }
}

function filteredHistory() {
  if (state.range === "all") return state.history;
  const cutoff = Date.now() - Number(state.range) * 60 * 1000;
  return state.history.filter((entry) => entry.timestamp >= cutoff);
}

function chartColors() {
  const styles = getComputedStyle(document.documentElement);
  return {
    text: styles.getPropertyValue("--muted").trim(),
    border: styles.getPropertyValue("--border").trim(),
    soil: styles.getPropertyValue("--primary").trim(),
    temperature: "#dc8b3d",
    humidity: "#4e9fc2",
  };
}

function renderChart() {
  const points = filteredHistory();
  if (!window.Chart) {
    elements.chartMessage.textContent = "Grafik belum termuat. Periksa koneksi ke CDN Chart.js.";
    elements.chartMessage.hidden = false;
    return;
  }

  if (state.chart) {
    state.chart.destroy();
    state.chart = null;
  }

  if (points.length === 0) {
    elements.chartMessage.textContent = state.history.length
      ? "Tidak ada data pada rentang waktu ini."
      : "Belum ada riwayat. Data grafik akan bertambah otomatis saat ESP32 aktif.";
    elements.chartMessage.hidden = false;
    return;
  }
  elements.chartMessage.hidden = true;

  const colors = chartColors();
  const labels = points.map((entry) => shortTime.format(new Date(entry.timestamp)));
  const values = (key) => points.map((entry) => finiteNumber(entry[key]));
  const context = $("history-chart").getContext("2d");

  state.chart = new window.Chart(context, {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: "Tanah",
          data: values("soil"),
          borderColor: colors.soil,
          backgroundColor: colors.soil,
          yAxisID: "percent",
          unit: "%",
          borderWidth: 2.5,
          pointRadius: 0,
          pointHoverRadius: 4,
          tension: 0.3,
          spanGaps: false,
        },
        {
          label: "Suhu",
          data: values("temperature"),
          borderColor: colors.temperature,
          backgroundColor: colors.temperature,
          yAxisID: "temperature",
          unit: "°C",
          borderWidth: 2,
          pointRadius: 0,
          pointHoverRadius: 4,
          tension: 0.3,
          spanGaps: false,
        },
        {
          label: "Udara",
          data: values("humidity"),
          borderColor: colors.humidity,
          backgroundColor: colors.humidity,
          yAxisID: "percent",
          unit: "%",
          borderWidth: 2,
          pointRadius: 0,
          pointHoverRadius: 4,
          tension: 0.3,
          spanGaps: false,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: {
          position: "bottom",
          labels: { color: colors.text, usePointStyle: true, pointStyle: "line", boxWidth: 24, padding: 18 },
        },
        tooltip: {
          callbacks: {
            title: (items) => points[items[0].dataIndex]
              ? fullDateTime.format(new Date(points[items[0].dataIndex].timestamp))
              : "",
            label: (item) => item.raw === null
              ? `${item.dataset.label}: tidak tersedia`
              : `${item.dataset.label}: ${Number(item.raw).toFixed(1)} ${item.dataset.unit}`,
          },
        },
      },
      scales: {
        x: {
          grid: { display: false },
          ticks: { color: colors.text, maxTicksLimit: 6, maxRotation: 0 },
          border: { color: colors.border },
        },
        percent: {
          min: 0,
          max: 100,
          position: "left",
          title: { display: true, text: "%", color: colors.text },
          grid: { color: colors.border },
          ticks: { color: colors.text, stepSize: 25 },
          border: { display: false },
        },
        temperature: {
          beginAtZero: true,
          suggestedMax: 40,
          position: "right",
          title: { display: true, text: "°C", color: colors.text },
          grid: { drawOnChartArea: false },
          ticks: { color: colors.text },
          border: { display: false },
        },
      },
    },
  });
}

function canControl() {
  return state.demo || Boolean(state.user);
}

function renderControl() {
  const allowed = canControl();
  const manual = state.control.mode === "manual";
  const online = isDeviceOnline();
  const pending = state.pendingCommand;
  const pumpActive = state.control.pumpCommand === "on";

  elements.modeAuto.disabled = !allowed || pending;
  elements.modeManual.disabled = !allowed || pending;
  elements.pumpOn.disabled = !allowed || pending || !manual || !online || pumpActive;
  elements.pumpOff.disabled = !allowed || pending || !manual || !pumpActive;

  for (const [button, mode] of [[elements.modeAuto, "auto"], [elements.modeManual, "manual"]]) {
    const active = state.control.mode === mode;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  }

  elements.controlLock.textContent = state.demo ? "Simulasi" : state.user ? "Akses pemilik (MQTT)" : "🔒 Perlu login";
}

function setControlFeedback(message, type = "") {
  elements.controlFeedback.textContent = message;
  elements.controlFeedback.classList.toggle("is-success", type === "success");
  elements.controlFeedback.classList.toggle("is-error", type === "error");
}

function updateAuthUi() {
  elements.authHeaderButton.textContent = state.user ? "Keluar" : "Masuk";
  const privateMode = appConfig.requireAuthForMonitoring && !state.demo;
  elements.authGate.hidden = !privateMode || Boolean(state.user);
  elements.dashboard.hidden = privateMode && !state.user;

  if (state.demo) setControlFeedback("Mode demo aktif — perintah hanya simulasi di browser.");
  else if (state.user) setControlFeedback(`Masuk sebagai ${state.user.email}. Kontrol real-time via MQTT siap.`);
  else setControlFeedback("Masuk sebagai pemilik untuk membuka kontrol.");
  renderControl();
}

function showToast(message, type = "success") {
  const toast = document.createElement("div");
  toast.className = `toast${type === "error" ? " is-error" : ""}`;
  toast.textContent = message;
  $("toast-region").append(toast);
  window.setTimeout(() => toast.remove(), 4500);
}

function askConfirmation(message, acceptLabel = "Ya, kirim") {
  if (confirmResolver) settleConfirmation(false);
  elements.confirmMessage.textContent = message;
  elements.confirmAccept.textContent = acceptLabel;
  elements.confirmDialog.showModal();
  return new Promise((resolve) => {
    confirmResolver = resolve;
  });
}

function settleConfirmation(value) {
  if (!confirmResolver) return;
  const resolve = confirmResolver;
  confirmResolver = null;
  if (elements.confirmDialog.open) elements.confirmDialog.close();
  resolve(value);
}

async function requestMode(mode) {
  if (!canControl() || state.control.mode === mode) return;
  const label = mode === "auto" ? "Otomatis" : "Manual";
  const approved = await askConfirmation(
    `Ubah ke mode ${label}? Perintah pompa manual akan direset ke OFF untuk keamanan.`,
    `Ubah ke ${label}`,
  );
  if (approved) await sendCommand({ mode, pumpCommand: "off" }, `Mode ${label}`);
}

async function requestPump(command) {
  if (!canControl() || state.control.mode !== "manual") return;
  const approved = await askConfirmation(
    command === "on"
      ? "Nyalakan pompa sekarang? Fail-safe akan mematikannya setelah maksimal 10 menit."
      : "Matikan pompa sekarang?",
    command === "on" ? "Ya, nyalakan" : "Ya, matikan",
  );
  if (approved) await sendCommand({ mode: "manual", pumpCommand: command }, command === "on" ? "Pompa ON" : "Pompa OFF");
}

async function sendCommand(desired, label) {
  if (state.pendingCommand) return;
  state.pendingCommand = true;
  const previousControl = { ...state.control };

  state.control = { ...desired };
  state.controlLoaded = true;
  if (state.device) {
    state.device.mode = desired.mode;
    if (desired.mode === "manual") {
      state.device.pump = desired.pumpCommand === "on";
    }
  }
  setControlFeedback(`Mengirim perintah ${label}…`);
  renderDevice();

  try {
    if (state.demo) {
      await new Promise((resolve) => window.setTimeout(resolve, 250));
      state.demoControl = { ...desired };
    } else {
      if (!state.mqttClient || !state.mqttConnected) {
        throw new Error("Koneksi MQTT belum siap. Periksa internet Anda.");
      }
      const payload = JSON.stringify({
        mode: desired.mode,
        pumpCommand: desired.pumpCommand,
        updatedAt: Date.now(),
      });
      state.lastCommandSentMs = Date.now();
      state.mqttClient.publish(TOPIC_CONTROL, payload, { qos: 0, retain: true });

      // Simpan cadangan ke Firebase jika tersedia
      if (state.db && state.firebase) {
        const { ref, serverTimestamp, update } = state.firebase;
        update(ref(state.db, "control"), {
          mode: desired.mode,
          pumpCommand: desired.pumpCommand,
          updatedAt: serverTimestamp(),
        }).catch(() => {});
      }
    }
    setControlFeedback(`${label} berhasil dikirim secara instan via MQTT.`, "success");
    showToast(`Perintah ${label} terkirim.`);
  } catch (error) {
    state.control = previousControl;
    const message = friendlyError(error);
    setControlFeedback(message, "error");
    showToast(message, "error");
  } finally {
    state.pendingCommand = false;
    renderDevice();
  }
}

function friendlyError(error) {
  const code = error?.code || "";
  const messages = {
    "auth/invalid-credential": "Email atau kata sandi salah.",
    "auth/invalid-email": "Format email tidak valid.",
    "auth/user-disabled": "Akun ini dinonaktifkan di Firebase Authentication.",
    "auth/too-many-requests": "Terlalu banyak percobaan. Tunggu beberapa menit lalu coba lagi.",
    "auth/network-request-failed": "Jaringan bermasalah. Periksa koneksi internet.",
    "PERMISSION_DENIED": "Izin ditolak. Periksa UID pemilik/perangkat dan Database Rules.",
  };
  return messages[code] || (code.includes("permission") ? messages.PERMISSION_DENIED : error?.message || "Terjadi kesalahan. Silakan coba lagi.");
}

async function startMqtt() {
  const mqttModule = await import("https://unpkg.com/mqtt@5.10.1/dist/mqtt.esm.js");
  const connectFn = mqttModule.default?.connect || mqttModule.connect;

  const client = connectFn(MQTT_WS_URL, {
    clientId: "web-aguscuy-" + Math.random().toString(16).substring(2, 10),
    clean: true,
    reconnectPeriod: 2000,
  });

  state.mqttClient = client;

  client.on("connect", () => {
    state.mqttConnected = true;
    client.subscribe([TOPIC_DEVICE, TOPIC_CONTROL]);
  });

  client.on("close", () => {
    state.mqttConnected = false;
  });

  client.on("message", (topic, message) => {
    try {
      const data = JSON.parse(message.toString());
      if (topic === TOPIC_DEVICE) {
        handleDeviceData(data);
      } else if (topic === TOPIC_CONTROL) {
        state.controlLoaded = true;
        state.control = {
          mode: data?.mode === "manual" ? "manual" : "auto",
          pumpCommand: data?.pumpCommand === "on" ? "on" : "off",
        };
        renderDevice();
      }
    } catch (err) {
      console.error("Gagal membaca pesan MQTT:", err);
    }
  });
}

async function loadFirebase() {
  const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`;
  const [appModule, authModule, databaseModule] = await Promise.all([
    import(`${base}/firebase-app.js`),
    import(`${base}/firebase-auth.js`),
    import(`${base}/firebase-database.js`),
  ]);

  const app = appModule.initializeApp(firebaseConfig);
  state.auth = authModule.getAuth(app);
  state.db = databaseModule.getDatabase(app);
  state.firebase = { ...appModule, ...authModule, ...databaseModule };

  // Muat riwayat awal dari Firebase jika ada
  const { ref, onValue, query, orderByKey, limitToLast } = state.firebase;
  const historyQuery = query(ref(state.db, "history"), orderByKey(), limitToLast(appConfig.historyLimit));
  onValue(historyQuery, (snapshot) => handleHistoryData(snapshot.val()), () => {});

  authModule.onAuthStateChanged(state.auth, (user) => {
    state.user = user;
    updateAuthUi();
  });
}

function openLogin() {
  if (state.demo) return;
  if (!state.auth) {
    showToast("Sistem login masih dimuat. Coba lagi sesaat.", "error");
    return;
  }
  elements.authError.hidden = true;
  if (!elements.authDialog.open) elements.authDialog.showModal();
  window.setTimeout(() => $("email").focus(), 50);
}

async function handleLogin(event) {
  event.preventDefault();
  if (!state.auth || !state.firebase) return;
  elements.loginSubmit.disabled = true;
  elements.loginSubmit.textContent = "Memeriksa…";
  elements.authError.hidden = true;

  try {
    await state.firebase.signInWithEmailAndPassword(state.auth, $("email").value.trim(), $("password").value);
    elements.loginForm.reset();
    elements.authDialog.close();
    showToast("Berhasil masuk. Kontrol pemilik telah dibuka.");
  } catch (error) {
    elements.authError.textContent = friendlyError(error);
    elements.authError.hidden = false;
  } finally {
    elements.loginSubmit.disabled = false;
    elements.loginSubmit.textContent = "Masuk";
  }
}

function bindEvents() {
  elements.authHeaderButton.addEventListener("click", async () => {
    if (state.user && state.firebase) {
      try {
        await state.firebase.signOut(state.auth);
        showToast("Anda telah keluar.");
      } catch (error) {
        showToast(friendlyError(error), "error");
      }
    } else openLogin();
  });
  $("gate-login-button").addEventListener("click", openLogin);
  $("auth-close").addEventListener("click", () => elements.authDialog.close());
  elements.loginForm.addEventListener("submit", handleLogin);
  elements.modeAuto.addEventListener("click", () => requestMode("auto"));
  elements.modeManual.addEventListener("click", () => requestMode("manual"));
  elements.pumpOn.addEventListener("click", () => requestPump("on"));
  elements.pumpOff.addEventListener("click", () => requestPump("off"));
  $("confirm-cancel").addEventListener("click", () => settleConfirmation(false));
  elements.confirmAccept.addEventListener("click", () => settleConfirmation(true));
  elements.confirmDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    settleConfirmation(false);
  });
  elements.confirmDialog.addEventListener("close", () => {
    if (confirmResolver) settleConfirmation(false);
  });

  for (const button of document.querySelectorAll(".range-button")) {
    button.addEventListener("click", () => {
      state.range = button.dataset.range === "all" ? "all" : Number(button.dataset.range);
      for (const other of document.querySelectorAll(".range-button")) {
        const active = other === button;
        other.classList.toggle("is-active", active);
        other.setAttribute("aria-pressed", String(active));
      }
      renderChart();
    });
  }

  window.addEventListener("load", renderChart, { once: true });
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", renderChart);
}

async function init() {
  bindEvents();
  loadLocalHistory();
  renderDevice();
  renderChart();
  window.setInterval(renderOnlineStatus, 1000);

  startMqtt().catch((err) => console.error("MQTT gagal dimuat:", err));

  if (isFirebaseConfigured()) {
    loadFirebase().catch((err) => console.error("Firebase gagal dimuat:", err));
  }
}

init();