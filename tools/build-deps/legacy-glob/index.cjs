const { glob, globSync, hasMagic } = require('glob-upstream');
const { callbackify } = require('node:util');

// ASAR promisifies glob.glob; rimraf 2 calls glob directly and uses sync and hasMagic.
function optionsFor(patternOptions) {
  return { windowsPathsNoEscape: process.platform === 'win32', ...patternOptions };
}

const find = callbackify((pattern, options) => glob(pattern, optionsFor(options)));
module.exports = find;
find.glob = find;
find.sync = (pattern, options) => globSync(pattern, optionsFor(options));
find.hasMagic = (pattern) => hasMagic(pattern, optionsFor({ magicalBraces: true }));
