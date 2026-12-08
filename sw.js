"use strict";

const SW_VERSION = "iron-track-sw-v1";
const DB_NAME = "IronTrackLocal";
const DB_VERSION = 1;
const NUT_STORE_PROFILE = "nutrition_profile";
const NUT_STORE_DAILY_PREFIX = "nutrition_daily_";

// 1. Instalación y activación inmediata
self.addEventListener("install", (event) => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// 2. Utilidades de fecha y acceso directo a IndexedDB (IronTrackLocal)
function getTodayKey() {
  const d = new Date();
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0")
  ].join("-");
}

function openIronDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("settings")) {
        db.createObjectStore("settings", { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains("records")) {
        db.createObjectStore("records", { keyPath: "id", autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbGet(db, key) {
  return new Promise((resolve, reject) => {
    const req = db.transaction("settings", "readonly").objectStore("settings").get(key);
    req.onsuccess = () => resolve(req.result?.value);
    req.onerror = () => reject(req.error);
  });
}

async function dbPut(db, key, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("settings", "readwrite");
    tx.objectStore("settings").put({ key, value });
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

// 3. Evaluación de Horario Humano y Ranuras Pendientes
function isWithinAwakeWindow(profile) {
  const now = new Date();
  const currentMins = now.getHours() * 60 + now.getMinutes();
  const wakeMins = (profile?.wakeHour ?? 7) * 60;
  const sleepMins = (profile?.sleepHour ?? 22) * 60;
  return currentMins >= wakeMins && currentMins < sleepMins;
}

function getScheduledSlotIndex(partsCount, wakeHour = 7, sleepHour = 22) {
  const now = new Date();
  const currentMins = now.getHours() * 60 + now.getMinutes();
  const wakeMins = wakeHour * 60;
  const sleepMins = sleepHour * 60;
  if (currentMins < wakeMins || currentMins >= sleepMins) return -1;

  const span = sleepMins - wakeMins;
  const slotDuration = span / partsCount;
  const idx = Math.floor((currentMins - wakeMins) / slotDuration);
  return Math.min(partsCount - 1, Math.max(0, idx));
}

async function checkAndNotifySlot(forceTest = false) {
  let db;
  try {
    db = await openIronDB();
    const profileWrap = await dbGet(db, NUT_STORE_PROFILE);
    const target = profileWrap?.activeTarget;
    if (!target) return;

    if (!forceTest && !isWithinAwakeWindow(target)) return;

    const todayKey = `${NUT_STORE_DAILY_PREFIX}${getTodayKey()}`;
    let daily = await dbGet(db, todayKey);
    const partsCount = target.partsCount || 4;

    if (!daily) {
      const keys = ["calories", "proteinG", "carbsG", "fatG", "fiberG", "waterMl"];
      const completed = {};
      keys.forEach((k) => {
        completed[k] = Array.from({ length: partsCount }, () => false);
      });
      daily = { date: getTodayKey(), partsCount, completed, snoozeUntil: 0 };
      await dbPut(db, todayKey, daily);
    }

    if (!forceTest && daily.snoozeUntil && Date.now() < daily.snoozeUntil) return;

    const slotIdx = forceTest
      ? daily.completed.calories.findIndex((done) => !done)
      : getScheduledSlotIndex(partsCount, target.wakeHour, target.sleepHour);

    if (slotIdx < 0) return;

    // Verificar si esa ranura o anteriores siguen pendientes
    const isSlotPending = !daily.completed.calories[slotIdx];
    if (!isSlotPending && !forceTest) return;

    const pctSteps = partsCount === 3 ? [33, 67, 100] : [25, 50, 75, 100];
    const targetPct = pctSteps[slotIdx];
    const calPart = target.divisions.calories[slotIdx];
    const protPart = target.divisions.proteinG[slotIdx];
    const waterPart = target.divisions.waterMl[slotIdx];

    await self.registration.showNotification(
      `⚡ RANURA ${slotIdx + 1}/${partsCount} · IRON TRACK (${targetPct}%)`,
      {
        body: `Carga táctil lista: ${calPart} kcal · ${protPart}g Proteína · ${waterPart}ml Agua. ¡Completa tu bloque!`,
        icon: "./icon-192.png",
        badge: "./icon-192.png",
        tag: "iron-track-nutrition-slot",
        renotify: true,
        requireInteraction: true,
        data: { slotIdx, partsCount, todayKey },
        actions: [
          { action: "complete_slot", title: `⚡ Cargar Ranura ${slotIdx + 1}` },
          { action: "snooze_30", title: "⏰ +30 min" }
        ]
      }
    );
  } catch (err) {
    console.error("SW Nutrition check error:", err);
  } finally {
    if (db) db.close();
  }
}

// 4. Manejo de clics en la notificación (incluso con la app cerrada)
self.addEventListener("notificationclick", (event) => {
  const action = event.action;
  const data = event.notification.data || {};
  event.notification.close();

  event.waitUntil(
    (async () => {
      let db;
      try {
        db = await openIronDB();
        const todayKey = data.todayKey || `${NUT_STORE_DAILY_PREFIX}${getTodayKey()}`;
        const daily = await dbGet(db, todayKey);

        if (action === "snooze_30" && daily) {
          daily.snoozeUntil = Date.now() + 30 * 60 * 1000;
          await dbPut(db, todayKey, daily);
          return;
        }

        if (action === "complete_slot" && daily && typeof data.slotIdx === "number") {
          const partsCount = daily.partsCount || 4;
          Object.keys(daily.completed).forEach((k) => {
            for (let i = 0; i <= data.slotIdx; i++) {
              if (i < partsCount) daily.completed[k][i] = true;
            }
          });
          daily.snoozeUntil = 0;
          await dbPut(db, todayKey, daily);

          // Notificar si alguna ventana está abierta para que refresque su HUD
          const allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
          for (const client of allClients) {
            client.postMessage({ type: "NUTRITION_UPDATED_FROM_SW" });
          }
          return;
        }

        // Si tocó el cuerpo de la notificación: abrir o enfocar IRON TRACK con la ventana flotante HUD
        const allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        if (allClients.length > 0) {
          const client = allClients[0];
          await client.focus();
          client.postMessage({ type: "OPEN_GAMER_HUD_MODAL" });
        } else {
          await self.clients.openWindow("./index.html?hud=nutrition");
        }
      } catch (err) {
        console.error("SW notificationclick error:", err);
      } finally {
        if (db) db.close();
      }
    })()
  );
});

// 5. Mensajes desde la app (para probar notificación o sincronizar)
self.addEventListener("message", (event) => {
  if (event.data?.type === "CHECK_NUTRITION_SLOT") {
    event.waitUntil(checkAndNotifySlot(Boolean(event.data.forceTest)));
  }
});

// 6. Periodic Background Sync (cuando el navegador lo habilita en PWA instalada)
self.addEventListener("periodicsync", (event) => {
  if (event.tag === "iron-track-nutrition-check") {
    event.waitUntil(checkAndNotifySlot(false));
  }
});
