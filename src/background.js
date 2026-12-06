"use strict";

import { browser } from './lib/browser-shim.js'; // Chrome: aliases globalThis.chrome (no-op in Firefox)
import { Zabbix } from './lib/zabbix-promise.js';
import { encryptSettingKeys, decryptSettings } from './lib/crypto.js'

const icon = (name) => `images/${name}.png`
const ZABBIX_SERVERS_KEY = "ZabbixServers";
const ALARM_NAME = "default-alarm";
const DEBUG = false;
const log = (...args) => DEBUG && console.log(...args);

// Zabbix severity levels - replaces magic numbers 0-5
const SEVERITY = Object.freeze({
  NOT_CLASSIFIED: 0,
  INFORMATION: 1,
  WARNING: 2,
  AVERAGE: 3,
  HIGH: 4,
  DISASTER: 5,
  NONE: -1, // Used for "no triggers" state
});

browser.runtime.onMessage.addListener(handleMessage);
const handleAlarm = (alarm) => {
  if (alarm?.name === ALARM_NAME) {
    initialize();
  }
};

// Guarantee single registration (safe across MV3 restarts / HMR)
browser.alarms.onAlarm.removeListener(handleAlarm);
browser.alarms.onAlarm.addListener(handleAlarm);

const problemsUrl = (serverUrl) => `${serverUrl}/zabbix.php?action=problem.view`;

// MV3 Chrome: notifications are shown via the service worker registration,
// so clicks arrive as notificationclick events carrying the target URL.
function handleNotificationClick(event) {
  event.notification.close();
  const url = event.notification.data && event.notification.data.url;
  if (url) {
    event.waitUntil(clients.openWindow(url)); // eslint-disable-line no-undef
  }
}

// Firefox: notifications go through the notifications API. The per-server
// notification id lets us resolve the click target from settings.
async function handleFirefoxNotificationClick(notificationId) {
  const match = /^zabbix-vue-(?:batch-)?(.+)$/.exec(notificationId);
  if (!match) return;
  const settings = await getSettings();
  const server = settings && settings["servers"] &&
    settings["servers"].find((s) => s.alias === match[1]);
  if (server && server.url) {
    await browser.tabs.create({ url: problemsUrl(server.url) });
  }
}

if (__BROWSER__ === "firefox") { // eslint-disable-line no-undef
  browser.notifications.onClicked.addListener(handleFirefoxNotificationClick);
} else {
  self.addEventListener("notificationclick", handleNotificationClick);
}


browser.runtime.onInstalled.addListener( async () => {
  log(`onInstalled()`);

  await migrateOldSettings();
  await migrateAuthType();
  await migrateNotifySoundToServer();
  await migrateMinSeverityToGlobal();
  await migrateHideFiltersToGlobal();
  await initialize();
});
browser.runtime.onStartup.addListener( async () => {
  log(`onStartup()`);

  await migrateAuthType();
  await migrateNotifySoundToServer();
  await migrateMinSeverityToGlobal();
  await migrateHideFiltersToGlobal();
  await initialize();
});
self.addEventListener("activate", (event) => {
  log("activated for " + JSON.stringify(event))

  setAlarmState(60).then();
});

async function getSettings() {
  const settings = await browser.storage.local.get(ZABBIX_SERVERS_KEY);
  return settings[ZABBIX_SERVERS_KEY] ? JSON.parse(settings[ZABBIX_SERVERS_KEY]) : null;
}

async function migrateOldSettings() {
  /*
  * Up to version 2 of extension encrypted all data. Only pass and key are sensitive data
  * Converts old all encrypted format to only encrypt those two fields
  */
  let settings = await getSettings();
  if (settings) {
    if (Object.keys(settings).includes('iv')) {
      log("Found previous encrypted settings. Migrating")
      settings = await decryptSettings(JSON.stringify(settings))
      settings = await encryptSettingKeys(JSON.parse(settings));
      await browser.storage.local.set({"ZabbixServers": JSON.stringify(settings)});
      log("Migration complete")
    } else {
      //log("no IV keys " + JSON.stringify(settings))
    }
  } else {
    //log("no ZabbixServer keys")
  }
}

const AUTH_TYPES = ["password", "token", "guest"];

async function migrateAuthType() {
  /*
  * Persist an explicit authType per server ('password', 'token' or 'guest').
  * Previously the auth type was derived at load time (non-empty apiToken
  * means token auth). Runs on install/startup; idempotent — servers already
  * carrying a valid authType are left untouched.
  */
  const settings = await getSettings();
  if (!settings || !settings.servers) {
    return;
  }

  let needsSave = false;
  for (const server of settings.servers) {
    if (AUTH_TYPES.includes(server.authType)) {
      continue;
    }
    // An "empty" apiToken is still a non-empty encrypted blob, so decrypt
    // to test it. Save without re-encrypting to avoid double-wrapping fields.
    let apiToken = "";
    try {
      apiToken = await decryptSettings(server.apiToken);
    } catch (_) { // eslint-disable-line no-unused-vars
      apiToken = "";
    }
    server.authType = apiToken ? "token" : "password";
    needsSave = true;
  }

  if (needsSave) {
    log("Migrating servers to explicit authType");
    await browser.storage.local.set({[ZABBIX_SERVERS_KEY]: JSON.stringify(settings)});
    log("authType migration complete");
  }
}

async function migrateNotifySoundToServer() {
  /*
  * Move the global notify/sound settings onto each server.
  * Previously these were global master switches layered on top of per-server
  * opt-outs; now they live entirely on the server. Copies the global values
  * into each server that lacks explicit per-server keys, then removes the
  * global keys. Runs on install/startup; idempotent — once migrated the
  * global keys are gone and servers already carrying the keys are untouched.
  */
  const settings = await getSettings();
  if (!settings || !settings.servers) {
    return;
  }

  const globalSettings = settings.global || {};
  let needsSave = false;
  for (const server of settings.servers) {
    if (server.notify === undefined) {
      server.notify = globalSettings.notify !== false;
      needsSave = true;
    }
    if (server.sound === undefined) {
      server.sound = globalSettings.sound === true;
      needsSave = true;
    }
  }

  if (globalSettings.notify !== undefined || globalSettings.sound !== undefined) {
    delete globalSettings.notify;
    delete globalSettings.sound;
    needsSave = true;
  }

  if (needsSave) {
    log("Migrating global notify/sound settings to per-server settings");
    // Only plaintext keys are touched, so save without re-encrypting.
    await browser.storage.local.set({[ZABBIX_SERVERS_KEY]: JSON.stringify(settings)});
    log("notify/sound migration complete");
  }
}

async function migrateMinSeverityToGlobal() {
  /*
  * Move the per-server minSeverity setting to a single global one.
  * Uses the lowest per-server value so no previously shown problem gets
  * hidden, then removes the per-server keys. Runs on install/startup;
  * idempotent — once migrated no server carries the key anymore.
  */
  const settings = await getSettings();
  if (!settings || !settings.servers) {
    return;
  }

  settings.global = settings.global || {};
  const serverValues = settings.servers
    .map((server) => server.minSeverity)
    .filter((value) => value !== undefined && value !== null)
    .map(Number);

  if (serverValues.length === 0) {
    return;
  }

  if (settings.global.minSeverity === undefined) {
    settings.global.minSeverity = Math.min(...serverValues);
  }
  for (const server of settings.servers) {
    delete server.minSeverity;
  }

  log("Migrating per-server minSeverity to global setting");
  // Only plaintext keys are touched, so save without re-encrypting.
  await browser.storage.local.set({[ZABBIX_SERVERS_KEY]: JSON.stringify(settings)});
  log("minSeverity migration complete");
}

async function migrateHideFiltersToGlobal() {
  /*
  * Move the per-server hide (acknowledged) and maintenance settings to the
  * global hideAcknowledged / hideMaintenance toggles shown in the popup.
  * A filter is only enabled globally when every server had it on, so no
  * previously shown problem gets hidden. Runs on install/startup;
  * idempotent — once migrated no server carries the keys anymore.
  */
  const settings = await getSettings();
  if (!settings || !settings.servers) {
    return;
  }

  const legacy = { hide: "hideAcknowledged", maintenance: "hideMaintenance" };
  settings.global = settings.global || {};
  let needsSave = false;
  for (const [serverKey, globalKey] of Object.entries(legacy)) {
    const serverValues = settings.servers
      .map((server) => server[serverKey])
      .filter((value) => value !== undefined);
    if (serverValues.length === 0) {
      continue;
    }
    if (settings.global[globalKey] === undefined) {
      settings.global[globalKey] = settings.servers.every((server) => server[serverKey] === true);
    }
    for (const server of settings.servers) {
      delete server[serverKey];
    }
    needsSave = true;
  }

  if (needsSave) {
    log("Migrating per-server hide/maintenance settings to global toggles");
    // Only plaintext keys are touched, so save without re-encrypting.
    await browser.storage.local.set({[ZABBIX_SERVERS_KEY]: JSON.stringify(settings)});
    log("hide/maintenance migration complete");
  }
}


async function setAlarmState(interval) {
  const alarm = await browser.alarms.get(ALARM_NAME);

  if (!alarm) {
    await browser.alarms.create(ALARM_NAME, {
      delayInMinutes: interval / 60,
      periodInMinutes: interval / 60,
    });
  }
}


async function initialize() {
  /*
   * Set Zabbix poll alarm, listeners, and activate polling
   */
  // Prevent concurrent runs if alarm fires while previous poll is still active
  if (self.__zabbixPolling) return;
  self.__zabbixPolling = true;
  try {
  const settings = await getSettings();
  if (settings) {
    // settings have been configured
    try {
      const interval = settings["global"]["interval"];
      if (interval) {
        log("Updating alarm to " + interval + " seconds");
        await setAlarmState(interval);
      }
    } catch (_) { // eslint-disable-line no-unused-vars
      await setAlarmState(60);
      log("No previous polling interval set. Using default.");
    }
    await getAllTriggers();
  }
  } finally {
    self.__zabbixPolling = false;
  }
}

async function clearPopupTableError() {
  /*
   * Clear any stale error state from the popup table in session storage
   */
  let popupTable = await browser.storage.session.get("popupTable");
  popupTable = popupTable["popupTable"]
  if (popupTable && "error" in popupTable) {
    log("Error found in popupTable. Clearing and refreshing triggers");
    delete popupTable["error"];
    delete popupTable["errorMessage"];
    delete popupTable["errorDetails"];
    await browser.storage.session.set({"popupTable": popupTable});
  }
}

function buildTriggerRequest(serverConfig) {
  /*
   * Build the trigger.get request object from server configuration
   */
  const { hostGroups } = serverConfig;

  const request = {
    expandDescription: 1,
    skipDependent: 1,
    selectHosts: ["host", "name", "hostid", "maintenance_status"],
    selectLastEvent: ["eventid", "acknowledged", "severity"],
    monitored: 1,
    active: 1,
    filter: {
      // Value: 0 = OK | 1 = PROBLEM | 2 = UNKNOWN
      value: 1,
      status: 0,
    },
    output: ["triggerid", "description", "priority", "lastchange"],
    sortfield: "priority",
    sortorder: "DESC",
  };

  // Severity, acknowledged and in-maintenance problems are always fetched and
  // filtered locally (isTriggerHidden) so the popup filters apply without a
  // re-poll.
  if (hostGroups.length > 0) {
    request.groupids = hostGroups;
  }

  return request;
}

function isTriggerHidden(trigger, globalSettings) {
  /*
   * Whether the popup filters (global minSeverity, hideAcknowledged and
   * hideMaintenance) hide this trigger. Hidden triggers don't count towards
   * the badge/icon and don't notify.
   */
  const filters = globalSettings || {};
  if (Number(getEffectiveSeverity(trigger)) < Number(filters.minSeverity || 0)) {
    return true;
  }
  if (filters.hideAcknowledged && Number(trigger.lastEvent?.acknowledged)) {
    return true;
  }
  if (
    filters.hideMaintenance &&
    (trigger.hosts || []).some((host) => Number(host.maintenance_status))
  ) {
    return true;
  }
  return false;
}

function getEffectiveSeverity(trigger) {
  /*
   * Return the trigger's current severity, preferring the last event's
   * severity (reflects manual changes in Zabbix) over the trigger's
   * configured priority. Falls back to trigger priority when event
   * severity is unavailable (older Zabbix versions).
   */
  const eventSeverity = trigger["lastEvent"] && trigger["lastEvent"]["severity"];
  return eventSeverity !== undefined && eventSeverity !== null
    ? Number(eventSeverity)
    : trigger["priority"];
}

function makeVersionPersister(serverURL) {
  /*
   * Return a callback that persists an auto-detected Zabbix version
   */
  return async function(newVersion) {
    try {
      const settings = await getSettings();
      if (settings && settings.servers) {
        for (const srv of settings.servers) {
          if (srv.url === serverURL) {
            console.log("Updating stored version for " + serverURL + " to " + newVersion);
            srv.version = newVersion;
          }
        }
        await browser.storage.local.set({[ZABBIX_SERVERS_KEY]: JSON.stringify(settings)});
      }
    } catch (e) {
      console.log("Failed to persist auto-detected version: " + e.message);
    }
  };
}

async function getSuppressedTriggerIds(zabbix, triggers) {
  /*
   * Return a Set of trigger IDs whose current problem is manually suppressed.
   * trigger.get doesn't support suppressed filtering, so we use event.get
   * (which does) to check the suppression status of each trigger's current
   * event. We query by event ID (not trigger ID) because a trigger can have
   * multiple problem events — only the current one matters.
   */
  const eventToTrigger = new Map();
  for (const t of triggers) {
    const eventid = t.lastEvent && t.lastEvent.eventid;
    if (eventid) {
      eventToTrigger.set(eventid, t.triggerid);
    }
  }

  if (eventToTrigger.size === 0) {
    return new Set();
  }

  const result = await zabbix.call("event.get", {
    output: ["eventid"],
    eventids: [...eventToTrigger.keys()],
    suppressed: false,
  });

  if (!("result" in result)) {
    // If event.get fails, assume nothing is suppressed rather than hiding everything
    console.error("Failed to get suppressed triggers:", result.error);
    return new Set();
  }

  const visibleEventIds = new Set(result["result"].map(e => e.eventid));
  const suppressedTriggerIds = new Set();
  for (const [eventid, triggerid] of eventToTrigger) {
    if (!visibleEventIds.has(eventid)) {
      suppressedTriggerIds.add(triggerid);
    }
  }
  return suppressedTriggerIds;
}

async function filterSuppressedTriggers(zabbix, triggers) {
  /*
   * Filter out triggers whose problems are manually suppressed.
   */
  const suppressedIds = await getSuppressedTriggerIds(zabbix, triggers);
  return triggers.filter(t => !suppressedIds.has(t.triggerid));
}

async function getServerTriggers(serverConfig) {
  /*
   * Return data from zabbix trigger.get call to a specific server
   *
   * serverConfig: { url, user, pass, apiToken, authType, version, hostGroups,
   *                 showSuppressed }
   */
  await clearPopupTableError();

  const { url, user, pass, apiToken, authType, version, showSuppressed } = serverConfig;
  const requestObject = buildTriggerRequest(serverConfig);

  // Guest auth logs in as the "guest" user with an empty password —
  // the same user.login call the Zabbix frontend's "Sign in as guest" makes.
  const isGuest = authType === "guest";
  const zabbix = new Zabbix(
    url + "/api_jsonrpc.php",
    isGuest ? "guest" : user,
    isGuest ? "" : pass,
    isGuest || authType === "password" ? "" : apiToken,
    version,
    makeVersionPersister(url)
  );

  let triggerResults = {};
  try {
    await zabbix.login();
    let result = await zabbix.call("trigger.get", requestObject);

    if ("result" in result) {
      triggerResults = result["result"];
      // trigger.get doesn't support suppressed filtering, so identify
      // suppressed problems via event.get
      if (triggerResults.length > 0) {
        const suppressedIds = await getSuppressedTriggerIds(zabbix, triggerResults);
        if (showSuppressed) {
          // Mark suppressed triggers so the popup can show an indicator
          for (const trigger of triggerResults) {
            trigger["suppressed"] = suppressedIds.has(trigger["triggerid"]);
          }
        } else {
          triggerResults = triggerResults.filter(t => !suppressedIds.has(t["triggerid"]));
        }
      }
    } else {
      let errorMessage = "Error communicating with: " + url.toString();
      log(errorMessage);
      let details = result.error.message + " " + result.error.data;
      log(details);
      triggerResults = {
        "error": true,
        "errorMessage": errorMessage,
        "errorDetails": details,
      };
    }
  } catch (err) {
    let errorMessage = "Error communicating with: " + url.toString();
    console.error(errorMessage, err);
    log(err.message);

    triggerResults = {
      "error": true,
      "errorMessage": errorMessage,
      "errorDetails": err.message,
    };
  } finally {
    try {
      await zabbix.logout();
    } catch (logoutErr) {
      log("Logout failed:", logoutErr.message);
    }
  }

  return triggerResults;
}

async function getAllTriggers() {
  /*
   * Loop over each server found in settings
   *   Get trigger results
   * 	Get diff of new results from previous and send browser notifications
   * Call setActiveTriggersTable function to update popup dataset, badge and icon
   */
  let settings = await getSettings();
  if (
    !settings ||
    settings.length === 0 ||
    !settings["servers"] ||
    settings["servers"].length == 0
  ) {
    log("No servers defined for trigger processing");
    return null;
  }

  let triggerResults = await browser.storage.local.get("triggerResults");
  triggerResults = triggerResults["triggerResults"]
  if (!triggerResults) {
    triggerResults = {}
  }
  
  let serversChecked = [];
  for (const serverSettings of settings["servers"]) {
    const server = serverSettings.alias;
    serversChecked.push(server);

    // Decrypt credentials and build config object for getServerTriggers.
    // A stored credential in an unrecognized format must surface as a
    // per-server error, not abort the whole poll.
    let newTriggerData;
    try {
      const apiToken = await decryptSettings(serverSettings.apiToken);
      const serverConfig = {
        url: serverSettings.url,
        user: serverSettings.user,
        pass: await decryptSettings(serverSettings.pass),
        apiToken: apiToken,
        authType: AUTH_TYPES.includes(serverSettings.authType)
          ? serverSettings.authType
          : (apiToken ? "token" : "password"),
        version: serverSettings.version,
        hostGroups: serverSettings.hostGroups,
        showSuppressed: serverSettings.showSuppressed,
      };

      newTriggerData = await getServerTriggers(serverConfig);

      // Zero out credentials from config immediately after use
      serverConfig.pass = null;
      serverConfig.apiToken = null;
      serverConfig.user = null;
    } catch (err) {
      const errorMessage = "Error decrypting stored credentials for: " + server;
      log(errorMessage + " — " + err.message);
      newTriggerData = {
        "error": true,
        "errorMessage": errorMessage,
        "errorDetails": err.message,
      };
    }

    if (!("error" in newTriggerData)) {
      // Find visible triggers that are new since last poll. Comparing visible
      // sets means a problem that gets un-acknowledged notifies again.
      const visible = (t) => !isTriggerHidden(t, settings.global);
      const oldTriggers = (triggerResults[server] || []).filter(visible);
      const triggerDiff = newTriggerData.filter(visible).filter((trigger) =>
        !oldTriggers.some((old) => trigger.triggerid == old.triggerid)
      );

      if (serverSettings.notify !== false) {
        if (triggerDiff.length === 1) {
          await sendNotify(triggerDiff[0], serverSettings, settings.global.displayName);
        } else if (triggerDiff.length > 1) {
          await sendBatchNotify(triggerDiff, serverSettings, settings.global.displayName);
        }
      }
      if (triggerDiff.length) {
        playSounds(serverSettings);
      }
    }

    triggerResults[server] = newTriggerData;
  }

  // Remove trigger.get data for old servers
  for (let trigServer in triggerResults) {
    if (!serversChecked.includes(trigServer)) {
      log("Removing old results for: " + trigServer);
      delete triggerResults[trigServer];
    }
  }

  // Remove server errors from triggerResults and persist data
  const completeTriggerResults = structuredClone(triggerResults);
  for (let trigServer in triggerResults) {
    if (triggerResults[trigServer].error) {
      delete triggerResults[trigServer];
    }
  }
  await browser.storage.local.set({"triggerResults": triggerResults});

  await setActiveTriggersTable(completeTriggerResults);
}

async function sendBatchNotify(messages, server, displayName) {
  /*
   * Create a single batched notification for multiple triggers
   */
  const count = messages.length;
  const serverName = server.alias;
  const highestSeverity = Math.max(...messages.map(m => getEffectiveSeverity(m)));

  if (__BROWSER__ === "firefox") { // eslint-disable-line no-undef
    await browser.notifications.create(
      `zabbix-vue-batch-${serverName}`,
      {
        type: "basic",
        title: `${count} new problems on ${serverName}`,
        message: `${messages.slice(0, 3).map(m => m.hosts[0][displayName]).join(', ')}${count > 3 ? '...' : ''}`,
        iconUrl: icon("sev_" + highestSeverity),
      }
    );
  } else {
    // MV3 chrome notification
    registration.showNotification( // eslint-disable-line no-undef
      `${count} new problems on ${serverName}`,
      {
        body: `${messages.slice(0, 3).map(m => m.hosts[0][displayName]).join(', ')}${count > 3 ? '...' : ''}`,
        icon: icon("sev_" + highestSeverity),
        data: { url: problemsUrl(server.url) },
      }
    )
  }
}

async function sendNotify(message, server, displayName) {
  /*
   * Create a browser notification popup
   */
  if (__BROWSER__ === "firefox") { // eslint-disable-line no-undef
    await browser.notifications.create(
      `zabbix-vue-${server.alias}`,
      {
        type: "basic",
        title: message.hosts[0][displayName],
        message: message.description,
        iconUrl: icon("sev_" + getEffectiveSeverity(message)),

      }
    );
  } else {
    // MV3 chrome notification
    registration.showNotification( // eslint-disable-line no-undef
      message.hosts[0][displayName],
      {
        body: message.description,
        icon: icon("sev_" + getEffectiveSeverity(message)),
        data: { url: problemsUrl(server.url) },
      }
    )
  }
}

// Serializes offscreen document churn: Chrome allows only one offscreen
// document, so concurrent alerts must not interleave close/create calls.
let soundChain = Promise.resolve();

function playSounds(serverSettings) {
  soundChain = soundChain.then(() => playAlertSound(serverSettings)).catch(log);
  return soundChain;
}

async function playAlertSound(serverSettings) {
  if (!serverSettings || serverSettings.sound === false) {
    return;
  }
  if (__BROWSER__ === "firefox") { // eslint-disable-line no-undef
    // mv2 firefox & older chrome sound support
    const myAudio = new Audio(
      browser.runtime.getURL("sounds/drip.mp3")
    );
    myAudio.play();
    return;
  }
  // MV3 chrome sound support. The offscreen document autoplays drip.mp3 on
  // load and never closes itself, so a stale document must be closed first —
  // otherwise createDocument throws on every alert after the first.
  try {
    if (typeof browser.offscreen.hasDocument === "function") {
      if (await browser.offscreen.hasDocument()) {
        await browser.offscreen.closeDocument();
      }
    } else {
      // Chrome <116 has no hasDocument(); closeDocument throws when none open
      await browser.offscreen.closeDocument();
    }
  } catch (_) { // eslint-disable-line no-unused-vars
    // No document was open — nothing to close
  }
  await browser.offscreen.createDocument({
    url: browser.runtime.getURL("./sounds/audio.html"),
    reasons: ["AUDIO_PLAYBACK"],
    justification: "notification",
  });
}

async function setBrowserIcon(severity) {
  /*
   * unconfigured
   * -1 no problems
   * 0 not classified
   * 1 information
   * 2 warning
   * 3 average
   * 4 high
   * 5 disaster
   */
  //log('Setting icon for priority: ' + severity);
  await browser.action.setIcon({ path: icon(severity)});
}

async function setActiveTriggersTable(triggerResults) {
  /*
   * Generate object for display in popup window
   */

  //log('getActiveTriggersTable activated. Current triggerResults: ' + JSON.stringify(triggerResults))
  if (!triggerResults) {
    const stored = await browser.storage.local.get('triggerResults');
    triggerResults = stored.triggerResults || {};
  }
  const settings = await getSettings();
  let hasError = false;

  if (
    Object.keys(triggerResults).length === 0 &&
    triggerResults.constructor === Object
  ) {
    log("No current triggers or servers");
    return null;
  }

  let topSeverity = SEVERITY.NONE;
  const popupHeaders = [
    { title: browser.i18n.getMessage("headerSystem"),
      sortable: true,
      value: "system" },
    {
      title: browser.i18n.getMessage("headerDescription"),
      sortable: true,
      value: "description",
    },
    { title: browser.i18n.getMessage("headerPriority"),
      sortable: true,
      value: "priority" },
    { title: browser.i18n.getMessage("headerAge"),
      sortable: true,
      value: "age" },
  ];

  let popupTable = {
    "servers": [],
    "headers": popupHeaders,
    "loaded": false,
    // Show every server's triggers in a single table (with a server column)
    "combined": settings.global.combineServers === true,
    "combinedSortBy": settings.global.combinedSortBy || [{ key: "priority", order: "desc" }],
    // Popup toggles; rows are filtered in the popup so they apply instantly
    "hideAcknowledged": settings.global.hideAcknowledged === true,
    "hideMaintenance": settings.global.hideMaintenance === true,
    "minSeverity": Number(settings.global.minSeverity || 0),
  };
  let triggerCount = 0;
  let servers = Object.keys(triggerResults);
  for (var i = 0; i < servers.length; i++) {
    // Iterate over each configured server, generate trigger list
    let triggerTable = [];
    let server = servers[i];
    let serverObject = {
      "server": server,
      "search": "",
      "expanded": [],
    };

    if (
      Object.hasOwn(triggerResults[server], 'error')
    ) {
      log("Error found in triggerResults for server: " + server);
      hasError = true;
      serverObject["error"] = triggerResults[server]["error"];
      serverObject["errorMessage"] = triggerResults[server]["errorMessage"];
      serverObject["errorDetails"] = triggerResults[server]["errorDetails"];
    } else {
      // Iterate over found triggers and format for popup
      log(
        "Generating trigger table for server: " + server
      );
      for (var t = 0; t < triggerResults[server].length; t++) {
        const priority = getEffectiveSeverity(triggerResults[server][t]);
        if (!isTriggerHidden(triggerResults[server][t], settings.global)) {
          // Set priority number if higher than current
          // Used to set browser icon and badge count
          triggerCount++;
          if (priority > topSeverity) {
            topSeverity = priority;
          }
        }
        triggerTable.push({
          system: triggerResults[server][t]["hosts"][0][settings.global.displayName],
          description: triggerResults[server][t]["description"],
          priority: priority,
          age: triggerResults[server][t]["lastchange"],
          triggerid: triggerResults[server][t]["triggerid"],
          hostid: triggerResults[server][t]["hosts"][0]["hostid"],
          eventid: triggerResults[server][t]["lastEvent"]["eventid"],
          acknowledged: Number(triggerResults[server][t]["lastEvent"]["acknowledged"]),
          // Any of the trigger's hosts in maintenance (same rule as isTriggerHidden)
          maintenance_status: Number(
            triggerResults[server][t]["hosts"].some((host) => Number(host.maintenance_status))
          ),
          suppressed: Boolean(triggerResults[server][t]["suppressed"]),
        });
      }
      serverObject["triggers"] = triggerTable;
  
      // Lookup zabbix url from settings
      for (var x = 0; x < settings["servers"].length; x++) {
        if (settings["servers"][x]["alias"] === server) {
          serverObject["url"] = settings["servers"][x]["url"];
          serverObject["version"] = settings["servers"][x]["version"];
          serverObject["sortBy"] = settings["servers"][i]["sortBy"];
        }
      }
    }

    popupTable["servers"].push(serverObject);
  }

  await browser.storage.session.set({"popupTable": popupTable})

  if (triggerCount > 0) {
    browser.action.setBadgeBackgroundColor({ color: "#888888" });
    browser.action.setBadgeText({ text: triggerCount.toString() });
  } else {
    browser.action.setBadgeText({ text: "" });
  }

  if (hasError) {
    await setBrowserIcon("unconfigured");
  } else {
    await setBrowserIcon("sev_" + topSeverity);
  }
}

// Activate messaging to popup.js and options.js
// eslint-disable-next-line no-unused-vars
async function handleMessage(request, sender, sendResponse) {
  switch (request.method) {
    case "reinitialize": {
      log("Background triggered reinialize")
      // Sent by options to alert to config changes in order to refresh.
      // Clear the poll alarm so setAlarmState() recreates it below with the
      // (possibly changed) interval — alarms otherwise keep their old period.
      await browser.alarms.clear(ALARM_NAME);
      await initialize();
      break;
    }
    case "setFilters": {
      // Message sent by popup when a filter toggle changes
      const settings = await getSettings();
      settings.global = settings.global || {};
      settings.global.hideAcknowledged = request.hideAcknowledged === true;
      settings.global.hideMaintenance = request.hideMaintenance === true;
      settings.global.minSeverity = Number(request.minSeverity) || 0;

      await browser.storage.local.set({"ZabbixServers": JSON.stringify(settings)});
      await setActiveTriggersTable();
      break;
    }
    case "submitPagination": {
      // Message sent by popup to save header sorting
      const settings = await getSettings();
      const newSort = [{
        "key": request.sortBy,
        "order": request.descending
      }]
      if (request.index === -1) {
        // Combined (all servers) table keeps its own sort order
        settings.global["combinedSortBy"] = newSort;
      } else {
        settings.servers[request.index]["sortBy"] = newSort;
      }

      await browser.storage.local.set({"ZabbixServers": JSON.stringify(settings)});
      await setActiveTriggersTable();
      break;
    }
  }
  return true;
}

// Exports for testing — these don't affect extension runtime behavior
export {
  getSettings,
  migrateOldSettings,
  migrateAuthType,
  migrateNotifySoundToServer,
  migrateMinSeverityToGlobal,
  migrateHideFiltersToGlobal,
  setAlarmState,
  initialize,
  clearPopupTableError,
  buildTriggerRequest,
  makeVersionPersister,
  getEffectiveSeverity,
  isTriggerHidden,
  getSuppressedTriggerIds,
  filterSuppressedTriggers,
  getServerTriggers,
  getAllTriggers,
  sendNotify,
  playSounds,
  handleNotificationClick,
  handleFirefoxNotificationClick,
  problemsUrl,
  ALARM_NAME,
  setBrowserIcon,
  setActiveTriggersTable,
  handleMessage,
  ZABBIX_SERVERS_KEY,
};
