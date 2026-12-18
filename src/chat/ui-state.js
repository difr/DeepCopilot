// Tiny shared flag: is the chat webview currently hidden? The window focus API cannot tell a
// minimised window from a visible but unfocused one, while the webview's `document.hidden` does
// exactly that — Chromium hides the page when the VS Code window is minimised and keeps it
// visible when focus merely moved to another window. The webview reports it on every
// visibilitychange; notifications use it to pick a toast (minimised) or a sound (merely unfocused).
'use strict';

let _hidden = false;

function setViewHidden(v) { _hidden = !!v; }
function isViewHidden() { return _hidden; }

module.exports = { setViewHidden, isViewHidden };
