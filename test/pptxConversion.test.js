'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { verifyPptxRuntime } = require('../scripts/pptx-runtime-validation');

function createConversionHarness(overrides = {}) {
    const messages = [];
    const requests = [];
    const context = {
        console: { log() {}, error() {} },
        document: {
            getElementById: (id) => id === 'fadeInDuration'
                ? { value: '1' } : { checked: false }
        },
        showMessage: (...args) => messages.push(args),
        window: {
            electronAPI: {
                path: path.win32,
                stateControl: { getPlaylistState: async () => [] },
                convertPptxToPngWinax: async () => 'C:\\slides\\exported',
                getPngFiles: async () => ['C:\\slides\\exported\\Slide_001.png'],
                convertPptxSlidesToMp4: async (payload) => requests.push(payload),
                ...overrides
            }
        }
    };
    vm.runInNewContext(
        fs.readFileSync(path.join(__dirname, '..', 'pptxtomp4.js'), 'utf8'), context
    );
    return { ...context, messages, requests };
}

test('PPTX conversion displays the missing-module error once', async () => {
    const detail = 'The PPTX conversion module (winax) is unavailable.';
    const harness = createConversionHarness({
        convertPptxToPngWinax: async () => { throw new Error(detail); }
    });
    await harness.window.pptxConverter.convertPptxToMp4('C:\\slides\\test.pptx', 'loading');
    assert.equal(harness.messages.length, 1);
    assert.equal(harness.messages[0][0], `PPTX conversion failed: ${detail}`);
});

test('video-generation failures retain their reason without blaming PowerPoint', async () => {
    const detail = 'FFmpeg: output file is not writable';
    const harness = createConversionHarness({
        convertPptxSlidesToMp4: async () => { throw detail; }
    });
    await harness.window.pptxConverter.convertPptxToMp4('C:\\slides\\test.pptx', 'loading');
    assert.equal(harness.messages.length, 1);
    assert.equal(harness.messages[0][0], `PPTX conversion failed: ${detail}`);
});

test('video conversion uses the folder returned by the PowerPoint exporter', async () => {
    const harness = createConversionHarness();
    const output = await harness.window.pptxConverter.convertPPTXToMp4('C:\\slides\\test.pptx');
    assert.match(output, /\.mp4$/);
    assert.equal(harness.requests[0].inputPattern, 'C:\\slides\\exported\\Slide_%03d.png');
});

test('Windows build validation rejects an absent winax package', {
    skip: process.platform !== 'win32'
}, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vtrpon-pptx-missing-'));
    t.after(() => {
        assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
        fs.rmSync(root, { recursive: true, force: true });
    });
    assert.throws(() => verifyPptxRuntime({ sourceRoot: root }), /Windows PPTX support.*missing/);
});

test('Windows PPTX module loads and calls COM in the target Electron runtime', {
    skip: process.platform !== 'win32'
}, () => {
    assert.match(verifyPptxRuntime().output, /VTRPON2_PPTX_RUNTIME_PASS Electron=/);
});

test('PPTX validation leaves macOS packaging available without winax', () => {
    assert.deepEqual(verifyPptxRuntime({ platform: 'darwin' }), { skipped: true });
});
