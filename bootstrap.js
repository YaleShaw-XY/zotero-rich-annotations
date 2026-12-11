/* eslint-disable no-undef */
// Zotero 7 bootstrap for Rich Annotations (markdown + KaTeX in annotation cards).
//
// The plugin keeps Zotero's own data model untouched: an annotation's `comment`
// field carries markdown source behind a small marker line, and this plugin
// renders it as rich text inside the reader's annotation card / popup.

var chromeHandle;

function blog(msg) {
  try {
    var f = Services.dirsvc.get("TmpD", Components.interfaces.nsIFile);
    f.append("rich-annotations-boot.log");
    var fo = Components.classes["@mozilla.org/network/file-output-stream;1"]
      .createInstance(Components.interfaces.nsIFileOutputStream);
    fo.init(f, 0x02 | 0x08 | 0x10, 0o666, 0);
    var line = new Date().toISOString() + " " + msg + "\n";
    fo.write(line, line.length);
    fo.close();
  } catch (e) {
    // logging must never break startup
  }
}

function install(data, reason) {}

async function startup({ id, version, resourceURI, rootURI }, reason) {
  blog(`startup reason=${reason} rootURI=${rootURI}`);
  if (reason === APP_SHUTDOWN) return;

  var aomStartup = Components.classes["@mozilla.org/addons/addon-manager-startup;1"]
    .getService(Components.interfaces.amIAddonManagerStartup);
  var manifestURI = Services.io.newURI(rootURI + "manifest.json");
  chromeHandle = aomStartup.registerChrome(manifestURI, [
    ["content", "rich-annotations", rootURI + "content/"],
  ]);

  const ctx = { rootURI, pluginID: id, version };
  ctx._globalThis = ctx;
  for (const script of ["content/markdown.js", "content/rich.js"]) {
    blog(`loading ${script}`);
    try {
      Services.scriptloader.loadSubScript(`${rootURI}${script}`, ctx);
      blog(`loaded ${script}`);
    } catch (e) {
      blog(`FAILED ${script}: ${e && e.message}\n${e && e.stack}`);
      Zotero.logError(e);
    }
  }
  blog("scripts loaded; has RichAnnotations=" + Boolean(Zotero.RichAnnotations));
  try {
    await Zotero.RichAnnotations.hooks.onStartup({ rootURI, version: version });
    blog("onStartup ok");
  } catch (e) {
    blog("onStartup FAILED: " + (e && e.message) + "\n" + (e && e.stack));
    Zotero.logError(e);
  }
}

async function onMainWindowLoad({ window }, reason) {
  try {
    await Zotero.RichAnnotations?.hooks.onMainWindowLoad(window);
  } catch (e) {
    Zotero.logError(e);
  }
}

async function onMainWindowUnload({ window }, reason) {
  try {
    await Zotero.RichAnnotations?.hooks.onMainWindowUnload(window);
  } catch (e) {
    Zotero.logError(e);
  }
}

async function shutdown({ id, version, resourceURI, rootURI }, reason) {
  try {
    await Zotero.RichAnnotations?.hooks.onShutdown();
  } catch (e) {
    Zotero.logError(e);
  }

  if (reason === APP_SHUTDOWN) return;

  if (chromeHandle) {
    chromeHandle.destruct();
    chromeHandle = null;
  }
}

async function uninstall(data, reason) {}
