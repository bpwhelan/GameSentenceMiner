const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('vnGuide', {
  onState: callback => ipcRenderer.on('vn-guide-state', (_event, state) => callback(state)),
  onPointer: callback => ipcRenderer.on('vn-guide-pointer', (_event, point) => callback(point)),
  onLocaleChanged: callback => ipcRenderer.on('settings.localeChanged', (_event, locale) => callback(locale)),
  getLocale: () => ipcRenderer.invoke('settings.getLocale'),
  command: (action, value) => {
    if (['next', 'back', 'hide', 'drag-move', 'drag-end', 'hover-controls'].includes(action)) {
      void ipcRenderer.invoke('vn-guide-command', value === undefined ? { action } : { action, value });
    }
  },
});
