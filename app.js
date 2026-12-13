/* Kodi Music is a same-origin JSON-RPC client. IndexedDB stores metadata and image blobs only. */
(() => {
  "use strict";

  const DB_NAME = "kodi-music-client";
  const DB_VERSION = 1;
  const PAGE_SIZE = 80;
  const ROW_HEIGHT = 64;
  const FALLBACK_COVER = "icon.svg";
  const state = {
    config: null,
    view: "artists",
    data: { artists: [], albums: [], songs: [], playlists: [] },
    search: "",
    filteredSongs: [],
    displayAlbums: [],
    queue: [],
    queueIndex: -1,
    current: null,
    currentAlbum: null,
    folderPath: "sources://music/",
    folderHistory: [],
    renderToken: 0,
    coverUrls: new Map(),
    seekDragging: false
  };

  const $ = selector => document.querySelector(selector);
  const elements = {
    content: $("#content"),
    title: $("#page-title"),
    status: $("#status"),
    search: $("#global-search"),
    clearSearch: $("#clear-search"),
    audio: $("#audio"),
    miniCover: $("#mini-cover"),
    miniTitle: $("#mini-title"),
    miniSubtitle: $("#mini-subtitle"),
    miniPlay: $("#mini-play"),
    miniDetails: $("#mini-details"),
    player: $("#player-screen"),
    playerCover: $("#player-cover"),
    playerTitle: $("#player-title"),
    playerSubtitle: $("#player-subtitle"),
    playerAlbum: $("#player-album"),
    fullPlay: $("#full-play"),
    playerMessage: $("#player-message"),
    seek: $("#seek"),
    elapsed: $("#elapsed"),
    remaining: $("#remaining"),
    dialog: $("#settings-dialog"),
    form: $("#settings-form")
  };

  let dbPromise;
  let searchTimer;

  function setStatus(message, isError) {
    elements.status.textContent = message || "";
    elements.status.classList.toggle("error", Boolean(isError));
  }

  function openDatabase() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("metadata")) db.createObjectStore("metadata");
        if (!db.objectStoreNames.contains("covers")) db.createObjectStore("covers");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("IndexedDB konnte nicht geöffnet werden."));
    });
    return dbPromise;
  }

  async function dbGet(storeName, key) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const request = db.transaction(storeName, "readonly").objectStore(storeName).get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("Cache konnte nicht gelesen werden."));
    });
  }

  async function dbPut(storeName, key, value) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, "readwrite");
      transaction.objectStore(storeName).put(value, key);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error("Cache konnte nicht gespeichert werden."));
      transaction.onabort = () => reject(transaction.error || new Error("Cache-Speicherung wurde abgebrochen."));
    });
  }

  async function dbClear(storeName) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, "readwrite");
      transaction.objectStore(storeName).clear();
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error("Cache konnte nicht geleert werden."));
    });
  }

  function loadConfig() {
    try {
      const raw = localStorage.getItem("kodi-music-config");
      if (!raw) return null;
      const config = JSON.parse(raw);
      if (!config || typeof config.host !== "string" || !config.host.trim()) return null;
      return config;
    } catch (error) {
      console.error("Kodi-Einstellungen konnten nicht gelesen werden.", error);
      return null;
    }
  }

  function saveConfig(formData) {
    const host = String(formData.get("host") || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    const port = Number(formData.get("port"));
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Bitte eine gültige Serveradresse und einen Port zwischen 1 und 65535 eingeben.");
    }
    state.config = {
      host,
      port,
      username: String(formData.get("username") || ""),
      password: String(formData.get("password") || "")
    };
    localStorage.setItem("kodi-music-config", JSON.stringify(state.config));
  }

  function baseUrl() {
    if (!state.config) throw new Error("Kodi-Server ist noch nicht eingerichtet.");
    return `http://${state.config.host}:${state.config.port}`;
  }

  function authHeaders(targetUrl) {
    if (!state.config || !state.config.username) return {};
    if (targetUrl && new URL(targetUrl, baseUrl()).origin !== new URL(baseUrl()).origin) return {};
    return { Authorization: `Basic ${btoa(unescape(encodeURIComponent(`${state.config.username}:${state.config.password}`)))}` };
  }

  async function rpc(method, params) {
    let response;
    try {
      response = await fetch(`${baseUrl()}/jsonrpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params || {} })
      });
    } catch (error) {
      const kodiOrigin = new URL(baseUrl()).origin;
      const pageOrigin = window.location.origin;
      const browserHint = pageOrigin !== kodiOrigin
        ? ` Die App läuft unter ${pageOrigin}, Kodi aber unter ${kodiOrigin}. Das ist Cross-Origin; der Browser benötigt dafür CORS-Freigaben von Kodi. Am einfachsten die App-Dateien direkt vom Kodi-Webserver öffnen (http://${state.config.host}:${state.config.port}/).`
        : "";
      throw new Error(`Kodi-Anfrage fehlgeschlagen (${error.message}). Prüfe WLAN, Adresse, Port und Kodi-Webserver.${browserHint}`);
    }
    if (!response.ok) {
      if (response.status === 401) throw new Error("Kodi hat die Anmeldung abgelehnt. Bitte Zugangsdaten prüfen.");
      throw new Error(`Kodi antwortet mit HTTP ${response.status}.`);
    }
    const result = await response.json();
    if (result.error) throw new Error(result.error.message || `Kodi-Fehler ${result.error.code}`);
    return result.result;
  }

  async function getAll(method, resultKey, properties, extraParams) {
    const rows = [];
    let start = 0;
    let total = Infinity;
    while (start < total) {
      const result = await rpc(method, {
        properties,
        limits: { start, end: start + 999 },
        ...(extraParams || {})
      });
      const page = result[resultKey] || [];
      rows.push(...page);
      const limits = result.limits || {};
      total = Number.isFinite(limits.total) ? limits.total : start + page.length;
      if (!page.length) break;
      start += page.length;
    }
    return rows;
  }

  async function storeAndAssign(key, value) {
    await dbPut("metadata", key, value);
    state.data[key] = value;
  }

  async function loadCachedLibrary() {
    const keys = ["artists", "albums", "songs", "playlists"];
    const values = await Promise.all(keys.map(key => dbGet("metadata", key)));
    keys.forEach((key, index) => {
      if (Array.isArray(values[index])) state.data[key] = values[index];
    });
    if (state.data.songs.length) prepareSearchIndex();
    render();
    return keys.some(key => state.data[key].length);
  }

  async function refreshLibrary() {
    if (!state.config) throw new Error("Trage zuerst die Kodi-Serverdaten ein.");
    setStatus("Bibliothek wird von Kodi geladen …");
    $("#refresh-library").disabled = true;
    try {
      const [artists, albums, songs, playlists] = await Promise.all([
        getAll("AudioLibrary.GetArtists", "artists", ["artist", "thumbnail", "description"]),
        getAll("AudioLibrary.GetAlbums", "albums", ["title", "artist", "artistid", "thumbnail", "year", "genre", "albumid"]),
        getAll("AudioLibrary.GetSongs", "songs", ["title", "artist", "album", "albumid", "artistid", "thumbnail", "file", "duration", "track", "year"]),
        rpc("Files.GetDirectory", { directory: "special://profile/playlists/music/", media: "music" })
          .then(result => result.files || [])
      ]);
      songs.sort((a, b) => artistName(a).localeCompare(artistName(b)) || songTitle(a).localeCompare(songTitle(b)));
      albums.sort((a, b) => text(a.title).localeCompare(text(b.title)));
      artists.sort((a, b) => artistName(a).localeCompare(artistName(b)));
      await Promise.all([
        storeAndAssign("artists", artists),
        storeAndAssign("albums", albums),
        storeAndAssign("songs", songs),
        storeAndAssign("playlists", playlists)
      ]);
      prepareSearchIndex();
      render();
      $("#cache-status").textContent = `Aktualisiert: ${artists.length} Künstler, ${albums.length} Alben, ${songs.length} Titel.`;
      setStatus("Bibliothek erfolgreich aktualisiert.");
    } finally {
      $("#refresh-library").disabled = false;
    }
  }

  function text(value) { return value == null ? "" : String(value); }
  function artistName(item) {
    const artist = item && item.artist;
    return Array.isArray(artist) ? artist.join(", ") : text(artist);
  }
  function songTitle(song) { return text(song.title || song.label || "Unbekannter Titel"); }
  function albumName(item) { return text(item.album || item.title || "Unbekanntes Album"); }
  function coverKey(path) { return `cover:${path}`; }

  function authenticatedUrl(url) {
    if (!state.config || !state.config.username) return url;
    const parsed = new URL(url, baseUrl());
    if (parsed.origin !== new URL(baseUrl()).origin) return url;
    parsed.username = state.config.username;
    parsed.password = state.config.password;
    return parsed.href;
  }

  function kodiImageUrl(image) {
    if (!image) return FALLBACK_COVER;
    const value = text(image);
    if (value.startsWith("http://") || value.startsWith("https://")) return authenticatedUrl(value);
    const encoded = encodeURIComponent(value);
    return authenticatedUrl(`${baseUrl()}/image/${encoded}`);
  }

  async function imageSource(image) {
    if (!image) return FALLBACK_COVER;
    const key = coverKey(image);
    if (state.coverUrls.has(key)) return state.coverUrls.get(key);
    const cached = await dbGet("covers", key);
    if (cached instanceof Blob) {
      const objectUrl = URL.createObjectURL(cached);
      state.coverUrls.set(key, objectUrl);
      return objectUrl;
    }
    const url = kodiImageUrl(image);
    try {
      const response = await fetch(url, { headers: authHeaders(url) });
      if (!response.ok) throw new Error(`Cover-Download fehlgeschlagen (HTTP ${response.status}).`);
      const blob = await response.blob();
      await dbPut("covers", key, blob);
      const objectUrl = URL.createObjectURL(blob);
      state.coverUrls.set(key, objectUrl);
      return objectUrl;
    } catch (error) {
      console.warn("Albumcover konnte nicht geladen werden.", error);
      return FALLBACK_COVER;
    }
  }

  function setCover(img, path) {
    img.src = FALLBACK_COVER;
    if (!path) return;
    imageSource(path).then(url => {
      if (url !== FALLBACK_COVER) img.src = url;
    }).catch(error => console.warn("Cover-Cache ist nicht verfügbar.", error));
  }

  function escapeHtml(value) {
    return text(value).replace(/[&<>"']/g, char => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    })[char]);
  }

  function setView(view) {
    state.view = view;
    state.currentAlbum = null;
    state.displayAlbums = [];
    state.folderHistory = [];
    elements.search.value = "";
    state.search = "";
    elements.clearSearch.hidden = true;
    document.querySelectorAll(".nav-item").forEach(button => button.classList.toggle("active", button.dataset.view === view));
    render();
  }

  function updateTitle(title) { elements.title.textContent = title; }

  function render() {
    if (state.search.trim()) {
      updateTitle("Suche");
      renderSearch();
      return;
    }
    if (state.currentAlbum) {
      updateTitle(state.currentAlbum.title);
      renderAlbumTracks(state.currentAlbum);
      return;
    }
    const titles = { artists: "Künstler", albums: "Alben", songs: "Titel", playlists: "Playlisten", folders: "Ordner" };
    updateTitle(titles[state.view] || "Kodi Music");
    if (state.view === "artists") renderArtists();
    else if (state.view === "albums") renderAlbums(state.data.albums);
    else if (state.view === "songs") renderSongs(state.data.songs);
    else if (state.view === "playlists") renderPlaylists();
    else if (state.view === "folders") renderFolders();
  }

  function sectionHeading(title, count) {
    return `<div class="section-heading"><h2>${escapeHtml(title)}</h2><span>${count.toLocaleString("de-DE")}</span></div>`;
  }

  function renderArtists() {
    const artists = state.data.artists;
    if (!artists.length) return emptyContent("Noch keine Künstler geladen. Öffne die Einstellungen und aktualisiere die Datenbank.");
    elements.content.innerHTML = `${sectionHeading("Alle Künstler", artists.length)}<div class="grid">${artists.map((artist, index) => `
      <button class="card" data-action="artist" data-index="${index}">
        <img data-cover="${escapeHtml(artist.thumbnail || "")}" src="${FALLBACK_COVER}" alt="" loading="lazy">
        <span class="card-title">${escapeHtml(artistName(artist) || "Unbekannter Künstler")}</span>
        <span class="card-subtitle">${escapeHtml(artist.album || "")}</span>
      </button>`).join("")}</div>`;
    hydrateCovers(elements.content);
  }

  function renderAlbums(albums) {
    state.displayAlbums = albums;
    if (!albums.length) return emptyContent("Keine Alben gefunden.");
    elements.content.innerHTML = `${sectionHeading(state.currentAlbum ? "Titel" : "Alle Alben", albums.length)}<div class="grid">${albums.map((album, index) => `
      <button class="card" data-action="album" data-index="${index}">
        <img data-cover="${escapeHtml(album.thumbnail || "")}" src="${FALLBACK_COVER}" alt="" loading="lazy">
        <span class="card-title">${escapeHtml(album.title || "Unbekanntes Album")}</span>
        <span class="card-subtitle">${escapeHtml(artistName(album) || text(album.year))}</span>
      </button>`).join("")}</div>`;
    hydrateCovers(elements.content);
  }

  function renderAlbumTracks(album) {
    const tracks = state.data.songs.filter(song => Number(song.albumid) === Number(album.albumid));
    renderTrackList(tracks, `Alben · ${album.title}`, true);
  }

  function renderSongs(songs) {
    if (!songs.length) return emptyContent("Noch keine Titel geladen. Öffne die Einstellungen und aktualisiere die Datenbank.");
    const token = ++state.renderToken;
    elements.content.innerHTML = `${sectionHeading("Alle Titel", songs.length)}<div class="virtual-list" id="song-list"></div>`;
    createVirtualList($("#song-list"), songs, token);
  }

  function renderTrackList(songs, heading, showBack) {
    const token = ++state.renderToken;
    if (!songs.length) return emptyContent("Für dieses Album wurden keine Titel gefunden.");
    elements.content.innerHTML = `${showBack ? '<button class="back-button" data-action="back-albums">‹ Zurück zu Alben</button>' : ""}${sectionHeading(heading, songs.length)}<div class="virtual-list" id="song-list"></div>`;
    createVirtualList($("#song-list"), songs, token);
  }

  function createVirtualList(container, songs, token) {
    if (!container) return;
    const draw = () => {
      if (token !== state.renderToken || !container.isConnected) return;
      const top = container.scrollTop;
      const height = container.clientHeight || 560;
      const start = Math.max(0, Math.floor(top / ROW_HEIGHT) - 5);
      const end = Math.min(songs.length, Math.ceil((top + height) / ROW_HEIGHT) + 6);
      const visible = songs.slice(start, end);
      container.innerHTML = `<div style="height:${start * ROW_HEIGHT}px"></div><div class="track-list">${visible.map((song, offset) => trackMarkup(song, start + offset)).join("")}</div><div style="height:${Math.max(0, songs.length - end) * ROW_HEIGHT}px"></div>`;
      visible.forEach((song, offset) => {
        const image = container.querySelector(`[data-cover-index="${start + offset}"]`);
        if (image) setCover(image, song.thumbnail);
      });
    };
    container.style.height = "min(64vh, 650px)";
    container.style.overflowY = "auto";
    container.addEventListener("scroll", draw, { passive: true });
    draw();
  }

  function trackMarkup(song, index) {
    return `<button class="track-row" data-action="play-track" data-index="${index}">
      <span class="track-number">${Number(song.track) || index + 1}</span>
      <img class="track-thumb" data-cover="${escapeHtml(song.thumbnail || "")}" data-cover-index="${index}" src="${FALLBACK_COVER}" alt="" loading="lazy">
      <span class="track-copy"><strong>${escapeHtml(songTitle(song))}</strong><span>${escapeHtml(artistName(song))} · ${escapeHtml(albumName(song))}</span></span>
      <span class="track-duration">${formatTime(song.duration)}</span>
    </button>`;
  }

  function renderPlaylists() {
    const playlists = state.data.playlists;
    if (!playlists.length) return emptyContent("Keine Kodi-Musikplaylisten gefunden. Lege Playlisten in Kodi unter Musik an.");
    elements.content.innerHTML = `${sectionHeading("Musik-Playlisten", playlists.length)}<div class="track-list">${playlists.map((item, index) => `
      <button class="track-row" data-action="playlist" data-index="${index}">
        <span class="track-number">☷</span><span class="track-copy"><strong>${escapeHtml(item.label || item.file)}</strong><span>Kodi-Playlist</span></span><span>›</span>
      </button>`).join("")}</div>`;
  }

  async function renderFolders() {
    const token = ++state.renderToken;
    const path = state.folderPath;
    const back = state.folderHistory.length ? '<button class="back-button" data-action="folder-up">‹ Übergeordnet</button>' : "";
    elements.content.innerHTML = `${back}${sectionHeading("Musikordner", 0)}<p class="empty-state">Ordner werden geladen …</p>`;
    try {
      const result = await rpc("Files.GetDirectory", { directory: path, media: "music", properties: ["title", "artist", "album", "thumbnail", "duration"] });
      if (token !== state.renderToken) return;
      const entries = result.files || [];
      const folders = entries.filter(entry => entry.filetype === "directory");
      const songs = entries.filter(entry => entry.filetype !== "directory");
      elements.content.innerHTML = `${back}${sectionHeading(path, entries.length)}<div class="track-list">${folders.map((folder, index) => `
        <button class="track-row" data-action="folder" data-index="${index}"><span class="track-number">▤</span><span class="track-copy"><strong>${escapeHtml(folder.label)}</strong><span>Ordner</span></span><span>›</span></button>`).join("")}
        ${songs.map((song, index) => trackMarkup(song, index)).join("")}</div>`;
      elements.content.querySelectorAll("[data-action='folder']").forEach((button, index) => {
        button.addEventListener("click", () => {
          state.folderHistory.push(path);
          state.folderPath = folders[index].file;
          render();
        });
      });
      elements.content.querySelectorAll("[data-action='play-track']").forEach((button, index) => {
        button.addEventListener("click", event => {
          event.stopPropagation();
          playTrack(songs, index);
        });
      });
      hydrateCovers(elements.content);
    } catch (error) {
      if (token === state.renderToken) emptyContent(error.message, true);
    }
  }

  function prepareSearchIndex() {
    state.filteredSongs = state.data.songs;
  }

  function renderSearch() {
    const query = state.search.trim().toLocaleLowerCase();
    if (!query) return render();
    const artists = state.data.artists.filter(item => artistName(item).toLocaleLowerCase().includes(query)).slice(0, 30);
    const albums = state.data.albums.filter(item => `${item.title || ""} ${artistName(item)}`.toLocaleLowerCase().includes(query)).slice(0, 40);
    const songs = state.data.songs.filter(item => `${songTitle(item)} ${artistName(item)} ${albumName(item)}`.toLocaleLowerCase().includes(query)).slice(0, 200);
    let html = "";
    if (artists.length) html += `<h2 class="search-heading">Künstler</h2><div class="grid">${artists.map((item, index) => `<button class="card" data-action="search-artist" data-index="${index}"><img data-cover="${escapeHtml(item.thumbnail || "")}" src="${FALLBACK_COVER}" alt="" loading="lazy"><span class="card-title">${escapeHtml(artistName(item))}</span></button>`).join("")}</div>`;
    if (albums.length) html += `<h2 class="search-heading">Alben</h2><div class="grid">${albums.map((item, index) => `<button class="card" data-action="search-album" data-index="${index}"><img data-cover="${escapeHtml(item.thumbnail || "")}" src="${FALLBACK_COVER}" alt="" loading="lazy"><span class="card-title">${escapeHtml(item.title)}</span><span class="card-subtitle">${escapeHtml(artistName(item))}</span></button>`).join("")}</div>`;
    if (songs.length) html += `<h2 class="search-heading">Titel (${songs.length}${songs.length === 200 ? "+" : ""})</h2><div class="track-list">${songs.map((song, index) => trackMarkup(song, index)).join("")}</div>`;
    if (!html) html = '<p class="empty-state">Keine Treffer in der lokalen Musikbibliothek.</p>';
    elements.content.innerHTML = html;
    hydrateCovers(elements.content);
    elements.content.querySelectorAll("[data-action='play-track']").forEach((button, index) => button.addEventListener("click", () => playTrack(songs, index)));
  }

  function hydrateCovers(root) {
    root.querySelectorAll("img[data-cover]").forEach(img => setCover(img, img.dataset.cover));
  }

  function emptyContent(message, isError) {
    elements.content.innerHTML = `<p class="empty-state">${escapeHtml(message)}</p>`;
    if (isError) setStatus(message, true);
  }

  function formatTime(seconds) {
    const value = Math.max(0, Math.floor(Number(seconds) || 0));
    return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
  }

  function playTrack(queue, index) {
    if (!queue.length || index < 0 || index >= queue.length) return;
    state.queue = queue;
    state.queueIndex = index;
    playCurrent();
  }

  async function streamUrl(song) {
    if (!song.file) throw new Error("Kodi hat für diesen Titel keinen Dateipfad geliefert.");
    const result = await rpc("Files.PrepareDownload", { path: song.file });
    const path = result.path;
    if (!path) throw new Error("Kodi hat keine Stream-Adresse zurückgegeben.");
    return preparedPathUrl(path);
  }

  function preparedPathUrl(path) {
    let url;
    if (/^https?:\/\//i.test(path)) url = path;
    else if (path.startsWith("/")) url = `${baseUrl()}${path}`;
    else if (path.startsWith("vfs/")) url = `${baseUrl()}/${path}`;
    else url = `${baseUrl()}/vfs/${path.split("/").map(encodeURIComponent).join("/")}`;
    return authenticatedUrl(url);
  }

  function normalizeFilePath(path) {
    try { return decodeURIComponent(text(path)).replace(/\\/g, "/").replace(/\/+$/, "").toLocaleLowerCase(); }
    catch (error) { return text(path).replace(/\\/g, "/").replace(/\/+$/, "").toLocaleLowerCase(); }
  }

  async function playPlaylist(playlist) {
    const prepared = await rpc("Files.PrepareDownload", { path: playlist.file });
    if (!prepared.path) throw new Error("Kodi hat keinen Downloadpfad für die Playlist zurückgegeben.");
    const url = preparedPathUrl(prepared.path);
    const response = await fetch(url, { headers: authHeaders(url) });
    if (!response.ok) throw new Error(`Playlist konnte nicht geladen werden (HTTP ${response.status}).`);
    const contents = await response.text();
    const entries = contents.split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line && !line.startsWith("#") && !/^\[playlist\]/i.test(line))
      .map(line => line.replace(/^File\d+=(.*)$/i, "$1").trim());
    const library = state.data.songs;
    const resolved = entries.map(entry => {
      const target = normalizeFilePath(entry);
      const exact = library.find(song => normalizeFilePath(song.file) === target);
      if (exact) return exact;
      const suffixMatches = library.filter(song => {
        const file = normalizeFilePath(song.file);
        return file.endsWith(`/${target}`) || target.endsWith(`/${file}`);
      });
      return suffixMatches.length === 1 ? suffixMatches[0] : null;
    }).filter(Boolean);
    if (!resolved.length) throw new Error("In der Playlist wurden keine Titel aus der geladenen Kodi-Bibliothek erkannt.");
    playTrack(resolved, 0);
  }

  async function playCurrent() {
    const song = state.queue[state.queueIndex];
    if (!song) return;
    state.current = song;
    elements.playerMessage.textContent = "";
    updatePlayer(song);
    try {
      elements.audio.src = await streamUrl(song);
      await elements.audio.play();
    } catch (error) {
      elements.playerMessage.textContent = error.message || "Wiedergabe konnte nicht gestartet werden.";
      setStatus(error.message || "Wiedergabe fehlgeschlagen.", true);
    }
  }

  function updatePlayer(song) {
    const title = songTitle(song);
    const artist = artistName(song) || "Unbekannter Künstler";
    const album = albumName(song);
    elements.miniTitle.textContent = title;
    elements.miniSubtitle.textContent = artist;
    elements.playerTitle.textContent = title;
    elements.playerSubtitle.textContent = artist;
    elements.playerAlbum.textContent = album;
    setCover(elements.miniCover, song.thumbnail);
    setCover(elements.playerCover, song.thumbnail);
    if ("mediaSession" in navigator) {
      const artwork = song.thumbnail ? [{ src: kodiImageUrl(song.thumbnail), sizes: "512x512", type: "image/jpeg" }] : [];
      navigator.mediaSession.metadata = new MediaMetadata({ title, artist, album, artwork });
      navigator.mediaSession.setActionHandler("play", () => elements.audio.play());
      navigator.mediaSession.setActionHandler("pause", () => elements.audio.pause());
      navigator.mediaSession.setActionHandler("previoustrack", previousTrack);
      navigator.mediaSession.setActionHandler("nexttrack", nextTrack);
      navigator.mediaSession.setActionHandler("seekto", details => {
        if (Number.isFinite(details.seekTime)) elements.audio.currentTime = details.seekTime;
      });
    }
  }

  function previousTrack() {
    if (elements.audio.currentTime > 3) {
      elements.audio.currentTime = 0;
      return;
    }
    if (state.queueIndex > 0) {
      state.queueIndex -= 1;
      playCurrent();
    }
  }

  function nextTrack() {
    if (state.queueIndex + 1 < state.queue.length) {
      state.queueIndex += 1;
      playCurrent();
    }
  }

  function updatePlayButtons() {
    const paused = elements.audio.paused;
    elements.miniPlay.textContent = paused ? "▶" : "Ⅱ";
    elements.fullPlay.textContent = paused ? "▶" : "Ⅱ";
    elements.miniPlay.setAttribute("aria-label", paused ? "Wiedergabe starten" : "Wiedergabe pausieren");
    elements.fullPlay.setAttribute("aria-label", paused ? "Wiedergabe starten" : "Wiedergabe pausieren");
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = paused ? "paused" : "playing";
  }

  function togglePlayback() {
    if (!state.current && state.data.songs.length) {
      playTrack(state.data.songs, 0);
    } else if (elements.audio.paused) {
      elements.audio.play().catch(error => {
        elements.playerMessage.textContent = error.message;
      });
    } else {
      elements.audio.pause();
    }
  }

  function openSettings() {
    const config = state.config || { host: "", port: 8080, username: "", password: "" };
    Object.keys(config).forEach(key => {
      if (elements.form.elements[key]) elements.form.elements[key].value = config[key];
    });
    if (typeof elements.dialog.showModal === "function") elements.dialog.showModal();
    else elements.dialog.setAttribute("open", "");
  }

  document.querySelectorAll(".nav-item").forEach(button => button.addEventListener("click", () => setView(button.dataset.view)));
  $("#settings-open").addEventListener("click", openSettings);
  $("#settings-close").addEventListener("click", () => elements.dialog.close());
  elements.form.addEventListener("submit", event => {
    event.preventDefault();
    try {
      saveConfig(new FormData(elements.form));
      elements.dialog.close();
      setStatus("Kodi-Verbindung gespeichert. Bibliothek kann geladen werden.");
      if (!state.data.songs.length) refreshLibrary().catch(error => setStatus(error.message, true));
    } catch (error) {
      $("#cache-status").textContent = error.message;
    }
  });
  $("#refresh-library").addEventListener("click", () => refreshLibrary().catch(error => {
    $("#cache-status").textContent = error.message;
    setStatus(error.message, true);
  }));
  elements.search.addEventListener("input", () => {
    state.search = elements.search.value;
    elements.clearSearch.hidden = !state.search;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(render, 100);
  });
  elements.clearSearch.addEventListener("click", () => {
    elements.search.value = "";
    state.search = "";
    elements.clearSearch.hidden = true;
    render();
    elements.search.focus();
  });
  elements.content.addEventListener("click", event => {
    const button = event.target.closest("[data-action]");
    if (!button) return;
    const index = Number(button.dataset.index);
    const action = button.dataset.action;
    if (action === "artist") {
      const artist = state.data.artists[index];
      const artistAlbums = state.data.albums.filter(album => Number(album.artistid) === Number(artist.artistid) || artistName(album) === artistName(artist));
      state.currentAlbum = null;
      renderAlbums(artistAlbums);
      updateTitle(artistName(artist));
    } else if (action === "album") {
      state.currentAlbum = state.displayAlbums[index];
      render();
    } else if (action === "back-albums") {
      state.currentAlbum = null;
      renderAlbums(state.displayAlbums.length ? state.displayAlbums : state.data.albums);
    } else if (action === "play-track") {
      const list = state.search ? state.data.songs.filter(song => `${songTitle(song)} ${artistName(song)} ${albumName(song)}`.toLocaleLowerCase().includes(state.search.toLocaleLowerCase())).slice(0, 200) :
        state.currentAlbum ? state.data.songs.filter(song => Number(song.albumid) === Number(state.currentAlbum.albumid)) : state.data.songs;
      playTrack(list, index);
    } else if (action === "search-artist") {
      const artist = state.data.artists.filter(item => artistName(item).toLocaleLowerCase().includes(state.search.toLocaleLowerCase())).slice(0, 30)[index];
      const albums = state.data.albums.filter(album => artistName(album) === artistName(artist));
      state.search = "";
      elements.search.value = "";
      elements.clearSearch.hidden = true;
      renderAlbums(albums);
      updateTitle(artistName(artist));
    } else if (action === "search-album") {
      state.currentAlbum = state.data.albums.filter(item => `${item.title || ""} ${artistName(item)}`.toLocaleLowerCase().includes(state.search.toLocaleLowerCase())).slice(0, 40)[index];
      state.search = "";
      elements.search.value = "";
      render();
    } else if (action === "folder-up") {
      state.folderPath = state.folderHistory.pop() || "sources://music/";
      render();
    } else if (action === "playlist") {
      const playlist = state.data.playlists[index];
      playPlaylist(playlist).catch(error => setStatus(`Playlist konnte nicht gestartet werden: ${error.message}`, true));
    }
  });

  elements.miniPlay.addEventListener("click", togglePlayback);
  elements.fullPlay.addEventListener("click", togglePlayback);
  elements.miniDetails.addEventListener("click", () => { elements.player.hidden = false; });
  $("#player-close").addEventListener("click", () => { elements.player.hidden = true; });
  $("#previous").addEventListener("click", previousTrack);
  $("#next").addEventListener("click", nextTrack);
  elements.audio.addEventListener("play", updatePlayButtons);
  elements.audio.addEventListener("pause", updatePlayButtons);
  elements.audio.addEventListener("ended", nextTrack);
  elements.audio.addEventListener("timeupdate", () => {
    const duration = Number.isFinite(elements.audio.duration) ? elements.audio.duration : 0;
    if (!state.seekDragging) elements.seek.value = duration ? String(Math.round(elements.audio.currentTime / duration * 1000)) : "0";
    elements.elapsed.textContent = formatTime(elements.audio.currentTime);
    elements.remaining.textContent = `-${formatTime(Math.max(0, duration - elements.audio.currentTime))}`;
    if ("mediaSession" in navigator && duration) {
      navigator.mediaSession.setPositionState({ duration, playbackRate: elements.audio.playbackRate || 1, position: elements.audio.currentTime });
    }
  });
  elements.seek.addEventListener("input", () => { state.seekDragging = true; });
  elements.seek.addEventListener("change", () => {
    const duration = Number.isFinite(elements.audio.duration) ? elements.audio.duration : 0;
    if (duration) elements.audio.currentTime = Number(elements.seek.value) / 1000 * duration;
    state.seekDragging = false;
  });

  async function initialize() {
    state.config = loadConfig();
    try {
      await loadCachedLibrary();
    } catch (error) {
      setStatus(`Lokaler Cache ist nicht verfügbar: ${error.message}`, true);
    }
    if (!state.config) openSettings();
    else if (!state.data.songs.length) refreshLibrary().catch(error => setStatus(error.message, true));
    if ("serviceWorker" in navigator && window.isSecureContext) {
      navigator.serviceWorker.register("./sw.js").then(() => {
        $("#sw-status").textContent = "App-Shell-Caching ist aktiv (HTTPS/localhost).";
      }).catch(error => {
        $("#sw-status").textContent = `App-Shell-Caching nicht verfügbar: ${error.message}`;
      });
    } else {
      $("#sw-status").textContent = "Service Worker nicht verfügbar; Metadaten und Cover werden weiterhin über IndexedDB gespeichert.";
    }
  }

  initialize();
})();
