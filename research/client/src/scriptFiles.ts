/**
 * Script files of the backtest panel: reading them from and writing them to the computer the browser runs on.
 *
 * Chromium on https or localhost has the File System Access API: a file is opened through a handle and
 * "Save" writes back to that same file. Everywhere else (Firefox, Safari, or the page served over plain
 * http from another machine) a file is read through a file input and saved as a download.
 */

/** One script open in the panel. */
export interface ScriptFile {
  id: string;
  /** File name, shown on the tab. */
  name: string;
  text: string;
  /** Text of the file when it was last opened or saved; `text` differs from it while there are unsaved changes. */
  saved: string;
}

/** A script read from disk; `handle` is there when the browser can write back to the same file. */
export interface OpenedFile {
  name: string;
  text: string;
  handle?: FileSystemFileHandle;
}

interface PickerType {
  description: string;
  accept: Record<string, string[]>;
}

interface PickerWindow {
  showOpenFilePicker?: (options: { multiple?: boolean; types?: PickerType[] }) => Promise<FileSystemFileHandle[]>;
  showSaveFilePicker?: (options: { suggestedName?: string; types?: PickerType[] }) => Promise<FileSystemFileHandle>;
}

const SCRIPT_TYPES: PickerType[] = [{ description: 'Script text', accept: { 'text/plain': ['.txt'] } }];
const pickers = (): PickerWindow => window as unknown as PickerWindow;
const cancelled = (e: unknown) => e instanceof DOMException && e.name === 'AbortError';

/** True when "Save" can write to the file a script was opened from. */
export const canWriteFiles = () => typeof pickers().showSaveFilePicker === 'function';

export const newScriptId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** Lets the user choose script files. Resolves with an empty list when the dialog is cancelled. */
export async function openScriptFiles(): Promise<OpenedFile[]> {
  const pick = pickers().showOpenFilePicker;
  if (pick) {
    try {
      const handles = await pick({ multiple: true, types: SCRIPT_TYPES });
      return await Promise.all(
        handles.map(async (handle) => {
          const file = await handle.getFile();
          return { name: file.name, text: await file.text(), handle };
        }),
      );
    } catch (e) {
      if (cancelled(e)) return [];
      throw e;
    }
  }

  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.txt,text/plain';
    input.multiple = true;
    input.onchange = () => {
      Promise.all([...(input.files ?? [])].map(async (file) => ({ name: file.name, text: await file.text() }))).then(resolve, reject);
    };
    input.oncancel = () => resolve([]);
    input.click();
  });
}

async function write(handle: FileSystemFileHandle, text: string): Promise<void> {
  const writable = await handle.createWritable();
  await writable.write(text);
  await writable.close();
}

/**
 * Saves a script. With a `handle` the file it was opened from is overwritten. Without one the user chooses
 * where to save it (the new handle and file name come back), or, when the browser cannot do that, the script
 * is downloaded under its name. `saved` is false when the user cancelled the dialog.
 */
export async function saveScriptFile(name: string, text: string, handle?: FileSystemFileHandle): Promise<{ saved: boolean; name: string; handle?: FileSystemFileHandle }> {
  if (handle) {
    await write(handle, text);
    return { saved: true, name, handle };
  }

  const pick = pickers().showSaveFilePicker;
  if (pick) {
    try {
      const chosen = await pick({ suggestedName: name, types: SCRIPT_TYPES });
      await write(chosen, text);
      return { saved: true, name: chosen.name, handle: chosen };
    } catch (e) {
      if (cancelled(e)) return { saved: false, name };
      throw e;
    }
  }

  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
  return { saved: true, name };
}
