/** Versão do sistema, gravada no build a partir do package.json da raiz (vite.config.ts). */
declare const __APP_VERSION__: string;

interface Window {
  /** Só existe dentro do app desktop (apps/desktop/src/preload.cjs). */
  vlDesktop?: {
    createSupportFile: () => Promise<{ fileName: string }>;
  };
}
