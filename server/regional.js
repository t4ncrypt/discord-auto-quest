"use strict";

// Regional Discord relay: routes Discord API calls through free public
// proxies from proxifly/free-proxy-list so quests that Discord only targets to
// other countries can be listed and enrolled. The VPS's own IP is used for its
// home country (REGIONAL_SELF_COUNTRY, default NL) with no proxy involved.

const net = require("net");
const tls = require("tls");
const zlib = require("zlib");

const DISCORD_HOST = "discord.com";
const DISCORD_PORT = 443;
const PROXIFLY_BASE =
  "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
const CATALOG_RETRY_MS = 30 * 1000;
const LIST_TTL_MS = 20 * 60 * 1000;
const WORKING_TTL_MS = 15 * 60 * 1000;
const DEAD_TTL_MS = 10 * 60 * 1000;
const PROXY_TIMEOUT_MS = 8000;
const LIST_TIMEOUT_MS = 12000;
const BATCH_SIZE = 24;
const MAX_BATCHES = 6;

// Used when the proxifly catalog cannot be fetched (GitHub raw hiccup).
const FALLBACK_COUNTRIES = (
  "AE AF AL AM AR AT AU AZ BA BB BD BE BF BG BH BI BO BR BT BW BY CA CD CG CH CI CL CM CN CO CR CW CY CZ DE DK DO EC EE EG ES FI FR GB GE GH GI GN GP GQ GR GT HK HN HR HU ID IE IL IN IQ IR IS IT JM JP KE KG KH KM KR KZ LA LB LK LS LT LU LV LY MA MC MD ME MG MK MM MN MT MU MW MX MY MZ NA NC NG NI NL NO NP NZ OM PA PE PH PK PL PR PS PT PY QA RO RS RU RW SA SC SE SG SI SK SN SV SY TG TH TR TT TW TZ UA UG US UY UZ VE VG VN WS XK YE YT ZA ZM ZW"
).split(" ");

const gunzipSync = zlib.gunzipSync;
const inflateSync = zlib.inflateSync;
const inflateRawSync = zlib.inflateRawSync;
const brotliDecompressSync = zlib.brotliDecompressSync;

function noop() {}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function regionName(cc) {
  try {
    const name = new Intl.DisplayNames(["en"], { type: "region" }).of(cc);
    if (name && name !== cc) return name;
  } catch (error) {
    /* Intl data missing */
  }
  return cc;
}

function parseProxyUrl(raw) {
  const text = String(raw || "").trim();
  const match = text.match(
    /^(https?|socks5):\/\/(?:([^:@/]+):([^@/]*)@)?(\[[^\]]+\]|[^:/]+):(\d{1,5})$/i,
  );
  if (!match) return null;
  const protocol = match[1].toLowerCase();
  const username = match[2] || "";
  const password = match[3] || "";
  // Public lists have no SOCKS auth; HTTP proxies get Basic auth in CONNECT.
  if (protocol === "socks5" && username) return null;
  const host = match[4].replace(/^\[|\]$/g, "");
  const port = Number(match[5]);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { protocol, host, port, username, password, url: text };
}

function proxyLabel(proxy) {
  return `${proxy.protocol}://${proxy.host}:${proxy.port}`;
}

function anonymityRank(value) {
  if (value === "elite") return 0;
  if (value === "anonymous") return 1;
  return 2;
}

// Measured against the proxifly list: proxies that speak TLS to the proxy
// itself ("https://" URLs) reach Discord ~77% of the time; plain HTTP and
// SOCKS5 free proxies are mostly dead or fake. Try https first.
function protocolRank(protocol) {
  if (protocol === "https") return 0;
  if (protocol === "socks5") return 1;
  return 2;
}

/* ----------------------------- HTTP response ---------------------------- */

function decodeChunked(buffer) {
  const parts = [];
  let pos = 0;
  while (pos < buffer.length) {
    const lineEnd = buffer.indexOf("\r\n", pos);
    if (lineEnd < 0) break;
    const sizeLine = buffer.slice(pos, lineEnd).toString("ascii").split(";")[0].trim();
    const size = parseInt(sizeLine, 16);
    if (!Number.isFinite(size) || size <= 0) break;
    const start = lineEnd + 2;
    parts.push(buffer.slice(start, Math.min(start + size, buffer.length)));
    pos = start + size + 2;
    if (pos > buffer.length) break;
  }
  return Buffer.concat(parts);
}

function decodeBody(bodyBuffer, headers) {
  const encoding = String(headers["content-encoding"] || "").toLowerCase();
  try {
    if (encoding.includes("gzip")) return gunzipSync(bodyBuffer);
    if (encoding.includes("br")) return brotliDecompressSync(bodyBuffer);
    if (encoding.includes("deflate")) {
      try {
        return inflateSync(bodyBuffer);
      } catch (error) {
        return inflateRawSync(bodyBuffer);
      }
    }
  } catch (error) {
    return bodyBuffer;
  }
  return bodyBuffer;
}

function parseHttpResponse(buffer) {
  const headerEnd = buffer.indexOf("\r\n\r\n");
  if (headerEnd < 0) throw new Error("malformed HTTP response");
  const head = buffer.slice(0, headerEnd).toString("latin1");
  const lines = head.split("\r\n");
  const status = Number((lines[0].match(/^HTTP\/\d(?:\.\d)?\s+(\d+)/) || [])[1]);
  if (!Number.isFinite(status)) throw new Error("missing HTTP status");
  const headers = {};
  for (let i = 1; i < lines.length; i += 1) {
    const idx = lines[i].indexOf(":");
    if (idx <= 0) continue;
    headers[lines[i].slice(0, idx).trim().toLowerCase()] = lines[i].slice(idx + 1).trim();
  }
  let bodyBuffer = buffer.slice(headerEnd + 4);
  if (/chunked/i.test(headers["transfer-encoding"] || "")) {
    bodyBuffer = decodeChunked(bodyBuffer);
  }
  bodyBuffer = decodeBody(bodyBuffer, headers);
  const text = bodyBuffer.toString("utf8");
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (error) {
    json = null;
  }
  return { status, headers, text, json };
}

/* ------------------------------ Proxy dial ------------------------------ */

// Opens a raw TCP tunnel to targetHost:targetPort through the proxy and hands
// back the socket plus any bytes already read after the tunnel was confirmed.
function openTunnel(proxy, targetHost, targetPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buf = Buffer.alloc(0);
    const isSocks = proxy.protocol === "socks5";
    let phase = isSocks ? "socks-greet" : "http";
    const plain = net.connect({ host: proxy.host, port: proxy.port });
    plain.setNoDelay(true);
    let socket = plain;
    let timer = null;
    const isIpHost = net.isIP(proxy.host) !== 0;

    function destroyAll() {
      try {
        plain.destroy();
      } catch (error) {
        /* ignore */
      }
      if (socket !== plain) {
        try {
          socket.destroy();
        } catch (error) {
          /* ignore */
        }
      }
    }

    function cleanup() {
      if (timer) clearTimeout(timer);
      plain.removeListener("error", onError);
      plain.removeListener("close", onClose);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
      if (socket !== plain) {
        plain.removeListener("connect", onPlainConnect);
        socket.removeListener("secureConnect", onOuterSecure);
      } else {
        socket.removeListener("connect", onPlainConnect);
      }
    }

    function finish(err) {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) {
        destroyAll();
        reject(err);
        return;
      }
      try {
        socket.pause();
      } catch (error) {
        /* ignore */
      }
      resolve({ socket, leftover: buf, destroy: destroyAll });
    }

    timer = setTimeout(() => finish(new Error("proxy connect timeout")), Math.max(200, timeoutMs));

    function sendConnectRequest() {
      if (isSocks) {
        socket.write(Buffer.from([0x05, 0x01, 0x00]));
        return;
      }
      const auth = proxy.username
        ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}\r\n`
        : "";
      socket.write(
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n` +
          `Host: ${targetHost}:${targetPort}\r\n` +
          `${auth}` +
          "Proxy-Connection: Keep-Alive\r\n\r\n",
      );
    }

    function socksConnect() {
      const hostBuf = Buffer.from(targetHost, "utf8");
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(targetPort, 0);
      socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));
    }

    function processBuffer() {
      // Loop so bytes that arrive together with the previous phase's reply
      // are consumed without waiting for another data event.
      for (let guard = 0; guard < 4 && !settled; guard += 1) {
        if (phase === "http") {
          const idx = buf.indexOf("\r\n\r\n");
          if (idx < 0) {
            if (buf.length > 16384) finish(new Error("proxy sent an oversized response"));
            return;
          }
          const head = buf.slice(0, idx).toString("latin1");
          const status = Number((head.match(/^HTTP\/\d(?:\.\d)?\s+(\d+)/) || [])[1]);
          if (status !== 200) {
            finish(new Error(`proxy CONNECT status ${Number.isFinite(status) ? status : "unknown"}`));
            return;
          }
          buf = buf.slice(idx + 4);
          finish(null);
          return;
        }
        if (phase === "socks-greet") {
          if (buf.length < 2) return;
          if (buf[0] !== 0x05) {
            finish(new Error("not a socks5 proxy"));
            return;
          }
          if (buf[1] !== 0x00) {
            finish(new Error("socks5 auth required"));
            return;
          }
          buf = buf.slice(2);
          phase = "socks-connect";
          socksConnect();
          continue;
        }
        if (phase === "socks-connect") {
          if (buf.length < 4) return;
          if (buf[0] !== 0x05) {
            finish(new Error("bad socks5 reply"));
            return;
          }
          if (buf[1] !== 0x00) {
            finish(new Error(`socks5 connect code ${buf[1]}`));
            return;
          }
          const atyp = buf[3];
          let need;
          if (atyp === 1) need = 4 + 4 + 2;
          else if (atyp === 4) need = 4 + 16 + 2;
          else if (atyp === 3) {
            if (buf.length < 5) return;
            need = 5 + buf[4] + 2;
          } else {
            finish(new Error("bad socks5 address type"));
            return;
          }
          if (buf.length < need) return;
          buf = buf.slice(need);
          finish(null);
          return;
        }
        return;
      }
    }

    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      processBuffer();
    }
    function onError(err) {
      finish(err instanceof Error ? err : new Error(String(err)));
    }
    function onClose() {
      finish(new Error("proxy closed the connection"));
    }
    function onPlainConnect() {
      if (proxy.protocol !== "https") {
        sendConnectRequest();
        return;
      }
      // HTTPS proxies: the CONNECT request travels inside TLS to the proxy.
      // Certificates on public free proxies are often expired/self-signed;
      // only the CONNECT hop uses this TLS session. Discord traffic inside the
      // tunnel gets its own end-to-end verified TLS handshake.
      plain.removeListener("error", onError);
      plain.removeListener("close", onClose);
      const options = {
        socket: plain,
        ALPNProtocols: ["http/1.1"],
        rejectUnauthorized: false,
      };
      if (!isIpHost) options.servername = proxy.host;
      socket = tls.connect(options);
      socket.once("secureConnect", onOuterSecure);
      socket.on("data", onData);
      socket.on("error", onError);
      socket.on("close", onClose);
    }
    function onOuterSecure() {
      sendConnectRequest();
    }

    plain.once("connect", onPlainConnect);
    plain.once("error", onError);
    plain.once("close", onClose);
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

function httpOverTls(tunnel, opts, deadline) {
  return new Promise((resolve, reject) => {
    const { socket, leftover, destroy } = tunnel;
    let settled = false;
    const chunks = [];
    let total = 0;
    const MAX_BYTES = 12 * 1024 * 1024;

    const tlsSocket = tls.connect({
      socket,
      servername: DISCORD_HOST,
      ALPNProtocols: ["http/1.1"],
      rejectUnauthorized: true,
    });
    if (leftover && leftover.length) tlsSocket.unshift(leftover);

    const timer = setTimeout(() => finish(new Error("discord request timeout")), Math.max(200, deadline - Date.now()));

    function finish(err, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        tlsSocket.destroy();
      } catch (error) {
        /* ignore */
      }
      destroy();
      if (err) reject(err);
      else resolve(value);
    }

    tlsSocket.once("secureConnect", () => {
      const payload = opts.body == null ? null : Buffer.from(JSON.stringify(opts.body), "utf8");
      const headers = {
        Host: DISCORD_HOST,
        "User-Agent": opts.headers["User-Agent"] || DEFAULT_USER_AGENT,
        Accept: "application/json",
        "Accept-Encoding": "gzip, deflate, br",
        Connection: "close",
        ...opts.headers,
      };
      if (payload) {
        headers["Content-Type"] = "application/json";
        headers["Content-Length"] = String(payload.length);
      }
      let head = `${opts.method || "GET"} ${opts.path} HTTP/1.1\r\n`;
      for (const [key, value] of Object.entries(headers)) {
        if (value == null) continue;
        head += `${key}: ${value}\r\n`;
      }
      head += "\r\n";
      tlsSocket.write(head);
      if (payload) tlsSocket.write(payload);
    });

    tlsSocket.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BYTES) {
        finish(new Error("discord response too large"));
        return;
      }
      chunks.push(chunk);
    });
    tlsSocket.once("error", (error) => finish(error));
    tlsSocket.once("close", () => {
      if (settled) return;
      try {
        finish(null, parseHttpResponse(Buffer.concat(chunks)));
      } catch (error) {
        finish(error);
      }
    });
  });
}

async function proxyRequest(proxy, opts, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const tunnel = await openTunnel(proxy, DISCORD_HOST, DISCORD_PORT, Math.max(500, deadline - Date.now()));
  return httpOverTls(tunnel, opts, deadline);
}

async function directRequest(opts, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {
      "User-Agent": opts.headers["User-Agent"] || DEFAULT_USER_AGENT,
      Accept: "application/json",
      ...opts.headers,
    };
    if (opts.body != null) headers["Content-Type"] = "application/json";
    const response = await fetch(`https://${DISCORD_HOST}${opts.path}`, {
      method: opts.method || "GET",
      headers,
      body: opts.body == null ? undefined : JSON.stringify(opts.body),
      signal: controller.signal,
    });
    const text = await response.text();
    const responseHeaders = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key.toLowerCase()] = value;
    });
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (error) {
      json = null;
    }
    return { status: response.status, headers: responseHeaders, text, json };
  } finally {
    clearTimeout(timer);
  }
}

/* ----------------------------- Proxy service ---------------------------- */

function createRegionalService(options) {
  const opts = options || {};
  const enabled = opts.enabled !== false;
  const selfCountry = /^[A-Z]{2}$/.test(String(opts.selfCountry || "").toUpperCase())
    ? String(opts.selfCountry).toUpperCase()
    : "NL";
  const log = typeof opts.log === "function" ? opts.log : noop;

  const catalog = {
    regions: [],
    at: 0,
    failedAt: 0,
    timestamp: null,
    loading: null,
  };
  const pools = new Map();
  const stats = { scans: 0, enrolls: 0, lastError: "" };

  async function fetchJson(url, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        headers: { "User-Agent": "TanCrypt-AutoQuest-Sink", "Cache-Control": "no-cache" },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      return JSON.parse(text);
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchText(url, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        headers: { "User-Agent": "TanCrypt-AutoQuest-Sink", "Cache-Control": "no-cache" },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.text();
    } finally {
      clearTimeout(timer);
    }
  }

  function fallbackRegions() {
    const set = new Set(FALLBACK_COUNTRIES);
    set.add(selfCountry);
    return Array.from(set)
      .map((cc) => ({ id: cc, name: regionName(cc), count: 0, self: cc === selfCountry }))
      .sort((a, b) => Number(b.self) - Number(a.self) || a.name.localeCompare(b.name));
  }

  async function getRegions(force) {
    const now = Date.now();
    if (!force && catalog.regions.length && now - catalog.at < CATALOG_TTL_MS) {
      return { regions: catalog.regions, timestamp: catalog.timestamp, cached: true };
    }
    if (catalog.loading) return catalog.loading;
    if (!force && catalog.failedAt && now - catalog.failedAt < CATALOG_RETRY_MS && catalog.regions.length) {
      return { regions: catalog.regions, timestamp: catalog.timestamp, cached: true };
    }
    catalog.loading = (async () => {
      try {
        const meta = await fetchJson(`${PROXIFLY_BASE}/meta/data.json`, LIST_TIMEOUT_MS);
        const countries = (meta && meta.totals && meta.totals.countries) || {};
        const regions = [];
        for (const cc of Object.keys(countries)) {
          if (!/^[A-Z]{2}$/.test(cc)) continue;
          const count = Number(countries[cc]) || 0;
          if (count <= 0) continue;
          regions.push({ id: cc, name: regionName(cc), count, self: cc === selfCountry });
        }
        if (!regions.some((region) => region.id === selfCountry)) {
          regions.push({ id: selfCountry, name: regionName(selfCountry), count: 0, self: true });
        }
        regions.sort((a, b) => Number(b.self) - Number(a.self) || a.name.localeCompare(b.name));
        catalog.regions = regions;
        catalog.at = Date.now();
        catalog.timestamp = (meta && meta.timestamp) || null;
        catalog.failedAt = 0;
      } catch (error) {
        catalog.failedAt = Date.now();
        log(`region catalog fetch failed: ${error.message}`);
        if (!catalog.regions.length) {
          catalog.regions = fallbackRegions();
          catalog.at = Date.now() - CATALOG_TTL_MS + 5 * 60 * 1000;
        }
      } finally {
        catalog.loading = null;
      }
      return { regions: catalog.regions, timestamp: catalog.timestamp, cached: false };
    })();
    return catalog.loading;
  }

  function getPool(cc) {
    let pool = pools.get(cc);
    if (!pool) {
      pool = {
        cc,
        candidates: [],
        loadedAt: 0,
        failedAt: 0,
        loading: null,
        working: new Map(),
        dead: new Map(),
        cursor: 0,
        lastTried: 0,
      };
      pools.set(cc, pool);
    }
    return pool;
  }

  async function loadCandidates(pool) {
    const now = Date.now();
    if (pool.candidates.length && now - pool.loadedAt < LIST_TTL_MS) return pool.candidates;
    if (pool.loading) return pool.loading;
    if (pool.failedAt && now - pool.failedAt < 30 * 1000 && pool.candidates.length) return pool.candidates;
    pool.loading = (async () => {
      let entries = [];
      try {
        const rows = await fetchJson(`${PROXIFLY_BASE}/countries/${pool.cc}/data.json`, LIST_TIMEOUT_MS);
        if (Array.isArray(rows)) {
          for (const row of rows) {
            const proxy = parseProxyUrl(row && row.proxy);
            if (!proxy) continue;
            entries.push({
              proxy,
              protocolRank: protocolRank(proxy.protocol),
              rank: anonymityRank(row.anonymity),
              order: entries.length,
            });
          }
        }
      } catch (error) {
        log(`proxy list json failed for ${pool.cc}: ${error.message}`);
      }
      if (!entries.length) {
        try {
          const text = await fetchText(`${PROXIFLY_BASE}/countries/${pool.cc}/data.txt`, LIST_TIMEOUT_MS);
          const lines = text.split(/\r?\n/);
          for (const line of lines) {
            const proxy = parseProxyUrl(line);
            if (!proxy) continue;
            entries.push({ proxy, protocolRank: protocolRank(proxy.protocol), rank: 3, order: entries.length });
          }
        } catch (error) {
          log(`proxy list txt failed for ${pool.cc}: ${error.message}`);
        }
      }
      entries.sort(
        (a, b) => a.protocolRank - b.protocolRank || a.rank - b.rank || a.order - b.order,
      );
      // Keep known-dead entries out of the fresh candidate list.
      pool.candidates = entries.map((entry) => entry.proxy);
      pool.loadedAt = Date.now();
      pool.failedAt = pool.candidates.length ? 0 : Date.now();
      pool.cursor = 0;
    })();
    try {
      await pool.loading;
    } finally {
      pool.loading = null;
    }
    return pool.candidates;
  }

  function isDead(pool, url) {
    const until = pool.dead.get(url) || 0;
    if (!until) return false;
    if (until <= Date.now()) {
      pool.dead.delete(url);
      return false;
    }
    return true;
  }

  function markDead(pool, url, reason) {
    pool.dead.set(url, Date.now() + DEAD_TTL_MS);
    pool.working.delete(url);
    if (pool.dead.size > 4000) {
      const cutoff = Date.now();
      for (const [key, until] of pool.dead) {
        if (until <= cutoff) pool.dead.delete(key);
      }
    }
    if (reason) log(`proxy dead ${pool.cc} ${url}: ${reason}`);
  }

  function rememberWorking(pool, proxy, egress) {
    pool.working.set(proxy.url, {
      proxy,
      verifiedAt: Date.now(),
      egress: egress || null,
    });
    pool.dead.delete(proxy.url);
  }

  function usableResponse(response) {
    if (!response) return false;
    if (response.json && typeof response.json === "object") return true;
    if (response.json !== null && response.json !== undefined) return true;
    const type = String(response.headers["content-type"] || "").toLowerCase();
    if (type.includes("application/json")) return true;
    // A non-HTML 2xx/4xx body that is not Cloudflare's challenge page still
    // means the tunnel reached Discord.
    if (/^\s*</.test(response.text || "")) return false;
    return response.status >= 200 && response.status < 500;
  }

  async function viaProxyPool(cc, requestOpts, budgetMs) {
    const pool = getPool(cc);
    const started = Date.now();
    const deadline = started + budgetMs;
    const perProxy = PROXY_TIMEOUT_MS;
    let tried = 0;
    let lastFailure = "";

    // Fast path: proxies that already reached Discord recently.
    const now = Date.now();
    const working = Array.from(pool.working.values())
      .filter((entry) => now - entry.verifiedAt < WORKING_TTL_MS && !isDead(pool, entry.proxy.url))
      .sort((a, b) => b.verifiedAt - a.verifiedAt)
      .slice(0, 3);
    for (const entry of working) {
      if (Date.now() >= deadline - 1000) break;
      tried += 1;
      try {
        const response = await proxyRequest(entry.proxy, requestOpts, Math.min(perProxy, Math.max(1000, deadline - Date.now())));
        if (usableResponse(response)) {
          pool.working.set(entry.proxy.url, { ...entry, verifiedAt: Date.now() });
          return { response, proxy: proxyLabel(entry.proxy), tried, ms: Date.now() - started };
        }
        lastFailure = `unexpected HTTP ${response.status}`;
        markDead(pool, entry.proxy.url, lastFailure);
      } catch (error) {
        lastFailure = (error && error.message) || String(error);
        markDead(pool, entry.proxy.url, lastFailure);
      }
    }

    const candidates = await loadCandidates(pool);
    if (!candidates.length) {
      const err = new Error(`no proxy list available for ${cc}`);
      err.code = "NO_PROXY";
      err.tried = tried;
      throw err;
    }

    let batches = 0;
    let scanned = 0;
    while (batches < MAX_BATCHES && scanned < candidates.length && Date.now() < deadline - 1200) {
      // Take the next slice of live candidates, skipping known-dead ones.
      const batch = [];
      let inspected = 0;
      while (batch.length < BATCH_SIZE && inspected < candidates.length) {
        const index = pool.cursor % candidates.length;
        pool.cursor = (pool.cursor + 1) % candidates.length;
        const candidate = candidates[index];
        inspected += 1;
        scanned += 1;
        if (isDead(pool, candidate.url)) continue;
        if (batch.some((item) => item.url === candidate.url)) continue;
        batch.push(candidate);
      }
      if (!batch.length) {
        if (inspected >= candidates.length) break;
        continue;
      }
      batches += 1;
      tried += batch.length;
      const remaining = Math.max(1000, deadline - Date.now());
      const attemptTimeout = Math.min(perProxy, remaining);
      const results = await Promise.all(
        batch.map(async (candidate) => {
          try {
            const response = await proxyRequest(candidate, requestOpts, attemptTimeout);
            if (!usableResponse(response)) {
              return { candidate, error: `unexpected HTTP ${response.status}`, response };
            }
            return { candidate, response };
          } catch (error) {
            return { candidate, error: (error && error.message) || String(error) };
          }
        }),
      );
      const winners = [];
      for (const result of results) {
        if (result.response) {
          rememberWorking(pool, result.candidate, pool.cc);
          winners.push(result);
        } else {
          lastFailure = result.error || "failed";
          markDead(pool, result.candidate.url, result.error);
        }
      }
      if (winners.length) {
        log(
          `regional ${cc}: found ${winners.length} working prox${winners.length === 1 ? "y" : "ies"} in batch ${batches} (tried ${tried}, ${Date.now() - started}ms)`,
        );
        return {
          response: winners[0].response,
          proxy: proxyLabel(winners[0].candidate),
          tried,
          ms: Date.now() - started,
        };
      }
    }

    const err = new Error(
      `no working proxy for ${cc} right now (tried ${tried}${lastFailure ? `; last: ${lastFailure}` : ""})`,
    );
    err.code = "NO_PROXY";
    err.tried = tried;
    throw err;
  }

  function buildHeaders(input) {
    const headers = {};
    const source = input && typeof input.headers === "object" ? input.headers : {};
    for (const [key, value] of Object.entries(source)) {
      if (value == null) continue;
      const lower = key.toLowerCase();
      if (["host", "connection", "content-length", "content-type", "accept-encoding"].includes(lower)) continue;
      headers[key] = String(value).replace(/[\r\n]+/g, " ").slice(0, 1024);
    }
    if (!headers["User-Agent"]) headers["User-Agent"] = DEFAULT_USER_AGENT;
    if (!headers.Origin) headers.Origin = "https://discord.com";
    if (!headers.Referer) headers.Referer = "https://discord.com/quest-home";
    return headers;
  }

  // Entry point: performs a Discord API request for a country. Returns
  // { status, headers, text, json, proxy, ms }.
  async function discordApi(country, input, budgetMs) {
    const cc = String(country || "").trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(cc)) throw new Error("invalid country code");
    const requestOpts = {
      method: (input && input.method) || "GET",
      path: input && input.path,
      headers: buildHeaders(input),
      body: input && input.body != null ? input.body : null,
    };
    if (!requestOpts.path || !requestOpts.path.startsWith("/api/")) {
      throw new Error("invalid Discord API path");
    }
    const budget = Math.max(5000, Number(budgetMs) || 45000);
    const started = Date.now();
    if (cc === selfCountry) {
      const response = await directRequest(requestOpts, budget);
      return { ...response, proxy: `direct (${selfCountry})`, ms: Date.now() - started };
    }
    const result = await viaProxyPool(cc, requestOpts, budget);
    return {
      ...result.response,
      proxy: result.proxy,
      ms: Date.now() - started,
      tried: result.tried,
    };
  }

  function status() {
    const poolStats = {};
    for (const [cc, pool] of pools) {
      poolStats[cc] = {
        candidates: pool.candidates.length,
        working: Array.from(pool.working.values()).filter(
          (entry) => Date.now() - entry.verifiedAt < WORKING_TTL_MS && !isDead(pool, entry.proxy.url),
        ).length,
        dead: pool.dead.size,
        loadedAt: pool.loadedAt || null,
      };
    }
    return {
      enabled,
      selfCountry,
      catalogAt: catalog.at || null,
      catalogCount: catalog.regions.length,
      catalogTimestamp: catalog.timestamp,
      pools: poolStats,
      stats,
    };
  }

  return {
    enabled,
    selfCountry,
    getRegions,
    discordApi,
    status,
  };
}

module.exports = {
  createRegionalService,
  // exported for tests
  _internals: { parseProxyUrl, parseHttpResponse, decodeChunked, openTunnel, proxyRequest },
};
