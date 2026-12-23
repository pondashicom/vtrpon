'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

class MockVideo {
    constructor() {
        this.src = '';
        this.currentSrc = '';
        this.readyState = 0;
        this.duration = NaN;
        this.currentTime = 0;
        this.error = null;
        this.listeners = new Map();
    }

    addEventListener(type, handler) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(handler);
    }

    listenerCount(type) {
        return this.listeners.get(type)?.size || 0;
    }

    dispatch(type) {
        return Promise.all([...(this.listeners.get(type) || [])].map(handler => handler()));
    }

    load() {
        this.currentSrc = '';
        this.readyState = 0;
        this.duration = NaN;
        this.error = null;
    }

    metadata(duration = 10, source = this.src) {
        this.currentSrc = source;
        this.readyState = 1;
        this.duration = duration;
        return this.dispatch('loadedmetadata');
    }

    fail() {
        this.error = { code: 4 };
        this.readyState = 0;
        return this.dispatch('error');
    }
}

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

function fixture(id, overrides = {}) {
    return { playlistItem_id: id, name: id, path: `${id}.mp4`, ...overrides };
}

function createHarness(rows = [fixture('A'), fixture('B')]) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'listedit.js'), 'utf8');
    const start = source.indexOf('// 現在編集中のアイテムIDを保持する変数');
    const end = source.indexOf('// 動画の読み込み状態を管理する関数', start);
    assert.ok(start >= 0 && end > start);
    const video = new MockVideo();
    const filename = { textContent: '' };
    const controls = new Map();
    const subscriptions = [];
    const writes = [];
    const loaded = [];
    const displayed = [];
    const markers = [];
    let playlist = rows.map(row => ({ ...row }));
    const stateControl = {
        getPlaylistState: () => playlist,
        setPlaylistState: value => { playlist = value; writes.push(value); }
    };
    const context = {
        window: { electronAPI: { onUpdateEditState: handler => subscriptions.push(handler) } },
        document: { getElementById: id => {
            if (!controls.has(id)) controls.set(id, { textContent: '', value: '', style: { setProperty() {} } });
            return controls.get(id);
        } },
        stateControl,
        setVideoLoadedState: value => loaded.push(value),
        getSafeFileURL: value => `file:///fixtures/${value}`,
        formatTime: value => `00:00:${String(Math.floor(value)).padStart(2, '0')}.00`,
        updateStartModeButtons: value => displayed.push(value),
        updateEndModeButtons() {}, updateFtbButton() {}, updateRepeatConfigUI() {},
        updateGotoConfigUI() {}, updateButtonColor() {}, updateFtbRateUI() {},
        updateStartFadeInSecUI() {},
        updateListeditSeekBarMarkers: (...values) => markers.push(values),
        logInfo() {},
        lastFtbRateUIValue: null, lastStartFadeInUIValue: null,
        volumeAdjustmentFactor: 1, inPoint: null, outPoint: null, isPFLActive: false
    };
    vm.createContext(context);
    vm.runInContext(source.slice(start, end), context);
    const setup = () => context.setupVideoPlayer(video, filename);
    setup();
    return {
        video, filename, controls, subscriptions, stateControl, writes, loaded, displayed, markers, setup,
        select: item => Promise.all(subscriptions.map(handler => handler(item))),
        playlist: () => playlist,
        currentId: () => vm.runInContext('currentEditingItemId', context)
    };
}

test('600 EDIT selections keep one metadata handler and initialize once per selection', async () => {
    const rows = Array.from({ length: 20 }, (_, i) => fixture(`item-${i}`));
    const h = createHarness(rows);
    for (let i = 0; i < 600; i++) {
        await h.select(rows[i % rows.length]);
        await h.video.metadata();
    }
    assert.equal(h.video.listenerCount('loadedmetadata'), 1);
    assert.equal(h.video.listenerCount('error'), 1);
    assert.equal(h.subscriptions.length, 1);
    assert.equal(h.writes.length, 600);
    assert.equal(h.markers.length, 600);
    assert.equal(h.loaded.filter(Boolean).length, 600);
});

test('80 failed loads leave no old work for the next valid selection', async () => {
    const h = createHarness();
    for (let i = 0; i < 80; i++) {
        await h.select(fixture('bad'));
        await h.video.fail();
        await h.video.metadata(); // A late completion must not resurrect the failed selection.
    }
    assert.equal(h.writes.length, 0);
    assert.equal(h.loaded.filter(Boolean).length, 0);
    await h.select(fixture('B'));
    await h.video.metadata();
    assert.equal(h.writes.length, 1);
    assert.equal(h.markers.length, 1);
    assert.equal(h.video.listenerCount('loadedmetadata'), 1);
});

test('A to B before metadata ignores an old source and restores only B', async () => {
    const a = fixture('A', { inPoint: '00:00:01.00', startMode: 'PLAY' });
    const b = fixture('B', { inPoint: '00:00:02.00', startMode: 'PAUSE', defaultVolume: 0 });
    const h = createHarness([a, b]);
    await h.select(a);
    const oldSource = h.video.src;
    await h.select(b);
    await h.video.metadata(8, oldSource);
    assert.equal(h.writes.length, 0);
    await h.video.metadata(12);
    assert.equal(h.filename.textContent, 'B');
    assert.deepEqual(h.displayed, ['PAUSE']);
    assert.equal(h.video.currentTime, 2);
    assert.equal(h.controls.get('volume-value').textContent, '0%');
    assert.equal(h.playlist()[0].outPoint, undefined);
    assert.equal(h.playlist()[1].outPoint, '00:00:12.00');
});

test('clearing EDIT cancels metadata even if its event arrives later', async () => {
    const h = createHarness();
    await h.select(fixture('A'));
    const oldSource = h.video.src;
    await h.select(null);
    await h.video.metadata(10, oldSource);
    assert.equal(h.currentId(), null);
    assert.equal(h.filename.textContent, 'No file loaded');
    assert.equal(h.writes.length, 0);
    assert.equal(h.loaded.at(-1), false);
});

test('switching while playlist read is pending prevents stale state writes', async () => {
    const h = createHarness();
    const pending = deferred();
    const getPlaylist = h.stateControl.getPlaylistState;
    const oldPlaylist = h.playlist();
    h.stateControl.getPlaylistState = () => pending.promise;
    await h.select(fixture('A'));
    const oldCompletion = h.video.metadata();
    await h.select(fixture('B'));
    h.stateControl.getPlaylistState = getPlaylist;
    await h.video.metadata(12);
    pending.resolve(oldPlaylist);
    await oldCompletion;
    assert.equal(h.writes.length, 1);
    assert.equal(h.playlist()[0].outPoint, undefined);
    assert.equal(h.playlist()[1].outPoint, '00:00:12.00');
    assert.equal(h.markers.length, 1);
});

test('a load failure during a pending read cancels state and UI updates', async () => {
    const h = createHarness();
    const pending = deferred();
    const oldPlaylist = h.playlist();
    h.stateControl.getPlaylistState = () => pending.promise;
    await h.select(fixture('A'));
    const completion = h.video.metadata();
    await h.video.fail();
    pending.resolve(oldPlaylist);
    await completion;
    assert.equal(h.currentId(), null);
    assert.equal(h.loaded.at(-1), false);
    assert.equal(h.writes.length, 0);
    assert.equal(h.markers.length, 0);
});

test('events without current metadata or a current error do not invalidate B', async () => {
    const h = createHarness();
    await h.select(fixture('A'));
    await h.select(fixture('B'));
    await h.video.dispatch('loadedmetadata'); // readyState is still HAVE_NOTHING.
    await h.video.dispatch('error'); // A queued old error after load() has reset video.error.
    assert.equal(h.writes.length, 0);
    assert.equal(h.currentId(), 'B');
    await h.video.metadata();
    assert.equal(h.writes.length, 1);
    assert.equal(h.loaded.at(-1), true);
});

test('switching while playlist save is pending prevents old UI from overwriting B', async () => {
    const h = createHarness([
        fixture('A', { inPoint: '00:00:01.00', startMode: 'PLAY' }),
        fixture('B', { inPoint: '00:00:02.00', startMode: 'PAUSE' })
    ]);
    const pending = deferred();
    const savePlaylist = h.stateControl.setPlaylistState;
    h.stateControl.setPlaylistState = value => { savePlaylist(value); return pending.promise; };
    await h.select(fixture('A'));
    const oldCompletion = h.video.metadata();
    await Promise.resolve(); // Let A reach its pending save.
    assert.equal(h.writes.length, 1);
    await h.select(fixture('B'));
    h.stateControl.setPlaylistState = savePlaylist;
    await h.video.metadata();
    pending.resolve();
    await oldCompletion;
    assert.deepEqual(h.displayed, ['PAUSE']);
    assert.equal(h.video.currentTime, 2);
    assert.equal(h.markers.length, 1);
});

test('a new metadata event for the same selection supersedes a pending read', async () => {
    const h = createHarness();
    const pending = deferred();
    const getPlaylist = h.stateControl.getPlaylistState;
    const oldPlaylist = h.playlist();
    h.stateControl.getPlaylistState = () => pending.promise;
    await h.select(fixture('A'));
    const oldCompletion = h.video.metadata(8);
    h.stateControl.getPlaylistState = getPlaylist;
    h.video.load();
    await h.video.metadata(12);
    pending.resolve(oldPlaylist);
    await oldCompletion;
    assert.equal(h.writes.length, 1);
    assert.equal(h.playlist()[0].outPoint, '00:00:12.00');
});

test('reloading the selected file restores its IN point without another selection', async () => {
    const a = fixture('A', { inPoint: '00:00:02.50', outPoint: '00:00:08.00' });
    const h = createHarness([a]);
    await h.select(a);
    await h.video.metadata();
    h.video.currentTime = 10;
    h.video.load();
    await h.video.metadata();
    assert.equal(h.video.currentTime, 2.5);
    assert.equal(h.writes.length, 2);
    assert.equal(h.video.listenerCount('loadedmetadata'), 1);
});

test('repeated setup keeps one IPC subscription and cancels an outstanding load', async () => {
    const h = createHarness();
    await h.select(fixture('A'));
    for (let i = 0; i < 20; i++) h.setup();
    await h.video.metadata();
    assert.equal(h.writes.length, 0);
    assert.equal(h.subscriptions.length, 1);
    assert.equal(h.video.listenerCount('loadedmetadata'), 1);
    assert.equal(h.video.listenerCount('error'), 1);
    await h.select(fixture('B'));
    await h.video.metadata();
    assert.equal(h.writes.length, 1);
});

test('switching to another path with the same item ID rejects the old source', async () => {
    const h = createHarness();
    await h.select(fixture('A'));
    const oldSource = h.video.src;
    await h.select(fixture('A', { path: 'replacement.mp4' }));
    await h.video.metadata(8, oldSource);
    assert.equal(h.writes.length, 0);
    await h.video.metadata(12);
    assert.equal(h.writes.length, 1);
    assert.equal(h.playlist()[0].outPoint, '00:00:12.00');
});
