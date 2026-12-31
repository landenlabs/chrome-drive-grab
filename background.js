import { parseFolderInput } from "./lib/drive.js";

// Everything else runs in the app window: unlike a service worker, a window
// isn't shut down by Chrome in the middle of a long scan or download run.
chrome.action.onClicked.addListener(async (tab) => {
  const url = tab.url ?? "";
  const isFolder = url.startsWith("https://drive.google.com/") && parseFolderInput(url);
  const hash = isFolder ? `#${encodeURIComponent(url)}` : "";
  await chrome.windows.create({
    url: chrome.runtime.getURL("app/app.html") + hash,
    type: "normal",
    width: 960,
    height: 760,
  });
});
