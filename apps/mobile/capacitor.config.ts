// U-21: only bundled code can reach the native plugins; Hubs are network peers.
const config = {
  appId: "dev.bokybot.app",
  appName: "BokyBot",
  webDir: "dist",
  android: {
    // The Hub is reached over https/wss only; the app never needs cleartext.
    allowMixedContent: false,
    webContentsDebuggingEnabled: false,
  },
  server: {
    androidScheme: "https",
  },
};

export default config;
