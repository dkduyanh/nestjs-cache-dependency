// Jest transformer for the ESM-only packages of NestJS 12 and @nestjs/cache-manager 12.
// Do not load them as they are: Jest can require() ESM only from Node 24.9 with
// --experimental-vm-modules. Compile them to CommonJS instead.
const { createHash } = require('crypto');
const { readFileSync } = require('fs');
const ts = require('typescript');

const ownSource = readFileSync(__filename, 'utf8');

module.exports = {
  process(sourceText, sourcePath) {
    // CommonJS has no import.meta: give import.meta.url the value it has in ESM.
    const source = sourceText.replace(
      /\bimport\.meta\.url\b/g,
      "require('url').pathToFileURL(__filename).href",
    );
    const { outputText } = ts.transpileModule(source, {
      fileName: sourcePath,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        allowJs: true,
        // A default import of a CommonJS package gets module.exports, as it does in ESM.
        esModuleInterop: true,
      },
    });
    return { code: outputText };
  },
  getCacheKey(sourceText, sourcePath) {
    return createHash('sha256')
      .update(ownSource)
      .update(ts.version)
      .update(sourcePath)
      .update(sourceText)
      .digest('hex');
  },
};
