const { contextBridge } = require("electron");

contextBridge.exposeInMainWorld("oposTestDesktop", true);
