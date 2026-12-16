'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const probe = `
    const assert = require('node:assert/strict');
    const winax = require(process.argv[1]);
    const ActiveXObject = winax.Object || winax.ActiveXObject;
    assert.equal(typeof ActiveXObject, 'function', 'winax has no ActiveXObject constructor');
    const dictionary = new ActiveXObject('Scripting.Dictionary');
    try {
        dictionary.Add('VTR-PON2', 'PPTX');
        assert.equal(dictionary.Item('VTR-PON2'), 'PPTX');
    } finally {
        winax.release(dictionary);
    }
    console.log('VTRPON2_PPTX_RUNTIME_PASS Electron=' + process.versions.electron);
`;

function verifyPptxRuntime(options = {}) {
    if ((options.platform || process.platform) !== 'win32') {
        return { skipped: true };
    }
    const sourceRoot = options.sourceRoot || path.resolve(__dirname, '..');
    const executablePath = options.executablePath || require('electron');
    const modulePath = path.join(sourceRoot, 'node_modules', 'winax');
    const result = spawnSync(executablePath, ['-e', probe, modulePath], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30000
    });
    if (result.error || result.status !== 0 ||
        !result.stdout?.includes('VTRPON2_PPTX_RUNTIME_PASS')) {
        const detail = result.error?.message || result.stderr || result.stdout ||
            `exit status ${result.status}`;
        throw new Error(
            'Windows PPTX support (winax) is missing or cannot load in Electron. ' +
            'Install locked dependencies with npm ci --ignore-scripts --include=optional, ' +
            'run node node_modules/electron/install.js and ' +
            'node node_modules/ffmpeg-static/install.js, then npm run rebuild:win.\n' + detail
        );
    }
    return { skipped: false, output: result.stdout.trim() };
}

module.exports = { verifyPptxRuntime };
