import { contextBridge, ipcRenderer } from 'electron'

/** The capture page's only way out: commands come in, encoded pictures and sound go to the main process. */
contextBridge.exposeInMainWorld('capture', {
  onCommand: (run: (command: unknown) => void) => ipcRenderer.on('capture:command', (_event, command: unknown) => run(command)),
  ready: () => ipcRenderer.send('capture:ready'),
  picture: (key: boolean, ageMs: number, data: Uint8Array) => ipcRenderer.send('capture:picture', key, ageMs, data),
  sound: (data: Uint8Array) => ipcRenderer.send('capture:sound', data),
  format: (codec: string, width: number, height: number) => ipcRenderer.send('capture:format', codec, width, height),
  failed: (message: string) => ipcRenderer.send('capture:failed', message),
  note: (message: string) => ipcRenderer.send('capture:note', message),
})
