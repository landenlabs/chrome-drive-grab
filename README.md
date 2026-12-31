# DriveGrab

Chrome extension that walks one or more Google Drive folders (and their
subfolders), lists the files whose names match a regular expression, and
downloads the ones you leave checked.

It uses your existing Google sign-in in Chrome. There is no API key or OAuth
setup.

## Install

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select this folder. After editing the code,
   click the reload icon on the DriveGrab card.

## Use

1. Open a folder in Google Drive and click the DriveGrab toolbar icon. A window
   opens and scans that folder. To scan several, list their URLs or IDs one per
   line and click **Scan Folders**.
2. Type a pattern. The list updates as you type, without rescanning.
3. Uncheck anything you don't want and click **Download**. Keep the window open
   until it finishes; closing it ends the run.

Files go to `Downloads/drivegrab/<folder>/<subfolder>/...`. If a file already
exists, Chrome adds a number to the new one, so running twice makes duplicates.

## Patterns

Patterns are JavaScript regular expressions and match anywhere in the name
unless anchored with `^` and `$`.

| Pattern | Matches |
| --- | --- |
| `^nest_.+_\d{4}-\d{2}-\d{2}\.csv$` | `nest_xxxx_2026-01-31.csv` |
| `^nest_.+_2026-0[1-3]-\d{2}\.csv$` | the same, January to March 2026 only |
| `\.(pdf\|docx)$` | every PDF or Word file |

- **Match folder path too** tests `folder/subfolder/name` instead of the name.
- Google Docs, Sheets, Slides and Drawings have no extension in Drive. They are
  matched, and saved, with their export extension (`Report.docx` or
  `Report.pdf`). Forms, Sites and similar can't be downloaded.

## Limits

- "My Drive", "Shared with me" and search results have no folder ID. Open an
  actual folder.
- Folders are listed through Drive's embeddable folder page
  (`embeddedfolderview`), which Google doesn't document and could change. The
  code that depends on it is in `lib/drive.js`.
- 100 files in one folder is the most that has been tested. For bigger folders,
  compare the file count with Drive.
- Files whose owner has disabled downloading will fail.

For errors, right-click in the DriveGrab window, choose **Inspect**, and look
for `[drivegrab]` in the console.
