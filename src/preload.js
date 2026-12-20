'use strict'
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('cu', {
  get: () => ipcRenderer.invoke('usage:get'),
  refresh: (force) => ipcRenderer.invoke('usage:refresh', !!force),
  onUpdate: (cb) => ipcRenderer.on('usage:update', (_e, s) => cb(s)),
  onPinned: (cb) => ipcRenderer.on('usage:pinned', (_e, p) => cb(p)),
  setHeight: (h) => ipcRenderer.send('win:height', h),
  hide: () => ipcRenderer.send('win:hide'),
  pin: (p) => ipcRenderer.send('win:pin', !!p),
  openUsagePage: () => ipcRenderer.send('open:usage-page')
})

contextBridge.exposeInMainWorld('cuDetails', {
  open: (tab) => ipcRenderer.send('details:open', tab || null),
  close: () => ipcRenderer.send('details:close'),
  onTab: (cb) => ipcRenderer.on('details:tab', (_e, t) => cb(t))
})

// Learnings: everything that changes a file is an explicit call from a click.
contextBridge.exposeInMainWorld('learn', {
  get: () => ipcRenderer.invoke('learnings:get'),
  run: () => ipcRenderer.invoke('learnings:run'),
  seen: (ids) => ipcRenderer.invoke('learnings:seen', ids),
  preview: (id, which) => ipcRenderer.invoke('learnings:preview', id, which),
  apply: (id, which) => ipcRenderer.invoke('learnings:apply', id, which),
  undo: (id) => ipcRenderer.invoke('learnings:undo', id),
  dismiss: (id, dismissed) => ipcRenderer.invoke('learnings:dismiss', id, dismissed),
  explain: (id) => ipcRenderer.invoke('learnings:explain', id),
  copy: (text) => ipcRenderer.invoke('clipboard:copy', text),
  onUpdate: (cb) => ipcRenderer.on('learnings:update', (_e, v) => cb(v))
})
