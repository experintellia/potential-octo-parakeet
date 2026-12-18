// webxdc for the review emulator. Runs inside each sandboxed member frame, before the app's own code.
// The review page (review.js) plays the chat: it numbers updates, hands them to every member and
// passes realtime data between members that joined the channel.
(() => {
  if (window.webxdc && window.webxdc.__emulator) return;
  const SELF_ADDR = "__SELF_ADDR__", SELF_NAME = "__SELF_NAME__";

  // The frame has an opaque origin, where localStorage and sessionStorage throw. Messengers give apps
  // working storage, so stand in with an in-memory one (it resets on reload; IndexedDB stays unavailable).
  for (const name of ["localStorage", "sessionStorage"]) {
    try { window[name].getItem("x"); continue; } catch { /* replace it */ }
    const m = new Map();
    const store = {
      getItem: (k) => (m.has(String(k)) ? m.get(String(k)) : null),
      setItem: (k, v) => { m.set(String(k), String(v)); },
      removeItem: (k) => { m.delete(String(k)); },
      clear: () => m.clear(),
      key: (i) => [...m.keys()][i] ?? null,
      get length() { return m.size; },
    };
    try { Object.defineProperty(window, name, { value: store, configurable: true }); } catch { /* leave it */ }
  }

  const post = (msg) => parent.postMessage({ __xdcemu: 1, ...msg }, "*");
  let listener = null, lastSerial = 0, replayed = null;
  const channel = {
    listener: null, joined: false,
    setListener(cb) { this.listener = cb; },
    send(data) {
      if (!this.joined) throw new Error("realtime channel was left");
      if (!(data instanceof Uint8Array)) throw new Error("realtime data must be a Uint8Array");
      if (data.length > 128000) throw new Error("realtime data too large");
      post({ type: "rt-send", data: Array.from(data) });
    },
    leave() { this.joined = false; post({ type: "rt-leave" }); },
  };

  window.addEventListener("message", (e) => {
    if (e.source !== parent || !e.data || !e.data.__xdcemu) return;
    const d = e.data;
    if (d.type === "update" && listener && d.update.serial > lastSerial) {
      lastSerial = d.update.serial;
      try { listener(d.update); } catch (err) { console.error(err); }
    } else if (d.type === "replayed" && replayed) {
      replayed(); replayed = null;
    } else if (d.type === "rt-data" && channel.joined && channel.listener) {
      channel.listener(new Uint8Array(d.data));
    }
  });

  window.webxdc = {
    __emulator: true,
    selfAddr: SELF_ADDR,
    selfName: SELF_NAME,
    sendUpdateInterval: 1000,
    sendUpdateMaxSize: 128000,
    setUpdateListener(cb, serial = 0) {
      listener = cb; lastSerial = serial;
      const p = new Promise((r) => { replayed = r; });
      post({ type: "listen", serial });
      return p;
    },
    sendUpdate(update, description) {
      let copy;
      try { copy = JSON.parse(JSON.stringify(update)); } catch { throw new Error("update must be JSON"); }
      post({ type: "send-update", update: copy, description: description || "" });
    },
    getAllUpdates() { return Promise.resolve([]); },
    joinRealtimeChannel() {
      if (channel.joined) throw new Error("already joined");
      channel.joined = true;
      post({ type: "rt-join" });
      return channel;
    },
    sendToChat(message) {
      const file = message && message.file;
      post({ type: "send-to-chat", text: message && message.text, file: file ? { name: file.name, type: file.type || "" } : null });
      return Promise.resolve();
    },
    importFiles(filter) { post({ type: "import-files", filter: filter || {} }); return Promise.resolve([]); },
  };
  window.addEventListener("error", (e) => post({ type: "error", text: String(e.message || e) }));
})();
