import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Mocks — vi.hoisted ensures these are available when vi.mock runs ────────

const { mockBrowser, mockZabbixInstance, MockZabbix } = vi.hoisted(() => {
  // Globals used by background.js top-level code — must exist before module loads
  globalThis.__BROWSER__ = 'chrome';
  globalThis.self = { addEventListener: vi.fn() };
  globalThis.registration = { showNotification: vi.fn() };
  globalThis.clients = { openWindow: vi.fn() };

  const _mockZabbixInstance = {
    login: vi.fn().mockResolvedValue(),
    call: vi.fn().mockResolvedValue({ result: [] }),
    logout: vi.fn().mockResolvedValue(),
  };

  // Constructor mock must use `function` (not arrow) so it's valid with `new`.
  // Vitest 4+ enforces this; arrow functions are not constructors in JS.
  const _MockZabbix = vi.fn(function () {
    return {
      login: _mockZabbixInstance.login,
      call: _mockZabbixInstance.call,
      logout: _mockZabbixInstance.logout,
    };
  });

  // Expose browser globally — background.js uses the native global, not an import
  const _mockBrowser = {
      storage: {
        local: { get: vi.fn(), set: vi.fn() },
        session: { get: vi.fn(), set: vi.fn() },
      },
      alarms: {
        get: vi.fn(),
        create: vi.fn(),
        clear: vi.fn(),
        onAlarm: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      runtime: {
        onMessage: { addListener: vi.fn() },
        onInstalled: { addListener: vi.fn() },
        onStartup: { addListener: vi.fn() },
        getURL: vi.fn((path) => `chrome-extension://ext-id/${path}`),
      },
      action: {
        setBadgeBackgroundColor: vi.fn(),
        setBadgeText: vi.fn(),
        setIcon: vi.fn(),
      },
      notifications: {
        create: vi.fn(),
        onClicked: { addListener: vi.fn() },
      },
      tabs: { create: vi.fn() },
      i18n: { getMessage: vi.fn((key) => key) },
      offscreen: {
        createDocument: vi.fn(),
        hasDocument: vi.fn(),
        closeDocument: vi.fn(),
      },
    };

  globalThis.browser = _mockBrowser;

  return {
    mockBrowser: _mockBrowser,
    mockZabbixInstance: _mockZabbixInstance,
    MockZabbix: _MockZabbix,
  };
});


// Mock crypto.js
vi.mock('../lib/crypto.js', () => ({
  encryptSettingKeys: vi.fn((s) => s),
  decryptSettings: vi.fn((s) => s),
}));

// Mock Zabbix class — reference hoisted MockZabbix constructor
vi.mock('../lib/zabbix-promise.js', () => ({
  Zabbix: MockZabbix,
}));

// ── Now import the module under test ────────────────────────────────────────

import {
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
} from '../background.js';

import { Zabbix } from '../lib/zabbix-promise.js';
import { encryptSettingKeys, decryptSettings } from '../lib/crypto.js';

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Build a typical settings object with one server */
function makeSettings(overrides = {}) {
  return {
    global: {
      interval: 120,
      displayName: 'name',
      minSeverity: 0,
      ...overrides.global,
    },
    servers: overrides.servers || [
      {
        alias: 'Zabbix Prod',
        url: 'https://zabbix.example.com',
        user: 'admin',
        pass: 'encrypted-pass',
        version: '7.0.0',
        apiToken: '',
        hostGroups: [],
        notify: true,
        sound: true,
        sortBy: [{ key: 'priority', order: 'DESC' }],
      },
    ],
  };
}

/** Configure mockBrowser.storage.local.get to return settings */
function stubSettings(settings) {
  mockBrowser.storage.local.get.mockResolvedValue({
    [ZABBIX_SERVERS_KEY]: settings ? JSON.stringify(settings) : undefined,
  });
}

/** Configure mockBrowser.storage.session.get for popupTable */
function stubPopupTable(popupTable) {
  mockBrowser.storage.session.get.mockResolvedValue({
    popupTable: popupTable || {},
  });
}

/**
 * Configure mockZabbixInstance.call to handle trigger.get and event.get.
 * triggers: array returned for trigger.get
 * suppressedTriggerIds: trigger IDs to exclude from event.get results (suppressed)
 */
function stubZabbixCalls(triggers, suppressedTriggerIds = []) {
  // event.get is queried by lastEvent.eventid; suppressed triggers' events are omitted
  const events = triggers
    .filter(t => !suppressedTriggerIds.includes(t.triggerid))
    .filter(t => t.lastEvent && t.lastEvent.eventid)
    .map(t => ({ eventid: t.lastEvent.eventid }));
  mockZabbixInstance.call.mockImplementation(async (method) => {
    if (method === 'trigger.get') {
      return { result: triggers };
    }
    if (method === 'event.get') {
      return { result: events };
    }
    return { result: [] };
  });
}

/** Configure mockBrowser.storage.local.get to return triggerResults */
function stubTriggerResults(triggerResults) {
  // local.get is also used for settings, so we need a smarter mock
  mockBrowser.storage.local.get.mockImplementation(async (key) => {
    if (key === ZABBIX_SERVERS_KEY) {
      return { [ZABBIX_SERVERS_KEY]: undefined };
    }
    if (key === 'triggerResults') {
      return { triggerResults: triggerResults || {} };
    }
    return {};
  });
}

// ── Setup / Teardown ────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  // Restore default mock implementations
  mockZabbixInstance.login.mockResolvedValue();
  // Default: trigger.get returns [], event.get returns events for requested objectids
  // (i.e. nothing suppressed). Tests can override with stubZabbixCalls().
  mockZabbixInstance.call.mockImplementation(async (method, params) => {
    if (method === 'event.get' && params && params.objectids) {
      return { result: params.eventids.map(id => ({ eventid: id })) };
    }
    return { result: [] };
  });
  mockZabbixInstance.logout.mockResolvedValue();
  // Default: empty popupTable in session storage
  stubPopupTable({});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Tests ───────────────────────────────────────────────────────────────────

// Capture the notificationclick listener registered when background.js loaded
// (beforeEach's clearAllMocks wipes the mock's call history, so grab it here)
const notificationClickListener = globalThis.self.addEventListener.mock.calls.find(
  ([event]) => event === 'notificationclick'
)?.[1];

describe('background.js', () => {

  // ── getSettings ─────────────────────────────────────────────────────────

  describe('getSettings()', () => {
    it('returns parsed settings when ZabbixServers key exists', async () => {
      const settings = makeSettings();
      stubSettings(settings);

      const result = await getSettings();
      expect(result).toEqual(settings);
    });

    it('returns null when ZabbixServers key is empty', async () => {
      stubSettings(null);

      const result = await getSettings();
      expect(result).toBeNull();
    });

    it('reads from browser.storage.local with correct key', async () => {
      stubSettings(null);
      await getSettings();

      expect(mockBrowser.storage.local.get).toHaveBeenCalledWith(ZABBIX_SERVERS_KEY);
    });
  });

  // ── setAlarmState ───────────────────────────────────────────────────────

  describe('setAlarmState()', () => {
    it('creates alarm when none exists', async () => {
      mockBrowser.alarms.get.mockResolvedValue(null);

      await setAlarmState(120);

      expect(mockBrowser.alarms.create).toHaveBeenCalledWith('default-alarm', {
        delayInMinutes: 2,
        periodInMinutes: 2,
      });
    });

    it('skips creation when alarm already exists', async () => {
      mockBrowser.alarms.get.mockResolvedValue({ name: 'default-alarm' });

      await setAlarmState(120);

      expect(mockBrowser.alarms.create).not.toHaveBeenCalled();
    });

    it('calculates correct period from seconds', async () => {
      mockBrowser.alarms.get.mockResolvedValue(null);

      await setAlarmState(300); // 5 minutes

      expect(mockBrowser.alarms.create).toHaveBeenCalledWith('default-alarm', {
        delayInMinutes: 5,
        periodInMinutes: 5,
      });
    });

    it('handles small intervals', async () => {
      mockBrowser.alarms.get.mockResolvedValue(null);

      await setAlarmState(30); // 30 seconds = 0.5 min

      expect(mockBrowser.alarms.create).toHaveBeenCalledWith('default-alarm', {
        delayInMinutes: 0.5,
        periodInMinutes: 0.5,
      });
    });
  });

  // ── migrateOldSettings ────────────────────────────────────────────────

  describe('migrateOldSettings()', () => {
    it('migrates settings with iv key (old encrypted format)', async () => {
      const oldSettings = { iv: 'some-iv-data', data: 'encrypted-blob' };
      stubSettings(oldSettings);

      // decryptSettings returns a JSON string (once: no leak into later tests)
      decryptSettings.mockReturnValueOnce(JSON.stringify({ servers: [] }));
      // encryptSettingKeys returns the settings object (once: no leak into later tests)
      encryptSettingKeys.mockReturnValueOnce({ servers: [] });

      await migrateOldSettings();

      expect(decryptSettings).toHaveBeenCalled();
      expect(encryptSettingKeys).toHaveBeenCalled();
      expect(mockBrowser.storage.local.set).toHaveBeenCalledWith({
        ZabbixServers: JSON.stringify({ servers: [] }),
      });
    });

    it('does nothing when settings have no iv key (already migrated)', async () => {
      stubSettings(makeSettings());

      await migrateOldSettings();

      expect(decryptSettings).not.toHaveBeenCalled();
      expect(encryptSettingKeys).not.toHaveBeenCalled();
      // set is not called because no migration needed
      expect(mockBrowser.storage.local.set).not.toHaveBeenCalled();
    });

    it('does nothing when no settings exist', async () => {
      stubSettings(null);

      await migrateOldSettings();

      expect(decryptSettings).not.toHaveBeenCalled();
    });
  });

  // ── migrateAuthType ─────────────────────────────────────────────────────

  describe('migrateAuthType()', () => {
    beforeEach(() => {
      // Identity decrypt: the migrateOldSettings tests leak a mockReturnValue
      // into decryptSettings (clearAllMocks/restoreAllMocks don't undo it)
      decryptSettings.mockImplementation((s) => s);
    });

    it("derives 'token' when the stored apiToken is non-empty", async () => {
      stubSettings(makeSettings({
        servers: [{ alias: 'T', url: 'https://z.example.com', apiToken: 'tok123', pass: '' }],
      }));

      await migrateAuthType();

      expect(decryptSettings).toHaveBeenCalledWith('tok123');
      const saved = JSON.parse(mockBrowser.storage.local.set.mock.calls[0][0][ZABBIX_SERVERS_KEY]);
      expect(saved.servers[0].authType).toBe('token');
    });

    it("derives 'password' when the stored apiToken is empty", async () => {
      stubSettings(makeSettings({
        servers: [{ alias: 'P', url: 'https://z.example.com', apiToken: '', pass: 'enc' }],
      }));

      await migrateAuthType();

      const saved = JSON.parse(mockBrowser.storage.local.set.mock.calls[0][0][ZABBIX_SERVERS_KEY]);
      expect(saved.servers[0].authType).toBe('password');
    });

    it('leaves servers with a valid authType untouched', async () => {
      stubSettings(makeSettings({
        servers: [{ alias: 'G', url: 'https://z.example.com', authType: 'guest', apiToken: '', pass: '' }],
      }));

      await migrateAuthType();

      expect(mockBrowser.storage.local.set).not.toHaveBeenCalled();
    });

    it('re-derives when authType is present but invalid', async () => {
      stubSettings(makeSettings({
        servers: [{ alias: 'X', url: 'https://z.example.com', authType: 'bogus', apiToken: '', pass: 'enc' }],
      }));

      await migrateAuthType();

      const saved = JSON.parse(mockBrowser.storage.local.set.mock.calls[0][0][ZABBIX_SERVERS_KEY]);
      expect(saved.servers[0].authType).toBe('password');
    });

    it('does nothing when no settings exist', async () => {
      stubSettings(null);

      await migrateAuthType();

      expect(decryptSettings).not.toHaveBeenCalled();
      expect(mockBrowser.storage.local.set).not.toHaveBeenCalled();
    });
  });

  // ── migrateNotifySoundToServer ──────────────────────────────────────────

  describe('migrateNotifySoundToServer()', () => {
    it('copies global values into servers lacking the keys and removes the global keys', async () => {
      const settings = makeSettings({
        global: { interval: 120, notify: false, sound: true, displayName: 'name' },
        servers: [{ alias: 'Legacy', url: 'https://z.example.com' }],
      });
      stubSettings(settings);

      await migrateNotifySoundToServer();

      const saved = JSON.parse(mockBrowser.storage.local.set.mock.calls[0][0][ZABBIX_SERVERS_KEY]);
      expect(saved.servers[0].notify).toBe(false);
      expect(saved.servers[0].sound).toBe(true);
      expect(saved.global.notify).toBeUndefined();
      expect(saved.global.sound).toBeUndefined();
      // unrelated global keys survive
      expect(saved.global.interval).toBe(120);
    });

    it('leaves servers with explicit per-server keys untouched', async () => {
      const settings = makeSettings({
        global: { interval: 120, notify: false, sound: true },
        servers: [{ alias: 'Explicit', url: 'https://z.example.com', notify: true, sound: false }],
      });
      stubSettings(settings);

      await migrateNotifySoundToServer();

      const saved = JSON.parse(mockBrowser.storage.local.set.mock.calls[0][0][ZABBIX_SERVERS_KEY]);
      expect(saved.servers[0].notify).toBe(true);
      expect(saved.servers[0].sound).toBe(false);
      expect(saved.global.notify).toBeUndefined();
      expect(saved.global.sound).toBeUndefined();
    });

    it('defaults sensibly when the global keys are absent', async () => {
      const settings = makeSettings({
        global: { interval: 120 },
        servers: [{ alias: 'NoGlobal', url: 'https://z.example.com' }],
      });
      stubSettings(settings);

      await migrateNotifySoundToServer();

      const saved = JSON.parse(mockBrowser.storage.local.set.mock.calls[0][0][ZABBIX_SERVERS_KEY]);
      expect(saved.servers[0].notify).toBe(true);
      expect(saved.servers[0].sound).toBe(false);
    });

    it('is a no-op once migrated (idempotent)', async () => {
      stubSettings(makeSettings());

      await migrateNotifySoundToServer();

      expect(mockBrowser.storage.local.set).not.toHaveBeenCalled();
    });

    it('does nothing when no settings exist', async () => {
      stubSettings(null);

      await migrateNotifySoundToServer();

      expect(mockBrowser.storage.local.set).not.toHaveBeenCalled();
    });
  });

  // ── migrateMinSeverityToGlobal ──────────────────────────────────────

  describe('migrateMinSeverityToGlobal()', () => {
    it('moves the lowest per-server value to global and removes the server keys', async () => {
      const settings = makeSettings({
        global: { interval: 120 },
        servers: [
          { alias: 'A', url: 'https://a.example.com', minSeverity: 3 },
          { alias: 'B', url: 'https://b.example.com', minSeverity: '1' },
        ],
      });
      delete settings.global.minSeverity;
      stubSettings(settings);

      await migrateMinSeverityToGlobal();

      const saved = JSON.parse(mockBrowser.storage.local.set.mock.calls[0][0][ZABBIX_SERVERS_KEY]);
      expect(saved.global.minSeverity).toBe(1);
      expect(saved.global.interval).toBe(120);
      expect(saved.servers[0].minSeverity).toBeUndefined();
      expect(saved.servers[1].minSeverity).toBeUndefined();
    });

    it('keeps an existing global value and still strips the server keys', async () => {
      const settings = makeSettings({
        global: { minSeverity: 4 },
        servers: [{ alias: 'A', url: 'https://a.example.com', minSeverity: 2 }],
      });
      stubSettings(settings);

      await migrateMinSeverityToGlobal();

      const saved = JSON.parse(mockBrowser.storage.local.set.mock.calls[0][0][ZABBIX_SERVERS_KEY]);
      expect(saved.global.minSeverity).toBe(4);
      expect(saved.servers[0].minSeverity).toBeUndefined();
    });

    it('is a no-op once migrated (idempotent)', async () => {
      stubSettings(makeSettings());

      await migrateMinSeverityToGlobal();

      expect(mockBrowser.storage.local.set).not.toHaveBeenCalled();
    });

    it('does nothing when no settings exist', async () => {
      stubSettings(null);

      await migrateMinSeverityToGlobal();

      expect(mockBrowser.storage.local.set).not.toHaveBeenCalled();
    });
  });

  // ── migrateHideFiltersToGlobal ──────────────────────────────────────

  describe('migrateHideFiltersToGlobal()', () => {
    it('enables a global toggle only when every server had it on', async () => {
      const settings = makeSettings({
        servers: [
          { alias: 'A', url: 'https://a.example.com', hide: true, maintenance: true },
          { alias: 'B', url: 'https://b.example.com', hide: true, maintenance: false },
        ],
      });
      stubSettings(settings);

      await migrateHideFiltersToGlobal();

      const saved = JSON.parse(mockBrowser.storage.local.set.mock.calls[0][0][ZABBIX_SERVERS_KEY]);
      expect(saved.global.hideAcknowledged).toBe(true);
      expect(saved.global.hideMaintenance).toBe(false);
      for (const server of saved.servers) {
        expect(server.hide).toBeUndefined();
        expect(server.maintenance).toBeUndefined();
      }
    });

    it('keeps existing global toggles and still strips the server keys', async () => {
      const settings = makeSettings({
        global: { hideAcknowledged: false, hideMaintenance: true },
        servers: [{ alias: 'A', url: 'https://a.example.com', hide: true, maintenance: false }],
      });
      stubSettings(settings);

      await migrateHideFiltersToGlobal();

      const saved = JSON.parse(mockBrowser.storage.local.set.mock.calls[0][0][ZABBIX_SERVERS_KEY]);
      expect(saved.global.hideAcknowledged).toBe(false);
      expect(saved.global.hideMaintenance).toBe(true);
      expect(saved.servers[0].hide).toBeUndefined();
    });

    it('is a no-op once migrated (idempotent)', async () => {
      stubSettings(makeSettings());

      await migrateHideFiltersToGlobal();

      expect(mockBrowser.storage.local.set).not.toHaveBeenCalled();
    });

    it('does nothing when no settings exist', async () => {
      stubSettings(null);

      await migrateHideFiltersToGlobal();

      expect(mockBrowser.storage.local.set).not.toHaveBeenCalled();
    });
  });

  // ── isTriggerHidden ──────────────────────────────────────────────────

  describe('isTriggerHidden()', () => {
    const trigger = (acknowledged, ...maintenance) => ({
      lastEvent: { acknowledged },
      hosts: maintenance.map((m) => ({ maintenance_status: m })),
    });

    it('shows everything when no filter is on', () => {
      expect(isTriggerHidden(trigger('1', '1'), {})).toBe(false);
      expect(isTriggerHidden(trigger('1', '1'), undefined)).toBe(false);
    });

    it('hides acknowledged triggers with hideAcknowledged', () => {
      expect(isTriggerHidden(trigger('1', '0'), { hideAcknowledged: true })).toBe(true);
      expect(isTriggerHidden(trigger('0', '0'), { hideAcknowledged: true })).toBe(false);
    });

    it('hides triggers below minSeverity, using the last event severity', () => {
      const t = { priority: '4', lastEvent: { acknowledged: '0', severity: '2' }, hosts: [] };
      expect(isTriggerHidden(t, { minSeverity: 3 })).toBe(true);
      expect(isTriggerHidden(t, { minSeverity: 2 })).toBe(false);
      expect(isTriggerHidden({ priority: '4', hosts: [] }, { minSeverity: 4 })).toBe(false);
    });

    it('hides triggers with any host in maintenance with hideMaintenance', () => {
      expect(isTriggerHidden(trigger('0', '0', '1'), { hideMaintenance: true })).toBe(true);
      expect(isTriggerHidden(trigger('0', '0', '0'), { hideMaintenance: true })).toBe(false);
    });
  });

  // ── clearPopupTableError ─────────────────────────────────────────────

  describe('clearPopupTableError()', () => {
    it('clears error fields from popupTable', async () => {
      stubPopupTable({ error: true, errorMessage: 'old error', errorDetails: 'details', servers: [] });

      await clearPopupTableError();

      expect(mockBrowser.storage.session.set).toHaveBeenCalledWith({
        popupTable: expect.not.objectContaining({ error: true }),
      });
    });

    it('does nothing when popupTable has no error', async () => {
      stubPopupTable({ servers: [] });

      await clearPopupTableError();

      expect(mockBrowser.storage.session.set).not.toHaveBeenCalled();
    });
  });

  // ── buildTriggerRequest ─────────────────────────────────────────────

  describe('buildTriggerRequest()', () => {
    it('builds base request without server-side severity filtering', () => {
      const req = buildTriggerRequest({
        hostGroups: [], minSeverity: 3,
      });

      expect(req).not.toHaveProperty('min_severity');
      expect(req.expandDescription).toBe(1);
      expect(req).not.toHaveProperty('withLastEventUnacknowledged');
      expect(req).not.toHaveProperty('groupids');
    });

    it('requests severity in selectLastEvent', () => {
      const req = buildTriggerRequest({
        hostGroups: [], minSeverity: 0,
      });

      expect(req.selectLastEvent).toContain('severity');
    });

    it('never filters acknowledged or maintenance server-side', () => {
      const req = buildTriggerRequest({ hostGroups: [], minSeverity: 0 });

      expect(req).not.toHaveProperty('withLastEventUnacknowledged');
      expect(req).not.toHaveProperty('maintenance');
    });

    it('sets groupids when hostGroups are provided', () => {
      const req = buildTriggerRequest({
        hostGroups: ['1', '5', '10'], minSeverity: 0,
      });

      expect(req.groupids).toEqual(['1', '5', '10']);
    });
  });

  // ── getSuppressedTriggerIds ─────────────────────────────────────────

  describe('getSuppressedTriggerIds()', () => {
    it('returns IDs of suppressed triggers', async () => {
      const triggers = [
        { triggerid: '1', description: 'T1', lastEvent: { eventid: '101' } },
        { triggerid: '2', description: 'T2', lastEvent: { eventid: '102' } },
      ];
      mockZabbixInstance.call.mockResolvedValue({
        result: [{ eventid: '101' }],  // trigger 2's event suppressed
      });

      const result = await getSuppressedTriggerIds(mockZabbixInstance, triggers);

      expect(result).toEqual(new Set(['2']));
      expect(mockZabbixInstance.call).toHaveBeenCalledWith(
        'event.get',
        expect.objectContaining({
          suppressed: false,
          eventids: ['101', '102'],
        })
      );
    });

    it('returns empty set when nothing is suppressed', async () => {
      const triggers = [
        { triggerid: '1', description: 'T1', lastEvent: { eventid: '101' } },
        { triggerid: '2', description: 'T2', lastEvent: { eventid: '102' } },
      ];
      mockZabbixInstance.call.mockResolvedValue({
        result: [
          { eventid: '101' },
          { eventid: '102' },
        ],
      });

      const result = await getSuppressedTriggerIds(mockZabbixInstance, triggers);

      expect(result).toEqual(new Set());
    });

    it('returns empty set when event.get fails', async () => {
      const triggers = [
        { triggerid: '1', description: 'T1', lastEvent: { eventid: '101' } },
      ];
      mockZabbixInstance.call.mockResolvedValue({
        error: { message: 'API error', data: '' },
      });

      const result = await getSuppressedTriggerIds(mockZabbixInstance, triggers);

      expect(result).toEqual(new Set());
    });

    it('ignores triggers without a lastEvent', async () => {
      const triggers = [
        { triggerid: '1', description: 'T1' },  // no lastEvent
        { triggerid: '2', description: 'T2', lastEvent: { eventid: '102' } },
      ];
      mockZabbixInstance.call.mockResolvedValue({
        result: [{ eventid: '102' }],
      });

      const result = await getSuppressedTriggerIds(mockZabbixInstance, triggers);

      expect(result).toEqual(new Set());
      expect(mockZabbixInstance.call).toHaveBeenCalledWith(
        'event.get',
        expect.objectContaining({ eventids: ['102'] })
      );
    });

    it('checks the current event, not older problem events for the same trigger', async () => {
      // Regression test: querying by trigger ID would see the older
      // non-suppressed event and keep the trigger visible, even though
      // its current event is suppressed.
      const triggers = [
        { triggerid: '1', description: 'T1', lastEvent: { eventid: '102' } },
      ];
      mockZabbixInstance.call.mockResolvedValue({
        result: [],  // current event 102 is suppressed; older event 101 not queried
      });

      const result = await getSuppressedTriggerIds(mockZabbixInstance, triggers);

      expect(result).toEqual(new Set(['1']));
      expect(mockZabbixInstance.call).toHaveBeenCalledWith(
        'event.get',
        expect.objectContaining({ eventids: ['102'] })
      );
    });
  });

  // ── filterSuppressedTriggers ──────────────────────────────────────────

  describe('filterSuppressedTriggers()', () => {
    it('removes triggers with suppressed events', async () => {
      const triggers = [
        { triggerid: '1', description: 'T1', lastEvent: { eventid: '101' } },
        { triggerid: '2', description: 'T2', lastEvent: { eventid: '102' } },
      ];
      mockZabbixInstance.call.mockResolvedValue({
        result: [{ eventid: '101' }],  // trigger 2's event suppressed
      });

      const result = await filterSuppressedTriggers(mockZabbixInstance, triggers);

      expect(result).toEqual([triggers[0]]);
    });

    it('keeps all triggers when none are suppressed', async () => {
      const triggers = [
        { triggerid: '1', description: 'T1', lastEvent: { eventid: '101' } },
        { triggerid: '2', description: 'T2', lastEvent: { eventid: '102' } },
      ];
      mockZabbixInstance.call.mockResolvedValue({
        result: [
          { eventid: '101' },
          { eventid: '102' },
        ],
      });

      const result = await filterSuppressedTriggers(mockZabbixInstance, triggers);

      expect(result).toEqual(triggers);
    });
  });

  // ── getEffectiveSeverity ──────────────────────────────────────────────

  describe('getEffectiveSeverity()', () => {
    it('prefers event severity over trigger priority', () => {
      const trigger = {
        priority: '2',
        lastEvent: { eventid: '100', acknowledged: '0', severity: '4' },
      };

      expect(getEffectiveSeverity(trigger)).toBe(4);
    });

    it('falls back to trigger priority when event severity is missing', () => {
      const trigger = {
        priority: '3',
        lastEvent: { eventid: '100', acknowledged: '0' },
      };

      expect(getEffectiveSeverity(trigger)).toBe('3');
    });

    it('falls back to trigger priority when lastEvent is missing', () => {
      const trigger = { priority: '5' };

      expect(getEffectiveSeverity(trigger)).toBe('5');
    });

    it('handles null event severity', () => {
      const trigger = {
        priority: '2',
        lastEvent: { eventid: '100', acknowledged: '0', severity: null },
      };

      expect(getEffectiveSeverity(trigger)).toBe('2');
    });
  });

  // ── getServerTriggers ─────────────────────────────────────────────────

  describe('getServerTriggers()', () => {
    const defaultConfig = {
      url: 'https://zabbix.example.com',
      user: 'admin',
      pass: 'pass',
      apiToken: '',
      version: '7.0.0',
      hostGroups: [],
      minSeverity: 0,
    };

    beforeEach(() => {
      stubPopupTable({});
    });

    it('returns triggers on successful API call', async () => {
      const triggers = [
        { triggerid: '1', description: 'CPU high', priority: '3', lastEvent: { eventid: '101' } },
        { triggerid: '2', description: 'Disk full', priority: '4', lastEvent: { eventid: '102' } },
      ];
      stubZabbixCalls(triggers);

      const result = await getServerTriggers(defaultConfig);

      expect(result).toEqual(triggers);
      expect(mockZabbixInstance.login).toHaveBeenCalled();
      expect(mockZabbixInstance.call).toHaveBeenCalledWith(
        'trigger.get',
        expect.objectContaining({
          expandDescription: 1,
          skipDependent: 1,
          active: 1,
        })
      );
      expect(mockZabbixInstance.logout).toHaveBeenCalled();
    });

    it('builds the API client with guest credentials when authType is guest', async () => {
      stubZabbixCalls([]);

      await getServerTriggers({ ...defaultConfig, authType: 'guest', user: '', pass: '', apiToken: '' });

      expect(Zabbix).toHaveBeenCalledWith(
        'https://zabbix.example.com/api_jsonrpc.php',
        'guest',
        '',
        '',
        '7.0.0',
        expect.any(Function)
      );
    });

    it('ignores a stored API token when authType is password', async () => {
      stubZabbixCalls([]);

      await getServerTriggers({ ...defaultConfig, authType: 'password', apiToken: 'old-token' });

      expect(Zabbix).toHaveBeenCalledWith(
        'https://zabbix.example.com/api_jsonrpc.php',
        'admin',
        'pass',
        '',
        '7.0.0',
        expect.any(Function)
      );
    });

    it('filters out suppressed triggers by default', async () => {
      const triggers = [
        { triggerid: '1', description: 'CPU high', priority: '3', lastEvent: { eventid: '101' } },
        { triggerid: '2', description: 'Disk full', priority: '4', lastEvent: { eventid: '102' } },
      ];
      stubZabbixCalls(triggers, ['2']);  // trigger 2 is suppressed

      const result = await getServerTriggers(defaultConfig);

      expect(result).toEqual([triggers[0]]);
      expect(mockZabbixInstance.call).toHaveBeenCalledWith(
        'event.get',
        expect.objectContaining({
          suppressed: false,
          eventids: ['101', '102'],
        })
      );
    });

    it('marks suppressed triggers when showSuppressed is true', async () => {
      const triggers = [
        { triggerid: '1', description: 'CPU high', priority: '3', lastEvent: { eventid: '101' } },
        { triggerid: '2', description: 'Disk full', priority: '4', lastEvent: { eventid: '102' } },
      ];
      stubZabbixCalls(triggers, ['2']);  // trigger 2 is suppressed

      const result = await getServerTriggers({ ...defaultConfig, showSuppressed: true });

      expect(result).toHaveLength(2);
      expect(result[0].suppressed).toBe(false);
      expect(result[1].suppressed).toBe(true);
      expect(mockZabbixInstance.call).toHaveBeenCalledWith(
        'event.get',
        expect.objectContaining({ suppressed: false })
      );
    });

    it('returns unfiltered triggers when event.get fails', async () => {
      const triggers = [
        { triggerid: '1', description: 'CPU high', priority: '3' },
      ];
      mockZabbixInstance.call.mockImplementation(async (method) => {
        if (method === 'trigger.get') {
          return { result: triggers };
        }
        return { error: { message: 'API error', data: '' } };
      });

      const result = await getServerTriggers(defaultConfig);

      expect(result).toEqual(triggers);
    });

    it('constructs Zabbix client with correct parameters', async () => {
      mockZabbixInstance.call.mockResolvedValue({ result: [] });

      await getServerTriggers({
        ...defaultConfig,
        url: 'https://zbx.local',
        user: 'user1',
        pass: 'pass1',
        apiToken: 'api-token-1',
        version: '6.4.0',
        minSeverity: 2,
      });

      expect(Zabbix).toHaveBeenCalledWith(
        'https://zbx.local/api_jsonrpc.php',
        'user1',
        'pass1',
        'api-token-1',
        '6.4.0',
        expect.any(Function)
      );
    });

    it('returns error object when API returns error', async () => {
      mockZabbixInstance.call.mockResolvedValue({
        error: { message: 'Invalid params', data: 'No permissions' },
      });

      const result = await getServerTriggers(defaultConfig);

      expect(result).toHaveProperty('error', true);
      expect(result).toHaveProperty('errorMessage');
      expect(result).toHaveProperty('errorDetails', 'Invalid params No permissions');
    });

    it('returns error object on network failure', async () => {
      mockZabbixInstance.login.mockRejectedValue(new Error('Network timeout'));

      const result = await getServerTriggers(defaultConfig);

      expect(result).toHaveProperty('error', true);
      expect(result.errorDetails).toBe('Network timeout');
    });

    it('sets groupids when hostGroups are provided', async () => {
      mockZabbixInstance.call.mockResolvedValue({ result: [] });

      await getServerTriggers({ ...defaultConfig, hostGroups: ['1', '5', '10'] });

      expect(mockZabbixInstance.call).toHaveBeenCalledWith(
        'trigger.get',
        expect.objectContaining({ groupids: ['1', '5', '10'] })
      );
    });

    it('does not set groupids when hostGroups is empty', async () => {
      mockZabbixInstance.call.mockResolvedValue({ result: [] });

      await getServerTriggers(defaultConfig);

      const callArgs = mockZabbixInstance.call.mock.calls[0][1];
      expect(callArgs).not.toHaveProperty('groupids');
    });

    it('clears existing error in popupTable', async () => {
      stubPopupTable({ error: true, errorMessage: 'old error', servers: [] });
      mockZabbixInstance.call.mockResolvedValue({ result: [] });

      await getServerTriggers(defaultConfig);

      // Should have called session.set to clear the error
      expect(mockBrowser.storage.session.set).toHaveBeenCalledWith({
        popupTable: expect.not.objectContaining({ error: true }),
      });
    });
  });

  // ── getAllTriggers ─────────────────────────────────────────────────────

  describe('getAllTriggers()', () => {
    it('returns null when no settings exist', async () => {
      stubSettings(null);

      const result = await getAllTriggers();
      expect(result).toBeNull();
    });

    it('returns null when no servers are defined', async () => {
      stubSettings({ global: { interval: 60 }, servers: [] });

      const result = await getAllTriggers();
      expect(result).toBeNull();
    });

    it('processes a single server and updates badge', async () => {
      const settings = makeSettings();
      // Need local.get to handle both settings and triggerResults
      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: {} };
        }
        return {};
      });

      const triggers = [
        {
          triggerid: '1', description: 'CPU high', priority: '4',
          lastchange: '1717100000',
          hosts: [{ host: 'server1', name: 'Server 1', hostid: '10', maintenance_status: '0' }],
          lastEvent: { eventid: '100', acknowledged: '0' },
        },
      ];
      stubZabbixCalls(triggers);

      await getAllTriggers();

      // Badge should show count of 1
      expect(mockBrowser.action.setBadgeText).toHaveBeenCalledWith({ text: '1' });
      expect(mockBrowser.action.setBadgeBackgroundColor).toHaveBeenCalledWith({ color: '#888888' });
    });

    it('filters on the global minSeverity locally, not in trigger.get', async () => {
      const settings = makeSettings({ global: { minSeverity: 4 } });
      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: {} };
        }
        return {};
      });
      stubZabbixCalls([
        {
          triggerid: '1', description: 'Low', priority: '2', lastchange: '1',
          hosts: [{ host: 'a', name: 'A', hostid: '10', maintenance_status: '0' }],
          lastEvent: { eventid: '100', acknowledged: '0' },
        },
        {
          triggerid: '2', description: 'High', priority: '4', lastchange: '1',
          hosts: [{ host: 'b', name: 'B', hostid: '11', maintenance_status: '0' }],
          lastEvent: { eventid: '101', acknowledged: '0' },
        },
      ]);

      await getAllTriggers();

      const triggerCall = mockZabbixInstance.call.mock.calls.find((c) => c[0] === 'trigger.get');
      expect(triggerCall[1]).not.toHaveProperty('min_severity');
      expect(mockBrowser.action.setBadgeText).toHaveBeenCalledWith({ text: '1' });
      expect(registration.showNotification).toHaveBeenCalledTimes(1);
      const popupTable = mockBrowser.storage.session.set.mock.calls.at(-1)[0].popupTable;
      expect(popupTable.minSeverity).toBe(4);
      expect(popupTable.servers[0].triggers).toHaveLength(2);
    });

    it('clears badge when no triggers found', async () => {
      const settings = makeSettings();
      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: {} };
        }
        return {};
      });

      mockZabbixInstance.call.mockResolvedValue({ result: [] });

      await getAllTriggers();

      expect(mockBrowser.action.setBadgeText).toHaveBeenCalledWith({ text: '' });
    });

    it('detects new triggers and sends notifications', async () => {
      const settings = makeSettings();
      const oldTriggers = [
        {
          triggerid: '1', description: 'Old trigger', priority: '3',
          hosts: [{ host: 'srv', name: 'Srv', hostid: '10', maintenance_status: '0' }],
          lastEvent: { eventid: '100', acknowledged: '0' },
        },
      ];
      const newTriggers = [
        ...oldTriggers,
        {
          triggerid: '2', description: 'New trigger', priority: '4',
          lastchange: '1717200000',
          hosts: [{ host: 'srv2', name: 'Srv 2', hostid: '11', maintenance_status: '0' }],
          lastEvent: { eventid: '101', acknowledged: '0' },
        },
      ];

      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: { 'Zabbix Prod': oldTriggers } };
        }
        return {};
      });

      stubZabbixCalls(newTriggers);

      await getAllTriggers();

      // Should notify for the new trigger (triggerid 2 is new)
      // In chrome mode, uses registration.showNotification
      expect(registration.showNotification).toHaveBeenCalledTimes(1);
      expect(registration.showNotification).toHaveBeenCalledWith(
        'Srv 2',
        expect.objectContaining({ body: 'New trigger' })
      );
    });

    it('skips notifications and badge count for hidden triggers', async () => {
      const settings = makeSettings({ global: { hideAcknowledged: true } });
      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: { 'Zabbix Prod': [] } };
        }
        return {};
      });
      stubZabbixCalls([
        {
          triggerid: '1', description: 'Acked', priority: '4', lastchange: '1',
          hosts: [{ host: 'a', name: 'A', hostid: '10', maintenance_status: '0' }],
          lastEvent: { eventid: '100', acknowledged: '1' },
        },
        {
          triggerid: '2', description: 'Open', priority: '2', lastchange: '1',
          hosts: [{ host: 'b', name: 'B', hostid: '11', maintenance_status: '0' }],
          lastEvent: { eventid: '101', acknowledged: '0' },
        },
      ]);

      await getAllTriggers();

      expect(registration.showNotification).toHaveBeenCalledTimes(1);
      expect(registration.showNotification).toHaveBeenCalledWith(
        'B',
        expect.objectContaining({ body: 'Open' })
      );
      expect(mockBrowser.action.setBadgeText).toHaveBeenCalledWith({ text: '1' });
      // Hidden rows still go to the popup so the toggle applies instantly
      const popupTable = mockBrowser.storage.session.set.mock.calls.at(-1)[0].popupTable;
      expect(popupTable.hideAcknowledged).toBe(true);
      expect(popupTable.servers[0].triggers).toHaveLength(2);
    });

    it('batches notification when multiple new triggers arrive on one server', async () => {
      const settings = makeSettings();
      const oldTriggers = [
        {
          triggerid: '1', description: 'Existing', priority: '3',
          hosts: [{ host: 'srv', name: 'Srv', hostid: '10', maintenance_status: '0' }],
          lastEvent: { eventid: '100', acknowledged: '0' },
        },
      ];
      const newTriggers = [
        ...oldTriggers,
        {
          triggerid: '2', description: 'New one', priority: '4',
          lastchange: '1717200000',
          hosts: [{ host: 'web1', name: 'Web 1', hostid: '11', maintenance_status: '0' }],
          lastEvent: { eventid: '101', acknowledged: '0' },
        },
        {
          triggerid: '3', description: 'Another new', priority: '5',
          lastchange: '1717200001',
          hosts: [{ host: 'web2', name: 'Web 2', hostid: '12', maintenance_status: '0' }],
          lastEvent: { eventid: '102', acknowledged: '0' },
        },
      ];

      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: { 'Zabbix Prod': oldTriggers } };
        }
        return {};
      });

      stubZabbixCalls(newTriggers);

      await getAllTriggers();

      // Should use batched notification (2 new triggers), not individual
      expect(registration.showNotification).toHaveBeenCalledTimes(1);
      expect(registration.showNotification).toHaveBeenCalledWith(
        expect.stringContaining('2 new problems'),
        expect.objectContaining({
          icon: 'images/sev_5.png', // highest severity among new triggers
        })
      );
    });

    it('sends separate batch notifications per server', async () => {
      const settings = makeSettings({
        servers: [
          {
            alias: 'Prod', url: 'https://zbx1.local',
            user: 'a', pass: 'b', version: '7.0.0', apiToken: '',
            hostGroups: [], minSeverity: 0,
            sortBy: [],
          },
          {
            alias: 'Staging', url: 'https://zbx2.local',
            user: 'a', pass: 'b', version: '7.0.0', apiToken: '',
            hostGroups: [], minSeverity: 0,
            sortBy: [],
          },
        ],
      });

      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: {} }; // no previous triggers — all are new
        }
        return {};
      });

      let triggerGetCount = 0;
      mockZabbixInstance.call.mockImplementation(async (method, params) => {
        if (method === 'event.get') {
          // Nothing suppressed — return events for all requested triggers
          return { result: params.eventids.map(id => ({ eventid: id })) };
        }
        triggerGetCount++;
        if (triggerGetCount === 1) {
          // Prod: 3 new triggers → batch
          return {
            result: [
              {
                triggerid: '1', description: 'T1', priority: '3', lastchange: '1',
                hosts: [{ host: 'h1', name: 'H1', hostid: '1', maintenance_status: '0' }],
                lastEvent: { eventid: '1', acknowledged: '0' },
              },
              {
                triggerid: '2', description: 'T2', priority: '4', lastchange: '2',
                hosts: [{ host: 'h2', name: 'H2', hostid: '2', maintenance_status: '0' }],
                lastEvent: { eventid: '2', acknowledged: '0' },
              },
              {
                triggerid: '3', description: 'T3', priority: '2', lastchange: '3',
                hosts: [{ host: 'h3', name: 'H3', hostid: '3', maintenance_status: '0' }],
                lastEvent: { eventid: '3', acknowledged: '0' },
              },
            ],
          };
        }
        // Staging: 1 new trigger → individual notify
        return {
          result: [
            {
              triggerid: '10', description: 'Stg alert', priority: '5', lastchange: '4',
              hosts: [{ host: 's1', name: 'Stg 1', hostid: '10', maintenance_status: '0' }],
              lastEvent: { eventid: '10', acknowledged: '0' },
            },
          ],
        };
      });

      await getAllTriggers();

      // 2 notifications total: one batch (Prod, 3 triggers) + one individual (Staging)
      expect(registration.showNotification).toHaveBeenCalledTimes(2);
      expect(registration.showNotification).toHaveBeenCalledWith(
        expect.stringContaining('3 new problems on Prod'),
        expect.any(Object)
      );
      expect(registration.showNotification).toHaveBeenCalledWith(
        'Stg 1',
        expect.objectContaining({ body: 'Stg alert' })
      );
    });

    it('does not send notifications when notify is disabled', async () => {
      const settings = makeSettings();
      settings.servers[0].notify = false;

      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: {} };
        }
        return {};
      });

      const triggers = [
        {
          triggerid: '1', description: 'New trigger', priority: '3',
          lastchange: '1717100000',
          hosts: [{ host: 'srv', name: 'Srv', hostid: '10', maintenance_status: '0' }],
          lastEvent: { eventid: '100', acknowledged: '0' },
        },
      ];
      stubZabbixCalls(triggers);

      await getAllTriggers();

      expect(registration.showNotification).not.toHaveBeenCalled();
    });

    it('suppresses notifications only for the server with notify disabled', async () => {
      const settings = makeSettings({
        servers: [
          {
            alias: 'Prod', url: 'https://zbx1.local',
            user: 'a', pass: 'b', version: '7.0.0', apiToken: '',
            hostGroups: [], minSeverity: 0,
            notify: true, sortBy: [],
          },
          {
            alias: 'Staging', url: 'https://zbx2.local',
            user: 'a', pass: 'b', version: '7.0.0', apiToken: '',
            hostGroups: [], minSeverity: 0,
            notify: false, sortBy: [],
          },
        ],
      });

      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: {} }; // no previous triggers — all are new
        }
        return {};
      });

      let triggerGetCount = 0;
      mockZabbixInstance.call.mockImplementation(async (method, params) => {
        if (method === 'event.get') {
          return { result: params.eventids.map(id => ({ eventid: id })) };
        }
        triggerGetCount++;
        const desc = triggerGetCount === 1 ? 'Prod alert' : 'Stg alert';
        const host = triggerGetCount === 1 ? 'Prod 1' : 'Stg 1';
        return {
          result: [
            {
              triggerid: String(triggerGetCount), description: desc,
              priority: '4', lastchange: '1',
              hosts: [{ host: 'h', name: host, hostid: '1', maintenance_status: '0' }],
              lastEvent: { eventid: String(triggerGetCount), acknowledged: '0' },
            },
          ],
        };
      });

      await getAllTriggers();

      // Only Prod's notification fires; Staging's is suppressed per server
      expect(registration.showNotification).toHaveBeenCalledTimes(1);
      expect(registration.showNotification).toHaveBeenCalledWith(
        'Prod 1',
        expect.objectContaining({ body: 'Prod alert' })
      );
    });

    it('still notifies when the per-server notify key is absent (legacy configs)', async () => {
      const settings = makeSettings(); // default server has no notify key

      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: {} };
        }
        return {};
      });

      const triggers = [
        {
          triggerid: '1', description: 'Legacy server alert', priority: '3',
          lastchange: '1717100000',
          hosts: [{ host: 'srv', name: 'Srv', hostid: '10', maintenance_status: '0' }],
          lastEvent: { eventid: '100', acknowledged: '0' },
        },
      ];
      stubZabbixCalls(triggers);

      await getAllTriggers();

      expect(registration.showNotification).toHaveBeenCalledWith(
        'Srv',
        expect.objectContaining({ body: 'Legacy server alert' })
      );
    });

    it('removes stale server data not in current config', async () => {
      const settings = makeSettings();

      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return {
            triggerResults: {
              'Zabbix Prod': [],
              'Old Server': [{ triggerid: '99' }], // no longer in config
            },
          };
        }
        return {};
      });

      mockZabbixInstance.call.mockResolvedValue({ result: [] });

      await getAllTriggers();

      // Check that storage.local.set was called with triggerResults
      // that does NOT include 'Old Server'
      const setCall = mockBrowser.storage.local.set.mock.calls.find(
        (c) => c[0].triggerResults !== undefined
      );
      expect(setCall).toBeDefined();
      expect(setCall[0].triggerResults).not.toHaveProperty('Old Server');
    });

    it('handles server error without incrementing trigger count', async () => {
      const settings = makeSettings({
        servers: [
          {
            alias: 'Server OK', url: 'https://zbx1.local',
            user: 'a', pass: 'b', version: '7.0.0', apiToken: '',
            hostGroups: [], minSeverity: 0,
            sortBy: [],
          },
          {
            alias: 'Server Fail', url: 'https://zbx2.local',
            user: 'a', pass: 'b', version: '7.0.0', apiToken: '',
            hostGroups: [], minSeverity: 0,
            sortBy: [],
          },
        ],
      });

      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: {} };
        }
        return {};
      });

      // First server succeeds with 2 triggers, second fails
      let callCount = 0;
      mockZabbixInstance.login.mockImplementation(async () => {
        callCount++;
        if (callCount === 2) throw new Error('Connection refused');
      });
      stubZabbixCalls([
        {
          triggerid: '1', description: 'Test', priority: '3',
          lastchange: '1717100000',
          hosts: [{ host: 'srv', name: 'Srv', hostid: '10', maintenance_status: '0' }],
          lastEvent: { eventid: '100', acknowledged: '0' },
        },
      ]);

      await getAllTriggers();

      // Badge should show 1 (only from the successful server)
      expect(mockBrowser.action.setBadgeText).toHaveBeenCalledWith({ text: '1' });
    });

    it('aggregates trigger count across multiple successful servers', async () => {
      const settings = makeSettings({
        servers: [
          {
            alias: 'Prod', url: 'https://zbx1.local',
            user: 'a', pass: 'b', version: '7.0.0', apiToken: '',
            hostGroups: [], minSeverity: 0,
            sortBy: [],
          },
          {
            alias: 'Staging', url: 'https://zbx2.local',
            user: 'a', pass: 'b', version: '7.0.0', apiToken: '',
            hostGroups: [], minSeverity: 0,
            sortBy: [],
          },
        ],
      });

      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: {} };
        }
        return {};
      });

      // Both servers succeed — first returns 2 triggers, second returns 1
      let triggerGetCount = 0;
      mockZabbixInstance.call.mockImplementation(async (method, params) => {
        if (method === 'event.get') {
          return { result: params.eventids.map(id => ({ eventid: id })) };
        }
        triggerGetCount++;
        if (triggerGetCount === 1) {
          return {
            result: [
              {
                triggerid: '1', description: 'CPU high', priority: '4',
                lastchange: '1717100000',
                hosts: [{ host: 'web1', name: 'Web 1', hostid: '10', maintenance_status: '0' }],
                lastEvent: { eventid: '100', acknowledged: '0' },
              },
              {
                triggerid: '2', description: 'Disk full', priority: '3',
                lastchange: '1717100001',
                hosts: [{ host: 'web2', name: 'Web 2', hostid: '11', maintenance_status: '0' }],
                lastEvent: { eventid: '101', acknowledged: '0' },
              },
            ],
          };
        }
        return {
          result: [
            {
              triggerid: '10', description: 'Memory low', priority: '2',
              lastchange: '1717100002',
              hosts: [{ host: 'stg1', name: 'Staging 1', hostid: '20', maintenance_status: '0' }],
              lastEvent: { eventid: '200', acknowledged: '0' },
            },
          ],
        };
      });

      await getAllTriggers();

      // Badge should show 3 (2 from Prod + 1 from Staging)
      expect(mockBrowser.action.setBadgeText).toHaveBeenCalledWith({ text: '3' });
      expect(mockBrowser.action.setBadgeBackgroundColor).toHaveBeenCalledWith({ color: '#888888' });
    });

    it('first server fails, second succeeds — only counts successful triggers', async () => {
      const settings = makeSettings({
        servers: [
          {
            alias: 'Server Fail', url: 'https://zbx1.local',
            user: 'a', pass: 'b', version: '7.0.0', apiToken: '',
            hostGroups: [], minSeverity: 0,
            sortBy: [],
          },
          {
            alias: 'Server OK', url: 'https://zbx2.local',
            user: 'a', pass: 'b', version: '7.0.0', apiToken: '',
            hostGroups: [], minSeverity: 0,
            sortBy: [],
          },
        ],
      });

      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: {} };
        }
        return {};
      });

      // First server fails on login, second succeeds with 2 triggers
      let loginCount = 0;
      mockZabbixInstance.login.mockImplementation(async () => {
        loginCount++;
        if (loginCount === 1) throw new Error('Auth failed');
      });
      stubZabbixCalls([
        {
          triggerid: '5', description: 'Latency spike', priority: '4',
          lastchange: '1717100000',
          hosts: [{ host: 'app1', name: 'App 1', hostid: '30', maintenance_status: '0' }],
          lastEvent: { eventid: '300', acknowledged: '0' },
        },
        {
          triggerid: '6', description: 'Queue backlog', priority: '3',
          lastchange: '1717100001',
          hosts: [{ host: 'app2', name: 'App 2', hostid: '31', maintenance_status: '0' }],
          lastEvent: { eventid: '301', acknowledged: '0' },
        },
      ]);

      await getAllTriggers();

      // Badge should show 2 (only from the second server)
      expect(mockBrowser.action.setBadgeText).toHaveBeenCalledWith({ text: '2' });

      // triggerResults should include error for first server and data for second
      const setCall = mockBrowser.storage.local.set.mock.calls.find(
        (c) => c[0].triggerResults !== undefined
      );
      expect(setCall).toBeDefined();
      // Error servers are stripped from persisted triggerResults
      expect(setCall[0].triggerResults).not.toHaveProperty('Server Fail');
      expect(setCall[0].triggerResults).toHaveProperty('Server OK');
    });

    it('undecryptable stored credential becomes a per-server error, not a poll abort', async () => {
      const settings = makeSettings({
        servers: [
          {
            alias: 'Server Bad Crypto', url: 'https://zbx1.local',
            user: 'a', pass: 'undecryptable-blob', version: '7.0.0', apiToken: '',
            hostGroups: [], minSeverity: 0,
            sortBy: [],
          },
          {
            alias: 'Server OK', url: 'https://zbx2.local',
            user: 'a', pass: 'b', version: '7.0.0', apiToken: '',
            hostGroups: [], minSeverity: 0,
            sortBy: [],
          },
        ],
      });

      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: {} };
        }
        return {};
      });

      // decryptSettings throws on the bad blob, passes everything else through
      decryptSettings.mockImplementation(async (s) => {
        if (s === 'undecryptable-blob') throw new Error('Unknown encryption format');
        return s;
      });
      stubZabbixCalls([
        {
          triggerid: '7', description: 'Disk full', priority: '4',
          lastchange: '1717100000',
          hosts: [{ host: 'db1', name: 'DB 1', hostid: '40', maintenance_status: '0' }],
          lastEvent: { eventid: '400', acknowledged: '0' },
        },
      ]);

      // Must not throw — the bad server becomes a per-server error
      await getAllTriggers();

      // Badge counts only the healthy server's trigger
      expect(mockBrowser.action.setBadgeText).toHaveBeenCalledWith({ text: '1' });

      // popupTable carries the decrypt error for the bad server...
      const sessionCall = mockBrowser.storage.session.set.mock.calls.find(
        (c) => c[0].popupTable !== undefined
      );
      expect(sessionCall).toBeDefined();
      const badServer = sessionCall[0].popupTable.servers.find(
        (s) => s.server === 'Server Bad Crypto'
      );
      expect(badServer.error).toBe(true);
      expect(badServer.errorMessage).toContain('Error decrypting stored credentials');
      expect(badServer.errorDetails).toContain('Unknown encryption format');
      // ...and normal trigger data for the healthy one
      const okServer = sessionCall[0].popupTable.servers.find(
        (s) => s.server === 'Server OK'
      );
      expect(okServer.error).toBeUndefined();
      expect(okServer.triggers).toHaveLength(1);
    });
  });

  // ── sendNotify ────────────────────────────────────────────────────────

  describe('sendNotify()', () => {
    it('creates Chrome notification via registration.showNotification', async () => {
      const message = {
        description: 'Disk usage critical',
        priority: '4',
        hosts: [{ name: 'web-server-01', host: 'web01' }],
      };

      await sendNotify(message, { alias: 'Prod', url: 'https://zbx.local' }, 'name');

      expect(registration.showNotification).toHaveBeenCalledWith(
        'web-server-01',
        expect.objectContaining({
          body: 'Disk usage critical',
          icon: 'images/sev_4.png',
          data: { url: 'https://zbx.local/zabbix.php?action=problem.view' },
        })
      );
    });

    it('uses correct severity icon based on priority', async () => {
      const message = {
        description: 'Info event',
        priority: '1',
        hosts: [{ name: 'test-host', host: 'test' }],
      };

      await sendNotify(message, { alias: 'Prod', url: 'https://zbx.local' }, 'name');

      expect(registration.showNotification).toHaveBeenCalledWith(
        'test-host',
        expect.objectContaining({ icon: 'images/sev_1.png' })
      );
    });

    it('uses displayName field from host', async () => {
      const message = {
        description: 'Alert',
        priority: '3',
        hosts: [{ name: 'Display Name', host: 'hostname' }],
      };

      await sendNotify(message, { alias: 'Prod', url: 'https://zbx.local' }, 'host');

      expect(registration.showNotification).toHaveBeenCalledWith(
        'hostname',
        expect.any(Object)
      );
    });

    it('uses event severity for notification icon when manually changed', async () => {
      const message = {
        description: 'Disk usage critical',
        priority: '2',
        hosts: [{ name: 'web-server-01', host: 'web01' }],
        lastEvent: { eventid: '100', acknowledged: '0', severity: '4' },
      };

      await sendNotify(message, { alias: 'Prod', url: 'https://zbx.local' }, 'name');

      expect(registration.showNotification).toHaveBeenCalledWith(
        'web-server-01',
        expect.objectContaining({
          icon: 'images/sev_4.png',
        })
      );
    });
  });

  // ── playSounds ────────────────────────────────────────────────────────

  describe('playSounds()', () => {
    it('creates offscreen document for Chrome when sound enabled', async () => {
      mockBrowser.offscreen.hasDocument.mockResolvedValue(false);
      await playSounds({ alias: 'Zabbix Prod', sound: true });

      expect(mockBrowser.offscreen.createDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          reasons: ['AUDIO_PLAYBACK'],
          justification: 'notification',
        })
      );
    });

    it('does nothing when sound is disabled', async () => {
      await playSounds({ alias: 'Zabbix Prod', sound: false });

      expect(mockBrowser.offscreen.createDocument).not.toHaveBeenCalled();
    });

    it('does nothing when per-server sound is disabled', async () => {
      await playSounds({ alias: 'Staging', sound: false });

      expect(mockBrowser.offscreen.createDocument).not.toHaveBeenCalled();
    });

    it('plays sound when the per-server sound key is absent (legacy configs)', async () => {
      mockBrowser.offscreen.hasDocument.mockResolvedValue(false);
      const server = { alias: 'Legacy' };
      await playSounds(server);

      expect(mockBrowser.offscreen.createDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          reasons: ['AUDIO_PLAYBACK'],
          justification: 'notification',
        })
      );
    });

    it('closes a stale offscreen document before creating a new one', async () => {
      mockBrowser.offscreen.hasDocument.mockResolvedValue(true);

      await playSounds({ alias: 'Zabbix Prod', sound: true });

      expect(mockBrowser.offscreen.closeDocument).toHaveBeenCalled();
      expect(mockBrowser.offscreen.createDocument).toHaveBeenCalledWith(
        expect.objectContaining({ reasons: ['AUDIO_PLAYBACK'] })
      );
      // close must happen before create
      const closeOrder = mockBrowser.offscreen.closeDocument.mock.invocationCallOrder[0];
      const createOrder = mockBrowser.offscreen.createDocument.mock.invocationCallOrder[0];
      expect(closeOrder).toBeLessThan(createOrder);
    });

    it('still creates the document when hasDocument is unavailable (Chrome <116)', async () => {
      // Feature-detect fallback: closeDocument throws when no document is open
      const origHasDocument = mockBrowser.offscreen.hasDocument;
      mockBrowser.offscreen.hasDocument = undefined;
      mockBrowser.offscreen.closeDocument.mockRejectedValue(new Error('No offscreen document'));
      try {
        await playSounds({ alias: 'Zabbix Prod', sound: true });

        expect(mockBrowser.offscreen.createDocument).toHaveBeenCalled();
      } finally {
        mockBrowser.offscreen.hasDocument = origHasDocument;
      }
    });
  });

  // ── setBrowserIcon ────────────────────────────────────────────────────

  describe('setBrowserIcon()', () => {
    it('sets icon for severity level', async () => {
      await setBrowserIcon('sev_3');

      expect(mockBrowser.action.setIcon).toHaveBeenCalledWith({
        path: 'images/sev_3.png',
      });
    });

    it('sets unconfigured icon', async () => {
      await setBrowserIcon('unconfigured');

      expect(mockBrowser.action.setIcon).toHaveBeenCalledWith({
        path: 'images/unconfigured.png',
      });
    });
  });

  // ── setActiveTriggersTable ────────────────────────────────────────────

  describe('setActiveTriggersTable()', () => {
    it('returns null for empty trigger results', async () => {
      stubSettings(makeSettings());
      const result = await setActiveTriggersTable({});
      expect(result).toBeNull();
    });

    it('builds popup table from trigger data', async () => {
      const settings = makeSettings();
      stubSettings(settings);

      const triggerResults = {
        'Zabbix Prod': [
          {
            triggerid: '1',
            description: 'CPU high on web server',
            priority: '4',
            lastchange: '1717100000',
            hosts: [{ host: 'web01', name: 'Web Server 01', hostid: '10', maintenance_status: '0' }],
            lastEvent: { eventid: '200', acknowledged: '1' },
          },
        ],
      };

      await setActiveTriggersTable(triggerResults);

      // Should have stored popupTable in session storage
      expect(mockBrowser.storage.session.set).toHaveBeenCalledWith({
        popupTable: expect.objectContaining({
          servers: expect.arrayContaining([
            expect.objectContaining({
              server: 'Zabbix Prod',
              triggers: expect.arrayContaining([
                expect.objectContaining({
                  system: 'Web Server 01',
                  description: 'CPU high on web server',
                  priority: '4',
                  triggerid: '1',
                  hostid: '10',
                  acknowledged: 1,
                }),
              ]),
            }),
          ]),
          headers: expect.any(Array),
        }),
      });
    });

    it('passes suppressed flag through to popup table', async () => {
      const settings = makeSettings();
      stubSettings(settings);

      const triggerResults = {
        'Zabbix Prod': [
          {
            triggerid: '1', description: 'Normal', priority: '3', lastchange: '1',
            hosts: [{ host: 'h', name: 'H', hostid: '1', maintenance_status: '0' }],
            lastEvent: { eventid: '1', acknowledged: '0' },
            suppressed: false,
          },
          {
            triggerid: '2', description: 'Suppressed', priority: '4', lastchange: '2',
            hosts: [{ host: 'h2', name: 'H2', hostid: '2', maintenance_status: '0' }],
            lastEvent: { eventid: '2', acknowledged: '0' },
            suppressed: true,
          },
        ],
      };

      await setActiveTriggersTable(triggerResults);

      expect(mockBrowser.storage.session.set).toHaveBeenCalledWith({
        popupTable: expect.objectContaining({
          servers: expect.arrayContaining([
            expect.objectContaining({
              triggers: expect.arrayContaining([
                expect.objectContaining({ triggerid: '1', suppressed: false }),
                expect.objectContaining({ triggerid: '2', suppressed: true }),
              ]),
            }),
          ]),
        }),
      });
    });

    it('uses event severity over trigger priority when manually changed', async () => {
      const settings = makeSettings();
      stubSettings(settings);

      const triggerResults = {
        'Zabbix Prod': [
          {
            triggerid: '1',
            description: 'CPU high on web server',
            priority: '2',  // trigger configured as Warning
            lastchange: '1717100000',
            hosts: [{ host: 'web01', name: 'Web Server 01', hostid: '10', maintenance_status: '0' }],
            lastEvent: { eventid: '200', acknowledged: '0', severity: '4' },  // event changed to High
          },
        ],
      };

      await setActiveTriggersTable(triggerResults);

      expect(mockBrowser.storage.session.set).toHaveBeenCalledWith({
        popupTable: expect.objectContaining({
          servers: expect.arrayContaining([
            expect.objectContaining({
              triggers: expect.arrayContaining([
                expect.objectContaining({
                  triggerid: '1',
                  priority: 4,
                }),
              ]),
            }),
          ]),
        }),
      });
    });

    it('falls back to trigger priority when event severity is missing', async () => {
      const settings = makeSettings();
      stubSettings(settings);

      const triggerResults = {
        'Zabbix Prod': [
          {
            triggerid: '1',
            description: 'CPU high on web server',
            priority: '3',
            lastchange: '1717100000',
            hosts: [{ host: 'web01', name: 'Web Server 01', hostid: '10', maintenance_status: '0' }],
            lastEvent: { eventid: '200', acknowledged: '0' },  // no severity (older Zabbix)
          },
        ],
      };

      await setActiveTriggersTable(triggerResults);

      expect(mockBrowser.storage.session.set).toHaveBeenCalledWith({
        popupTable: expect.objectContaining({
          servers: expect.arrayContaining([
            expect.objectContaining({
              triggers: expect.arrayContaining([
                expect.objectContaining({
                  triggerid: '1',
                  priority: '3',
                }),
              ]),
            }),
          ]),
        }),
      });
    });

    it('sets browser icon to highest severity', async () => {
      const settings = makeSettings();
      stubSettings(settings);

      const triggerResults = {
        'Zabbix Prod': [
          {
            triggerid: '1', description: 'Low', priority: '2', lastchange: '1',
            hosts: [{ host: 'h', name: 'H', hostid: '1', maintenance_status: '0' }],
            lastEvent: { eventid: '1', acknowledged: '0' },
          },
          {
            triggerid: '2', description: 'High', priority: '5', lastchange: '2',
            hosts: [{ host: 'h2', name: 'H2', hostid: '2', maintenance_status: '0' }],
            lastEvent: { eventid: '2', acknowledged: '0' },
          },
        ],
      };

      await setActiveTriggersTable(triggerResults);

      // Should set icon to highest severity (5 = disaster)
      expect(mockBrowser.action.setIcon).toHaveBeenCalledWith({
        path: 'images/sev_5.png',
      });
    });

    it('sets unconfigured icon when server has error', async () => {
      const settings = makeSettings();
      stubSettings(settings);

      const triggerResults = {
        'Zabbix Prod': {
          error: true,
          errorMessage: 'Connection failed',
          errorDetails: 'Timeout',
        },
      };

      await setActiveTriggersTable(triggerResults);

      expect(mockBrowser.action.setIcon).toHaveBeenCalledWith({
        path: 'images/unconfigured.png',
      });
    });

    it('includes server URL and version from settings', async () => {
      const settings = makeSettings();
      stubSettings(settings);

      const triggerResults = {
        'Zabbix Prod': [
          {
            triggerid: '1', description: 'Test', priority: '3', lastchange: '1',
            hosts: [{ host: 'h', name: 'H', hostid: '1', maintenance_status: '0' }],
            lastEvent: { eventid: '1', acknowledged: '0' },
          },
        ],
      };

      await setActiveTriggersTable(triggerResults);

      const popupTableCall = mockBrowser.storage.session.set.mock.calls[0][0].popupTable;
      const serverEntry = popupTableCall.servers[0];
      expect(serverEntry.url).toBe('https://zabbix.example.com');
      expect(serverEntry.version).toBe('7.0.0');
    });
  });

  // ── handleMessage ─────────────────────────────────────────────────────

  describe('handleMessage()', () => {
    it('returns true for any message', async () => {
      stubSettings(null);
      const result = await handleMessage({ method: 'unknown' }, {}, vi.fn());
      expect(result).toBe(true);
    });

    it('handles submitPagination by updating sort config', async () => {
      const settings = makeSettings();
      // submitPagination calls setActiveTriggersTable() without args.
      // The function now falls back to reading triggerResults from storage.
      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: {} };
        }
        return {};
      });

      await handleMessage(
        { method: 'submitPagination', sortBy: 'description', descending: 'ASC', index: 0 },
        {},
        vi.fn()
      );

      // Verify the sort config was saved to storage
      const setCallArgs = mockBrowser.storage.local.set.mock.calls;
      const settingsCall = setCallArgs.find((c) => c[0].ZabbixServers !== undefined);
      expect(settingsCall).toBeDefined();

      // Parse the saved settings to verify sort was updated
      const savedSettings = JSON.parse(settingsCall[0].ZabbixServers);
      expect(savedSettings.servers[0].sortBy).toEqual([
        { key: 'description', order: 'ASC' },
      ]);
    });

    it('saves the combined table sort order on the global settings', async () => {
      const settings = makeSettings();
      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: {} };
        }
        return {};
      });

      await handleMessage(
        { method: 'submitPagination', sortBy: 'server', descending: 'asc', index: -1 },
        {},
        vi.fn()
      );

      const settingsCall = mockBrowser.storage.local.set.mock.calls.find(
        (c) => c[0].ZabbixServers !== undefined
      );
      const savedSettings = JSON.parse(settingsCall[0].ZabbixServers);
      expect(savedSettings.global.combinedSortBy).toEqual([{ key: 'server', order: 'asc' }]);
      expect(savedSettings.servers[0].sortBy).toEqual(settings.servers[0].sortBy);
    });

    it('saves popup filter toggles on the global settings', async () => {
      const settings = makeSettings();
      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: {} };
        }
        return {};
      });

      await handleMessage(
        { method: 'setFilters', minSeverity: 3, hideAcknowledged: true, hideMaintenance: false },
        {},
        vi.fn()
      );

      const settingsCall = mockBrowser.storage.local.set.mock.calls.find(
        (c) => c[0].ZabbixServers !== undefined
      );
      const savedSettings = JSON.parse(settingsCall[0].ZabbixServers);
      expect(savedSettings.global.hideAcknowledged).toBe(true);
      expect(savedSettings.global.hideMaintenance).toBe(false);
      expect(savedSettings.global.minSeverity).toBe(3);
    });

    it('clears the poll alarm on reinitialize so an interval change takes effect', async () => {
      const settings = makeSettings({ global: { interval: 300 } });
      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: {} };
        }
        return {};
      });
      // Simulate the post-clear state: no alarm exists when setAlarmState runs
      mockBrowser.alarms.get.mockResolvedValue(null);
      stubZabbixCalls([]);

      await handleMessage({ method: 'reinitialize' }, {}, vi.fn());

      expect(mockBrowser.alarms.clear).toHaveBeenCalledWith(ALARM_NAME);
      expect(mockBrowser.alarms.create).toHaveBeenCalledWith(ALARM_NAME, {
        delayInMinutes: 5,
        periodInMinutes: 5,
      });
    });
  });

  // ── notification click-through ─────────────────────────────────────────

  describe('notification click-through', () => {
    it('registers a notificationclick listener on the service worker', () => {
      expect(notificationClickListener).toBe(handleNotificationClick);
    });

    it('opens the problems page when a Chrome notification is clicked', () => {
      const event = {
        notification: {
          close: vi.fn(),
          data: { url: 'https://zbx.local/zabbix.php?action=problem.view' },
        },
        waitUntil: vi.fn(),
      };

      handleNotificationClick(event);

      expect(event.notification.close).toHaveBeenCalled();
      expect(globalThis.clients.openWindow).toHaveBeenCalledWith(
        'https://zbx.local/zabbix.php?action=problem.view'
      );
    });

    it('does nothing when a clicked notification has no target url', () => {
      const event = {
        notification: { close: vi.fn(), data: {} },
        waitUntil: vi.fn(),
      };

      handleNotificationClick(event);

      expect(globalThis.clients.openWindow).not.toHaveBeenCalled();
    });

    it('builds the problems page url', () => {
      expect(problemsUrl('https://zbx.local')).toBe(
        'https://zbx.local/zabbix.php?action=problem.view'
      );
    });

    it('opens the server problems page for a Firefox notification click', async () => {
      const settings = makeSettings({
        servers: [
          {
            alias: 'Prod', url: 'https://zbx1.local',
            user: 'a', pass: 'b', version: '7.0.0', apiToken: '',
            hostGroups: [], minSeverity: 0,
            sortBy: [],
          },
        ],
      });
      stubSettings(settings);

      await handleFirefoxNotificationClick('zabbix-vue-batch-Prod');

      expect(mockBrowser.tabs.create).toHaveBeenCalledWith({
        url: 'https://zbx1.local/zabbix.php?action=problem.view',
      });
    });

    it('ignores Firefox notification clicks with unknown ids', async () => {
      stubSettings(makeSettings());

      await handleFirefoxNotificationClick('some-other-notification');

      expect(mockBrowser.tabs.create).not.toHaveBeenCalled();
    });
  });

  // ── initialize ─────────────────────────────────────────────────────────

  describe('initialize()', () => {
    it('sets alarm interval from settings and calls getAllTriggers', async () => {
      const settings = makeSettings({ global: { interval: 180 } });

      // initialize calls getSettings, then setAlarmState, then getAllTriggers
      // getAllTriggers also calls getSettings and storage.local.get('triggerResults')
      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(settings) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: {} };
        }
        return {};
      });
      mockBrowser.alarms.get.mockResolvedValue(null);
      mockZabbixInstance.call.mockResolvedValue({ result: [] });

      await initialize();

      expect(mockBrowser.alarms.create).toHaveBeenCalledWith('default-alarm', {
        delayInMinutes: 3,
        periodInMinutes: 3,
      });
    });

    it('uses default 60s interval when global config is missing', async () => {
      // settings.global must be absent so settings["global"]["interval"] throws
      // and the catch block calls setAlarmState(60).
      // But getAllTriggers() re-reads settings and accesses settings["global"]["interval"],
      // so we return proper settings there.
      let callCount = 0;
      mockBrowser.storage.local.get.mockImplementation(async (key) => {
        if (key === ZABBIX_SERVERS_KEY) {
          callCount++;
          if (callCount === 1) {
            // First call from initialize() — no global to trigger catch
            return { [ZABBIX_SERVERS_KEY]: JSON.stringify({ servers: [makeSettings().servers[0]] }) };
          }
          // Subsequent calls from getAllTriggers — full settings
          return { [ZABBIX_SERVERS_KEY]: JSON.stringify(makeSettings()) };
        }
        if (key === 'triggerResults') {
          return { triggerResults: {} };
        }
        return {};
      });
      mockBrowser.alarms.get.mockResolvedValue(null);
      mockZabbixInstance.call.mockResolvedValue({ result: [] });

      await initialize();

      // Should fall back to 60 seconds = 1 minute
      expect(mockBrowser.alarms.create).toHaveBeenCalledWith('default-alarm', {
        delayInMinutes: 1,
        periodInMinutes: 1,
      });
    });

    it('does nothing when settings are null', async () => {
      stubSettings(null);

      await initialize();

      expect(mockBrowser.alarms.create).not.toHaveBeenCalled();
    });
  });
});
