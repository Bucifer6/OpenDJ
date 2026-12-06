const { Duplex } = require('node:stream');
const tar = require('tar-upstream');

// node-gyp installs headers from either a local archive or a download pipeline.
exports.extract = function extract(options) {
  if (options.file) return tar.extract(options);
  return Duplex.from(async (input) => {
    await tar.extract({ ...options, input });
  });
};
