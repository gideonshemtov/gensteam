require('./helpers/electron-stub');

const test = require('node:test');
const assert = require('node:assert/strict');

const { WindowManager, GAME_URL, GAME_ORIGIN } = require('../js/WindowManager');
const { loadedUrls } = require('./helpers/electron-stub');
const { fakeSettings } = require('./helpers/test-utils');

function makeSettingsManager(windowOverrides = {}) {
  return fakeSettings({
    ui: { hideMenuBar: false, zoomLevel: 2 },
    window: { width: 1280, height: 800, ...windowOverrides },
    // Leftover value that must now be ignored in favour of the hardcoded URL.
    game: { startUrl: 'https://evil.example' },
    timers: { activeTimers: [] },
    buttons: { customButtons: [] },
  });
}

test('the hardcoded URL targets the Genesis origin', () => {
  assert.equal(GAME_URL, 'https://www.genesismud.org/play');
  assert.equal(GAME_ORIGIN, 'https://www.genesismud.org');
});

test('create() loads the hardcoded game URL and ignores any configured one', () => {
  loadedUrls.length = 0;

  const manager = new WindowManager(makeSettingsManager(), { createMenu: () => ({}) }, null);
  manager.create();

  assert.deepEqual(loadedUrls, [GAME_URL]);
});

test('create() only shows the window on platforms that activate it directly', () => {
  const manager = new WindowManager(makeSettingsManager(), { createMenu: () => ({}) }, null);
  const win = manager.create();

  assert.equal(win.options.show, process.platform !== 'darwin');
});

test('create() applies the saved zoom level', () => {
  const manager = new WindowManager(makeSettingsManager(), { createMenu: () => ({}) }, null);
  const win = manager.create();

  assert.deepEqual(win.webContents.zoomLevels, [2]);
});

test('zoom is re-applied once the page finishes loading', () => {
  const manager = new WindowManager(makeSettingsManager(), { createMenu: () => ({}) }, null);
  const win = manager.create();

  win.webContents.zoomLevels.length = 0;
  win.webContents.emit('did-finish-load');

  assert.deepEqual(win.webContents.zoomLevels, [2]);
});

test('ctrl + wheel zoom steps the level and persists it', () => {
  const settingsManager = makeSettingsManager();
  const manager = new WindowManager(settingsManager, { createMenu: () => ({}) }, null);
  const win = manager.create();

  win.webContents.emit('zoom-changed', {}, 'in');
  assert.equal(settingsManager.get('ui.zoomLevel'), 2.5);
  assert.equal(win.webContents.getZoomLevel(), 2.5);

  win.webContents.emit('zoom-changed', {}, 'out');
  // The immediate second event is inside the throttle window and is ignored.
  assert.equal(settingsManager.get('ui.zoomLevel'), 2.5);
});

test('zoom changes show the reusable toast with the percentage', () => {
  const manager = new WindowManager(makeSettingsManager(), { createMenu: () => ({}) }, null);
  const win = manager.create();
  win.executedScripts.length = 0;

  win.webContents.emit('zoom-changed', {}, 'in'); // level 2 -> 2.5 => 158%

  const injected = win.executedScripts.join('\n');
  assert.ok(injected.includes('window.pageToast'));
  assert.ok(injected.includes("'158%'"));
});

test('create() maximizes by default like before', () => {
  const manager = new WindowManager(makeSettingsManager(), { createMenu: () => ({}) }, null);
  const win = manager.create();

  assert.equal(win.maximized, true);
  assert.equal(win.fullScreen, false);
});

test('windowed start mode uses the configured size without maximizing', () => {
  const manager = new WindowManager(
    makeSettingsManager({ startMode: 'windowed', width: 1400, height: 900 }),
    { createMenu: () => ({}) },
    null,
  );
  const win = manager.create();

  assert.equal(win.options.width, 1400);
  assert.equal(win.options.height, 900);
  assert.equal(win.maximized, false);
  assert.equal(win.fullScreen, false);
});

test('fullscreen start mode enters full screen', () => {
  const manager = new WindowManager(
    makeSettingsManager({ startMode: 'fullscreen' }),
    { createMenu: () => ({}) },
    null,
  );
  const win = manager.create();

  assert.equal(win.fullScreen, true);
  assert.equal(win.maximized, false);
});

test('windowed size is clamped to the display work area', () => {
  const manager = new WindowManager(
    makeSettingsManager({ startMode: 'windowed', width: 3000, height: 2000 }),
    { createMenu: () => ({}) },
    null,
  );
  const win = manager.create();

  assert.equal(win.options.width, 1920);
  assert.equal(win.options.height, 1080);
});

test('remembers the window state and size when the window closes', () => {
  const settingsManager = makeSettingsManager({
    startMode: 'maximized',
    width: 1400,
    height: 900,
  });
  const manager = new WindowManager(settingsManager, { createMenu: () => ({}) }, null);
  const win = manager.create();

  win.unmaximize();
  win.setBounds({ width: 1600, height: 1000 });
  win.emit('close');

  assert.equal(settingsManager.get('window.startMode'), 'windowed');
  assert.equal(settingsManager.get('window.width'), 1600);
  assert.equal(settingsManager.get('window.height'), 1000);
});

test('remembers the maximized state while keeping the restore size', () => {
  const settingsManager = makeSettingsManager({ startMode: 'windowed', width: 1400, height: 900 });
  const manager = new WindowManager(settingsManager, { createMenu: () => ({}) }, null);
  const win = manager.create();

  win.setBounds({ width: 1200, height: 800 });
  win.maximize();
  win.emit('close');

  assert.equal(settingsManager.get('window.startMode'), 'maximized');
  assert.equal(settingsManager.get('window.width'), 1200);
  assert.equal(settingsManager.get('window.height'), 800);
});

test('remembers fullscreen state on close', () => {
  const settingsManager = makeSettingsManager({ startMode: 'windowed', width: 1400, height: 900 });
  const manager = new WindowManager(settingsManager, { createMenu: () => ({}) }, null);
  const win = manager.create();

  win.setFullScreen(true);
  win.emit('close');

  assert.equal(settingsManager.get('window.startMode'), 'fullscreen');
});

test('remembered window sizes are clamped to the settings schema range', () => {
  const settingsManager = makeSettingsManager({ startMode: 'windowed', width: 1400, height: 900 });
  const manager = new WindowManager(settingsManager, { createMenu: () => ({}) }, null);
  const win = manager.create();

  win.setBounds({ width: 5000, height: 300 });
  win.emit('close');

  assert.equal(settingsManager.get('window.width'), 3840);
  assert.equal(settingsManager.get('window.height'), 600);
});

test('remembering window state does not notify settings subscribers', () => {
  const settingsManager = makeSettingsManager({ startMode: 'windowed', width: 1400, height: 900 });
  const manager = new WindowManager(settingsManager, { createMenu: () => ({}) }, null);
  const win = manager.create();

  let notified = 0;
  settingsManager.subscribe(() => { notified += 1; });
  win.setBounds({ width: 1600, height: 1000 });
  win.emit('close');

  assert.equal(notified, 0);
});

test('restores the remembered state and size on the next launch', () => {
  const settingsManager = makeSettingsManager({ startMode: 'windowed', width: 1400, height: 900 });
  const first = new WindowManager(settingsManager, { createMenu: () => ({}) }, null);
  const firstWin = first.create();

  firstWin.setBounds({ width: 1600, height: 1000 });
  firstWin.emit('close');

  const second = new WindowManager(settingsManager, { createMenu: () => ({}) }, null);
  const secondWin = second.create();

  assert.equal(secondWin.maximized, false);
  assert.equal(secondWin.fullScreen, false);
  assert.equal(secondWin.options.width, 1600);
  assert.equal(secondWin.options.height, 1000);
});
