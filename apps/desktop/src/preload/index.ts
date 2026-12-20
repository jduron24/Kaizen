import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC, type InvokeResult, type KaizenBridge, type KaizenEvent } from '@kaizen/module-sdk';

const bridge: KaizenBridge = {
  async invoke(moduleId, procedure, input) {
    const res = (await ipcRenderer.invoke(IPC.invoke, { moduleId, procedure, input })) as InvokeResult;
    if (!res.ok) throw new Error(res.error);
    return res.data;
  },
  onEvent(handler) {
    const listener = (_e: IpcRendererEvent, event: KaizenEvent) => handler(event);
    ipcRenderer.on(IPC.event, listener);
    return () => {
      ipcRenderer.removeListener(IPC.event, listener);
    };
  },
  platform: process.platform,
};

contextBridge.exposeInMainWorld('kaizen', bridge);
