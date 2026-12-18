// VS Code loads extensions with require(), and only require() can see the 'vscode' module.
// The extension itself is ES modules (like the core), so this shim loads it and hands it the API.
'use strict';

let loaded;

exports.activate = async function activate(context) {
  const vscode = require('vscode');
  loaded = await import('./lib/extension.js');
  return loaded.activate(context, vscode);
};

exports.deactivate = function deactivate() {
  return loaded && loaded.deactivate ? loaded.deactivate() : undefined;
};
