// Minimal Dropbox client: PKCE sign-in with a pasted code, token refresh, file download and upload.
// Scoped to an "App folder" app, so every path is relative to Dropbox/Apps/LiftTracker/.
(function () {
  const LS = {
    verifier: "lt.dbx.verifier",
    refresh: "lt.dbx.refresh",
    access: "lt.dbx.access",
    expires: "lt.dbx.expires",
  };

  const b64url = (bytes) =>
    btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  function appKey() {
    return (window.LIFT_CONFIG && window.LIFT_CONFIG.dropboxAppKey) || "";
  }

  async function startAuth() {
    // Reuse a pending verifier so reopening Settings never invalidates a code already copied.
    let verifier = localStorage.getItem(LS.verifier);
    if (!verifier) {
      verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
      localStorage.setItem(LS.verifier, verifier);
    }
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    // No redirect_uri: Dropbox shows the code on screen to copy back into the app. This avoids
    // the iPhone home-screen app losing the redirect to Safari.
    const params = new URLSearchParams({
      client_id: appKey(),
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      token_access_type: "offline",
    });
    return "https://www.dropbox.com/oauth2/authorize?" + params.toString();
  }

  async function tokenRequest(body) {
    const res = await fetch("https://api.dropboxapi.com/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body).toString(),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error_description || json.error || "Dropbox sign-in failed (" + res.status + ")");
    localStorage.setItem(LS.access, json.access_token);
    localStorage.setItem(LS.expires, String(Date.now() + (json.expires_in - 60) * 1000));
    if (json.refresh_token) localStorage.setItem(LS.refresh, json.refresh_token);
    return json.access_token;
  }

  async function finishAuth(code) {
    const verifier = localStorage.getItem(LS.verifier);
    if (!verifier) throw new Error("Start the sign-in again; the first step was not found on this device.");
    await tokenRequest({
      code: code.trim(),
      grant_type: "authorization_code",
      client_id: appKey(),
      code_verifier: verifier,
    });
    localStorage.removeItem(LS.verifier);
  }

  async function accessToken() {
    const tok = localStorage.getItem(LS.access);
    const exp = Number(localStorage.getItem(LS.expires) || 0);
    if (tok && Date.now() < exp) return tok;
    const refresh = localStorage.getItem(LS.refresh);
    if (!refresh) throw new Error("Not connected to Dropbox");
    return tokenRequest({ grant_type: "refresh_token", refresh_token: refresh, client_id: appKey() });
  }

  async function download(path) {
    const res = await fetch("https://content.dropboxapi.com/2/files/download", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (await accessToken()),
        "Dropbox-API-Arg": JSON.stringify({ path }),
      },
    });
    if (res.status === 409) {
      const err = await res.json().catch(() => ({}));
      if (String(err.error_summary || "").startsWith("path/not_found")) return null;
      throw new Error("Dropbox: " + (err.error_summary || "download conflict"));
    }
    if (!res.ok) throw new Error("Dropbox download failed (" + res.status + "): " + (await res.text()).slice(0, 300));
    const meta = JSON.parse(res.headers.get("Dropbox-API-Result") || "{}");
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch (e) { throw new Error(path + " is not valid JSON: " + e.message); }
    return { data, rev: meta.rev };
  }

  // rev given: update only if the file is still at that rev. rev null: create, fail if it exists.
  async function upload(path, obj, rev) {
    const mode = rev ? { ".tag": "update", update: rev } : { ".tag": "add" };
    const res = await fetch("https://content.dropboxapi.com/2/files/upload", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (await accessToken()),
        "Content-Type": "application/octet-stream",
        "Dropbox-API-Arg": JSON.stringify({ path, mode, autorename: false, mute: true }),
      },
      body: JSON.stringify(obj, null, 2) + "\n",
    });
    if (res.status === 409) {
      const err = new Error("conflict");
      err.conflict = true;
      throw err;
    }
    if (!res.ok) throw new Error("Dropbox upload failed (" + res.status + "): " + (await res.text()).slice(0, 300));
    return res.json();
  }

  // Files directly inside a folder; [] when the folder does not exist yet.
  async function listFolder(path) {
    const res = await fetch("https://api.dropboxapi.com/2/files/list_folder", {
      method: "POST",
      headers: { Authorization: "Bearer " + (await accessToken()), "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    if (res.status === 409) {
      const err = await res.json().catch(() => ({}));
      if (String(err.error_summary || "").startsWith("path/not_found")) return [];
      throw new Error("Dropbox: " + (err.error_summary || "list failed"));
    }
    if (!res.ok) throw new Error("Dropbox list failed (" + res.status + "): " + (await res.text()).slice(0, 300));
    const json = await res.json();
    return json.entries.filter((e) => e[".tag"] === "file").map((e) => ({ name: e.name, path: e.path_lower }));
  }

  function disconnect() {
    const tok = localStorage.getItem(LS.access);
    if (tok) {
      fetch("https://api.dropboxapi.com/2/auth/token/revoke", { method: "POST", headers: { Authorization: "Bearer " + tok } }).catch(() => {});
    }
    Object.values(LS).forEach((k) => localStorage.removeItem(k));
  }

  window.DBX = {
    enabled: () => !!appKey(),
    connected: () => !!appKey() && !!localStorage.getItem(LS.refresh),
    startAuth,
    finishAuth,
    download,
    upload,
    listFolder,
    disconnect,
  };
})();
