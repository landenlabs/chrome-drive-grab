// Google Drive helpers. Nothing here touches the chrome.* APIs.
//
// Folders are listed through Drive's embeddable folder page, which is plain
// HTML and uses the browser's existing Google sign-in, so no OAuth client is
// needed. It is not a documented API: if scanning breaks, look here first.

const DOWNLOAD_ROOT = "drivegrab";
const SCAN_CONCURRENCY = 4;
const MAX_ATTEMPTS = 4;

// Export extension for each Google-native type, by export preset. Types not
// listed (Forms, Sites, My Maps, ...) have no file to download.
const EXPORTS = {
  document: { office: "docx", pdf: "pdf" },
  spreadsheets: { office: "xlsx", pdf: "pdf" },
  presentation: { office: "pptx", pdf: "pdf" },
  drawings: { office: "png", pdf: "pdf" },
};

// Accepts a folder URL or a bare folder ID. Returns null if it is neither.
export function parseFolderInput(text) {
  const input = text.trim();
  if (/^[-\w]{15,}$/.test(input)) return { id: input, authuser: null, resourceKey: null };

  let url;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.hostname !== "drive.google.com") return null;
  const id = url.pathname.match(/\/folders\/([-\w]+)/)?.[1] ?? url.searchParams.get("id");
  if (!id || !/^[-\w]+$/.test(id)) return null;
  return {
    id,
    // Which signed-in Google account to use (the N in /drive/u/N/).
    authuser: url.pathname.match(/\/u\/(\d+)\//)?.[1] ?? url.search.match(/[?&]authuser=(\d+)/)?.[1] ?? null,
    resourceKey: url.searchParams.get("resourcekey"),
  };
}

function withParams(base, params) {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
}

function parseEntry(entry) {
  const href = entry.querySelector("a[href]")?.getAttribute("href");
  const name = entry.querySelector(".flip-entry-title")?.textContent;
  if (!href || !name) return null;

  let url;
  try {
    url = new URL(href, "https://drive.google.com");
  } catch {
    return null;
  }
  const resourceKey = url.searchParams.get("resourcekey");

  const folderId = url.pathname.match(/\/folders\/([-\w]+)/)?.[1];
  if (folderId) return { type: "folder", id: folderId, name, resourceKey };

  const id =
    url.pathname.match(/\/d\/([-\w]+)/)?.[1] ??
    url.searchParams.get("id") ??
    entry.id.replace(/^entry-/, "");
  if (!id) return null;

  // An uploaded Office file can link to the Docs editors, but it must be
  // downloaded as-is, not exported. Its icon URL carries the real MIME type.
  const icon = entry.querySelector(".flip-entry-list-icon img")?.getAttribute("src") ?? "";
  const mime = icon.match(/\/type\/(.+)$/)?.[1];
  const isUpload =
    url.hostname === "drive.google.com" ||
    url.searchParams.get("rtpof") === "true" ||
    (mime && !mime.startsWith("application/vnd.google-apps"));
  const kind = isUpload ? "file" : url.pathname.split("/")[1];
  return { type: "file", kind, id, name, resourceKey, viewUrl: url.toString() };
}

export function parseFolderPage(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (!doc.getElementById("flip-contents")) {
    throw new Error("Drive did not return a folder listing (not signed in, or the page changed)");
  }
  return {
    name: doc.title || "folder",
    entries: [...doc.querySelectorAll(".flip-entry")].map(parseEntry).filter(Boolean),
  };
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchFolder(folder, signal) {
  // Pick the account with /u/N/ in the path. The authuser parameter returns a
  // script-driven redirect page here, which fetch() can't follow.
  const account = folder.authuser === null ? "" : `u/${folder.authuser}/`;
  const url = withParams(`https://drive.google.com/${account}embeddedfolderview`, {
    id: folder.id,
    resourcekey: folder.resourceKey,
  });
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { credentials: "include", signal });
    } catch (err) {
      signal.throwIfAborted();
      // The redirect to Google's sign-in page is blocked and lands here too.
      throw new Error("Could not reach the folder. Check that you are online and signed in to Drive", {
        cause: err,
      });
    }
    if (res.ok) return parseFolderPage(await res.text());
    if ((res.status === 429 || res.status >= 500) && attempt < MAX_ATTEMPTS) {
      await sleep(1000 * 2 ** (attempt - 1), signal);
      continue;
    }
    if ([401, 403, 404].includes(res.status)) {
      throw new Error(`Folder not found, or this Google account has no access (HTTP ${res.status})`);
    }
    // Drive also answers 500 for a private folder when nobody is signed in.
    throw new Error(
      `Drive returned HTTP ${res.status}. Check that you are signed in to an account with access`
    );
  }
}

// Runs worker(item) over a queue that workers may add to while it drains.
export async function runPool(queue, concurrency, signal, worker) {
  let active = 0;
  await new Promise((resolve, reject) => {
    function pump() {
      if (signal.aborted) queue.length = 0;
      while (active < concurrency && queue.length > 0) {
        active += 1;
        worker(queue.shift())
          .catch(reject)
          .finally(() => {
            active -= 1;
            pump();
          });
      }
      if (active === 0 && queue.length === 0) resolve();
    }
    pump();
  });
}

// Walks the folders breadth-first. A folder that fails is reported through
// onError and skipped; the rest of the scan carries on.
export async function scanFolders(roots, { recursive, signal, onFiles, onError }) {
  const seenFolders = new Set(); // also protects against shortcut loops
  const seenFiles = new Set();
  const queue = roots.map((root) => ({ ...root, path: null }));

  await runPool(queue, SCAN_CONCURRENCY, signal, async (folder) => {
    if (seenFolders.has(folder.id)) return;
    seenFolders.add(folder.id);
    try {
      const { name, entries } = await fetchFolder(folder, signal);
      const path = folder.path ?? [name];
      const files = [];
      for (const entry of entries) {
        const item = { ...entry, authuser: folder.authuser, path };
        if (entry.type === "folder") {
          if (recursive) queue.push({ ...item, path: [...path, entry.name] });
        } else if (!seenFiles.has(entry.id)) {
          seenFiles.add(entry.id);
          files.push(item);
        }
      }
      onFiles(files, seenFolders.size);
    } catch (err) {
      if (!signal.aborted) onError(folder.path?.join("/") ?? folder.id, err);
    }
  });
}

// How `file` will be saved under an export preset ("office", "pdf", "skip"),
// or null if it won't be. `name` is what the regex is tested against.
export function planDownload(file, preset) {
  const { id, authuser, resourceKey } = file;
  if (file.kind === "file") {
    return {
      name: file.name,
      // confirm=t skips the "too large to scan for viruses" page that would
      // otherwise be saved in place of a large file.
      url: withParams("https://drive.usercontent.google.com/download", {
        id,
        export: "download",
        confirm: "t",
        authuser,
        resourcekey: resourceKey,
      }),
    };
  }
  const ext = EXPORTS[file.kind]?.[preset];
  if (!ext) return null;
  const base = `https://docs.google.com/${file.kind}/d/${id}/export`;
  return {
    name: file.name.toLowerCase().endsWith(`.${ext}`) ? file.name : `${file.name}.${ext}`,
    url:
      file.kind === "drawings"
        ? withParams(`${base}/${ext}`, { authuser, resourcekey: resourceKey })
        : withParams(base, { format: ext, authuser, resourcekey: resourceKey }),
  };
}

// chrome.downloads rejects the whole path if any segment has an illegal
// character, or starts or ends with a dot or space.
function safeSegment(segment) {
  let clean = segment
    .replace(/[<>:"/\\|?*~%\p{Cc}\p{Cf}]/gu, "_")
    .replace(/^[.\s]+/, "_")
    .replace(/[.\s]+$/, "");
  if (clean.length > 150) {
    const ext = clean.match(/\.[^.\s]{1,10}$/)?.[0] ?? "";
    clean = clean.slice(0, 150 - ext.length).replace(/[.\s\uD800-\uDBFF]+$/, "") + ext;
  }
  return clean || "_";
}

export function savePath(file, name) {
  return [DOWNLOAD_ROOT, ...file.path, name].map(safeSegment).join("/");
}
