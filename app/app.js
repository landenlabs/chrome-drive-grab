import { parseFolderInput, planDownload, runPool, savePath, scanFolders } from "../lib/drive.js";

const DOWNLOAD_CONCURRENCY = 3;
const FILTER_DELAY_MS = 150;
const ICONS = { start: "…", done: "✅", error: "❌", skipped: "⏭️" };

const $ = (id) => document.getElementById(id);
const SETTINGS = {
  pattern: "value",
  ignoreCase: "checked",
  matchPath: "checked",
  recursive: "checked",
  preset: "value",
};

let files = []; // everything found by the last scan
let matches = []; // { file, plan, checkbox, setStatus } for each visible row
const unchecked = new Set(); // file ids, so re-filtering keeps the user's choices
let running = null; // AbortController of the current scan or download run

// ---- filtering and rendering ----

function compilePattern() {
  $("patternError").textContent = "";
  try {
    return new RegExp($("pattern").value, $("ignoreCase").checked ? "iu" : "u");
  } catch (err) {
    $("patternError").textContent = err.message;
    return null;
  }
}

function createRow(file, plan) {
  const row = document.createElement("div");
  row.className = "row";

  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = !unchecked.has(file.id);
  checkbox.disabled = running !== null;
  checkbox.setAttribute("aria-label", plan.name);
  checkbox.addEventListener("change", () => {
    if (checkbox.checked) unchecked.delete(file.id);
    else unchecked.add(file.id);
    updateControls();
  });

  const icon = document.createElement("span");
  icon.className = "icon";

  const link = document.createElement("a");
  link.href = file.viewUrl;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = link.title = plan.name;

  const detail = document.createElement("span");
  detail.className = "detail";
  detail.textContent = file.path.join("/");

  const labels = document.createElement("div");
  labels.className = "labels";
  labels.append(link, detail);
  row.append(checkbox, icon, labels);

  function setStatus(status, message) {
    row.classList.toggle("error", status === "error");
    icon.textContent = ICONS[status];
    detail.textContent = detail.title = file.path.join("/") + (message ? ` (${message})` : "");
  }
  return { file, plan, row, checkbox, setStatus };
}

function applyFilter() {
  const regex = compilePattern();
  matches = [];
  let unavailable = 0;
  for (const file of files) {
    const plan = planDownload(file, $("preset").value);
    if (!plan) {
      unavailable += 1;
      continue;
    }
    const target = $("matchPath").checked ? [...file.path, plan.name].join("/") : plan.name;
    if (regex?.test(target)) matches.push(createRow(file, plan));
  }
  $("list").replaceChildren(...matches.map((m) => m.row));
  $("selectRow").hidden = files.length === 0;
  $("counts").textContent =
    `${matches.length} of ${files.length} files match` +
    (unavailable ? `; ${unavailable} Google file(s) skipped or not exportable` : "");
  updateControls();
}

function updateControls() {
  const busy = running !== null;
  const selected = matches.filter((m) => m.checkbox.checked).length;
  $("download").textContent = `Download ${selected} File${selected === 1 ? "" : "s"}`;
  $("download").disabled = busy || selected === 0;
  $("stop").hidden = !busy;
  for (const id of ["scan", "folders", "selectAll", "selectNone", ...Object.keys(SETTINGS)]) {
    $(id).disabled = busy;
  }
  for (const m of matches) m.checkbox.disabled = busy;
}

function selectAll(checked) {
  for (const m of matches) {
    m.checkbox.checked = checked;
    if (checked) unchecked.delete(m.file.id);
    else unchecked.add(m.file.id);
  }
  updateControls();
}

// Runs one scan or download at a time, with the Stop button wired to it.
async function runTask(task) {
  running = new AbortController();
  updateControls();
  try {
    await task(running.signal);
  } catch (err) {
    console.error("[drivegrab]", err);
    $("status").textContent = `Error: ${err.message}`;
  } finally {
    running = null;
    updateControls();
  }
}

// ---- scanning ----

async function scan(signal) {
  const lines = $("folders").value.split("\n").filter((line) => line.trim());
  const roots = lines.map(parseFolderInput);
  const bad = lines.find((_, i) => !roots[i]);
  if (lines.length === 0 || bad) {
    $("status").textContent = bad
      ? `Not a Drive folder URL or ID: ${bad.trim()}`
      : "Enter at least one Drive folder.";
    return;
  }

  files = [];
  unchecked.clear();
  $("errors").replaceChildren();
  applyFilter();
  $("status").textContent = "Scanning…";
  let folderCount = 0;

  await scanFolders(roots, {
    recursive: $("recursive").checked,
    signal,
    onFiles(found, count) {
      files.push(...found);
      folderCount = count;
      $("status").textContent = `Scanning… ${count} folder(s), ${files.length} file(s)`;
    },
    onError(folder, err) {
      console.error(`[drivegrab] ${folder}:`, err);
      const item = document.createElement("li");
      item.textContent = `${folder}: ${err.message}`;
      $("errors").append(item);
    },
  });

  // Folders finish out of order; sort so the list is stable between scans.
  const key = (f) => [...f.path, f.name].join("/");
  files.sort((a, b) => key(a).localeCompare(key(b), undefined, { numeric: true }));
  applyFilter();
  const failed = $("errors").children.length;
  $("status").textContent =
    `${signal.aborted ? "Scan stopped" : "Scan finished"}: ${folderCount} folder(s), ` +
    `${files.length} file(s)` + (failed ? `, ${failed} folder(s) could not be read` : "");
}

// ---- downloading ----

const watchers = new Map(); // download id -> callback, run on every change
chrome.downloads.onChanged.addListener((delta) => watchers.get(delta.id)?.());

async function downloadOne({ file, plan, setStatus }, signal) {
  const id = await chrome.downloads.download({
    url: plan.url,
    filename: savePath(file, plan.name),
    conflictAction: "uniquify",
    saveAs: false,
  });
  const cancel = () => chrome.downloads.cancel(id).catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();

  try {
    const item = await new Promise((resolve, reject) => {
      async function check() {
        const [current] = await chrome.downloads.search({ id });
        if (!current) reject(new Error("Removed from Chrome's download list"));
        else if (current.state === "complete") resolve(current);
        else if (current.state === "interrupted") reject(new Error(current.error));
        else if (!["safe", "accepted"].includes(current.danger)) {
          setStatus("start", "Chrome may need your approval; see its Downloads page");
        }
      }
      watchers.set(id, () => check().catch(reject));
      check().catch(reject); // it may have finished before we started watching
    });

    // Drive reports problems (no access, quota exceeded, signed out) as a web
    // page with a success status. Don't leave that on disk posing as the file.
    if (item.mime === "text/html" && !/\.html?$/i.test(plan.name)) {
      await chrome.downloads.removeFile(id).catch(() => {});
      throw new Error("Drive returned a web page instead of the file: no access, or quota exceeded");
    }
  } finally {
    watchers.delete(id);
    signal.removeEventListener("abort", cancel);
  }
}

async function downloadSelected(signal) {
  const selected = matches.filter((m) => m.checkbox.checked);
  const remaining = new Set(selected);
  let done = 0;
  let failed = 0;
  const report = (prefix) => {
    $("status").textContent =
      `${prefix}: ${done} of ${selected.length} downloaded` + (failed ? `, ${failed} failed` : "");
  };
  report("Downloading");

  await runPool([...selected], DOWNLOAD_CONCURRENCY, signal, async (match) => {
    match.setStatus("start");
    try {
      await downloadOne(match, signal);
      match.setStatus("done");
      done += 1;
      remaining.delete(match);
    } catch (err) {
      if (signal.aborted) return;
      console.error(`[drivegrab] ${match.plan.name}:`, err);
      match.setStatus("error", err.message);
      failed += 1;
      remaining.delete(match);
    }
    report("Downloading");
  });

  for (const match of remaining) match.setStatus("skipped");
  report(signal.aborted ? "Stopped" : "Finished");
}

// ---- wiring ----

function saveSettings() {
  const values = Object.entries(SETTINGS).map(([id, prop]) => [id, $(id)[prop]]);
  chrome.storage.local.set({ settings: Object.fromEntries(values) });
}

let filterTimer;
for (const id of Object.keys(SETTINGS)) {
  $(id).addEventListener("input", () => {
    // Block downloading until the list reflects the new settings.
    $("download").disabled = true;
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => {
      saveSettings();
      applyFilter();
    }, FILTER_DELAY_MS);
  });
}
$("scanForm").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!running) runTask(scan);
});
$("download").addEventListener("click", () => runTask(downloadSelected));
$("stop").addEventListener("click", () => running?.abort());
$("selectAll").addEventListener("click", () => selectAll(true));
$("selectNone").addEventListener("click", () => selectAll(false));
// Closing this window ends the run, so have Chrome ask first.
window.addEventListener("beforeunload", (event) => {
  if (running) event.preventDefault();
});

const { settings = {} } = await chrome.storage.local.get("settings");
for (const [id, prop] of Object.entries(SETTINGS)) {
  if (id in settings) $(id)[prop] = settings[id];
}
$("folders").value = decodeURIComponent(location.hash.slice(1));
compilePattern();
updateControls();
if ($("folders").value) runTask(scan);
