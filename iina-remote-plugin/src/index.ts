import { getLocalIPv4, getConnectionQr, generateToken } from "./utils";
import { startServer, revokeConnections } from "./server";

const { menu, overlay, core, preferences } = iina;
const keyBinding = "q";
// Saved so a phone stays paired across IINA restarts, until "Reset pairing".
const tokenKey = "pairingToken";
let host = "";
let port = 0;
let isOverlayVisible = false;

const getToken = (): string => preferences.get(tokenKey) || "";

const saveNewToken = async () => {
  preferences.set(tokenKey, await generateToken());
  preferences.sync();
};

const postConnection = () => {
  const token = getToken();
  overlay.postMessage("updateConnection", {
    host,
    port,
    token,
    qr: getConnectionQr({ host, port, token }),
  });
};

const toggleOverlay = () => {
  if (isOverlayVisible) {
    overlay.hide();
    isOverlayVisible = false;
  } else {
    // Another IINA window may have reset the pairing since this one loaded.
    postConnection();
    overlay.show();
    isOverlayVisible = true;
  }
};

const resetPairing = async () => {
  await saveNewToken();
  revokeConnections();
  postConnection();
  core.osd("Remote pairing reset. Scan the new QR code to reconnect.");
};

iina.event.on("iina.window-loaded", async () => {
  host = await getLocalIPv4();
  if (!getToken()) {
    try {
      await saveNewToken();
    } catch (error) {
      core.osd(`IINA Remote couldn't start: ${error}`);
      throw error;
    }
  }
  startServer(getToken, (successPort) => {
    port = successPort;
    overlay.loadFile("./overlay.html");
  });
});

iina.event.on("iina.plugin-overlay-loaded", () => {
  postConnection();
  overlay.postMessage("updateTitle", { title: core.status.title });

  menu.addItem(menu.item("Toggle connection QR", toggleOverlay, { keyBinding }));
  menu.addItem(
    menu.item("Reset pairing", () => {
      resetPairing().catch((error) => core.osd(`Couldn't reset pairing: ${error}`));
    }),
  );

  iina.input.onKeyDown(keyBinding, () => {
    toggleOverlay();
    return true;
  });
});

iina.event.on("iina.window-did-close", () => {
  menu.removeAllItems();
});
