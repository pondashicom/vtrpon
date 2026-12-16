'use strict';

const { verifyPptxRuntime } = require('./pptx-runtime-validation');

try {
    const result = verifyPptxRuntime();
    console.log(result.skipped ? 'PPTX runtime check skipped (Windows only).' : result.output);
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
