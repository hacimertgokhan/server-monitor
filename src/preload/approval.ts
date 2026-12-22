import { contextBridge, ipcRenderer } from 'electron'
import type { ApprovalView } from '@shared/mcp'
import type { ApprovalApi } from '@shared/types'

const api: ApprovalApi = {
  list: () => ipcRenderer.invoke('approval:list'),
  answer: (id, choice) => ipcRenderer.send('approval:answer', id, choice),
  onChange: (cb) => {
    const h = (_: unknown, v: ApprovalView[]): void => cb(v)
    ipcRenderer.on('approval:update', h)
    return () => ipcRenderer.removeListener('approval:update', h)
  }
}

contextBridge.exposeInMainWorld('approval', api)
