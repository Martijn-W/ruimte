// A plain require: the bundle keeps electron external and this is the sandboxed preload of the measurement window.
const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');

/* The same four channels as the app's bridge, and the address of the fake machine. */
contextBridge.exposeInMainWorld('harness', {
    openMachinePorts: (request: unknown) => ipcRenderer.invoke('machine-ports:open', request),
    closeMachinePorts: (id: string) => ipcRenderer.send('machine-ports:close', id),
    machinePortsSend: (message: unknown) => ipcRenderer.send('machine-ports:send', message),
    onMachinePorts: (listener: (message: unknown) => void) => {
        const handler = (_event: unknown, message: unknown): void => listener(message);

        ipcRenderer.on('machine-ports:message', handler);

        return () => {
            ipcRenderer.removeListener('machine-ports:message', handler);
        };
    },
    machineUrl: process.argv.find((arg) => arg.startsWith('--machine='))?.slice('--machine='.length) ?? ''
});
