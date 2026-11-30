/**
 * Ponte entre a tela e o aplicativo desktop. Expõe só uma função: gerar o arquivo para o suporte.
 * A página continua sem acesso ao Node nem ao sistema de arquivos (contextIsolation + sandbox).
 * Fora do app (navegador do celular), `window.vlDesktop` não existe e a tela esconde o botão.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('vlDesktop', {
  createSupportFile: () => ipcRenderer.invoke('support:create'),
});
