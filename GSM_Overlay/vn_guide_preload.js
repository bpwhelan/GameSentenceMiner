const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('vnGuide', {
  onState: callback => ipcRenderer.on('vn-guide-state', (_event, state) => callback(state)),
  command: (action, value) => {
    if (['next', 'back', 'hide', 'drag-move', 'drag-end'].includes(action)) {
      void ipcRenderer.invoke('vn-guide-command', value === undefined ? { action } : { action, value });
    }
  },
});
