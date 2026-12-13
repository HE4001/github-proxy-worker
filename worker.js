/*
 * GitHub and Hugging Face resource proxy and repository browser.
 *
 * This file intentionally uses the classic Cloudflare Worker event API.  It
 * has no imports so it can be pasted directly into the Workers editor.
 */

// Edit these values in the dashboard when global bindings are not used.
// An env.CONFIG object with the same keys overrides this local configuration.
var Config = {
  PREFIX: "/",
  jsdelivr: 0,
  MAX_REDIRECTS: 4
};

var DEFAULT_PREFIX = Config.PREFIX;
var DEFAULT_MAX_REDIRECTS = Config.MAX_REDIRECTS;
var MAX_PROXY_URL_LENGTH = 4096;

var BLOCKED_REQUEST_HEADERS = {
  authorization: true,
  cookie: true,
  forwarded: true,
  "proxy-authorization": true,
  "x-forwarded-for": true,
  "x-forwarded-host": true,
  "x-forwarded-proto": true,
  "x-real-ip": true,
  "cf-connecting-ip": true,
  "true-client-ip": true
};

var BLOCKED_RESPONSE_HEADERS = {
  "access-control-allow-origin": true,
  "access-control-allow-credentials": true,
  "clear-site-data": true,
  "content-security-policy": true,
  "content-security-policy-report-only": true,
  "set-cookie": true,
  authorization: true,
  "proxy-authenticate": true,
  "www-authenticate": true
};

var RESPONSE_SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "geolocation=(), microphone=(), camera=()"
};

var CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Accept, Content-Type, Range",
  "Access-Control-Max-Age": "86400",
  Vary: "Origin"
};

var ERROR_MESSAGES = {
  bad_request: "The request is invalid.",
  invalid_target: "Expected a supported GitHub or Hugging Face resource URL.",
  invalid_repository_url: "A public GitHub repository URL is required.",
  repository_url_requires_api: "Repository pages are browsed through the project API.",
  invalid_contents_query: "The repository contents query is invalid.",
  method_not_allowed: "The HTTP method is not supported for this route.",
  not_found: "The requested route was not found.",
  proxy_fetch_failed: "The upstream resource could not be fetched.",
  unsafe_redirect: "The upstream redirect target is not allowed.",
  redirect_loop: "The upstream redirect looped.",
  redirect_limit: "The upstream redirected too many times.",
  invalid_redirect: "The upstream redirect was invalid.",
  github_api_error: "GitHub API request failed.",
  github_api_unavailable: "GitHub API is temporarily unavailable.",
  github_api_unauthorized: "GitHub API authorization failed.",
  github_api_forbidden: "GitHub API access was denied.",
  github_api_invalid_request: "GitHub API rejected the request.",
  github_rate_limited: "GitHub API rate limit exceeded.",
  repository_not_found: "The GitHub repository was not found or is private.",
  invalid_github_response: "GitHub returned an invalid response.",
  internal_error: "The request could not be completed."
};

function isObject(value) {
  return value !== null && typeof value === "object";
}

function isControlCharacter(value) {
  return /[\u0000-\u001f\u007f]/.test(String(value));
}

function normalizePrefix(value) {
  var prefix = value === undefined || value === null || value === "" ? DEFAULT_PREFIX : String(value);
  prefix = prefix.trim();
  if (!prefix) return DEFAULT_PREFIX;
  if (prefix.charAt(0) !== "/") prefix = "/" + prefix;
  if (prefix.charAt(prefix.length - 1) !== "/") prefix += "/";
  if (isControlCharacter(prefix) || /[?#]/.test(prefix)) return DEFAULT_PREFIX;
  // A prefix is a pathname, not a URL.  Keeping this conservative prevents a
  // configured prefix from changing the host or query portion of generated links.
  if (!/^\/[A-Za-z0-9._~!$&'()*+,;=:@%\-/]*\/$/.test(prefix)) return DEFAULT_PREFIX;
  return prefix;
}

function getRuntimeConfig(overrides) {
  var configured = {};

  // Config is a normal global in classic Workers.  globalThis is useful in
  // tests and in newer Workers, while typeof keeps this safe when absent.
  try {
    if (typeof Config !== "undefined" && Config && typeof Config === "object") {
      configured = Config;
    }
  } catch (_) {
    configured = {};
  }
  try {
    if (typeof globalThis !== "undefined" && globalThis.Config && typeof globalThis.Config === "object") {
      configured = globalThis.Config;
    }
  } catch (_) {
    // Ignore an unavailable globalThis in older runtimes.
  }
  if (overrides && typeof overrides === "object") {
    configured = Object.assign({}, configured, overrides);
  }

  var maxRedirects = Number(configured.MAX_REDIRECTS || configured.maxRedirects || DEFAULT_MAX_REDIRECTS);
  if (!isFinite(maxRedirects) || maxRedirects < 0) maxRedirects = DEFAULT_MAX_REDIRECTS;
  maxRedirects = Math.min(8, Math.floor(maxRedirects));

  return {
    PREFIX: normalizePrefix(configured.PREFIX),
    jsDelivr: configured.jsdelivr === true || configured.jsdelivr === 1 || configured.jsdelivr === "1" || configured.jsDelivr === true || configured.jsDelivr === 1 || configured.JSDELIVR === true,
    MAX_REDIRECTS: maxRedirects
  };
}

function getOrigin(request) {
  try {
    return new URL(request.url).origin;
  } catch (_) {
    return "";
  }
}

function isGithubWebHost(hostname) {
  var host = String(hostname || "").toLowerCase();
  return host === "github.com" || host === "www.github.com";
}

function isAllowedResourceHost(hostname) {
  var host = String(hostname || "").toLowerCase();
  if (
    host === "github.com" ||
    host === "www.github.com" ||
    host === "raw.githubusercontent.com" ||
    host === "gist.github.com" ||
    host === "gist.githubusercontent.com" ||
    host === "codeload.github.com" ||
    host === "objects.githubusercontent.com" ||
    host === "github-releases.githubusercontent.com" ||
    host === "release-assets.githubusercontent.com" ||
    host === "github-cloud.s3.amazonaws.com" ||
    host === "cdn.jsdelivr.net"
  ) {
    return true;
  }
  // GitHub release downloads have used generated github-production-release-
  // asset hosts.  Match that exact label shape rather than all AWS hosts.
  return /^github-production-release-asset-[a-z0-9-]+\.s3\.amazonaws\.com$/.test(host);
}

function hasSafeUrlParts(parsed) {
  if (!parsed || parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== "443") return false;
  if (isControlCharacter(parsed.href) || parsed.href.length > MAX_PROXY_URL_LENGTH) return false;
  return true;
}

function decodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch (_) {
    return null;
  }
}

function pathSegments(pathname) {
  var raw = String(pathname || "");
  if (raw.charAt(0) === "/") raw = raw.slice(1);
  var pieces = raw.split("/");
  if (pieces.length && pieces[pieces.length - 1] === "") pieces.pop();
  if (!pieces.length) return [];
  var decoded = [];
  for (var i = 0; i < pieces.length; i += 1) {
    if (!pieces[i]) return null;
    var piece = decodeSegment(pieces[i]);
    if (piece === null || isControlCharacter(piece) || piece.indexOf("\\") !== -1 || piece === "." || piece === "..") return null;
    // An encoded slash would otherwise create an ambiguous path boundary.
    if (piece.indexOf("/") !== -1) return null;
    decoded.push(piece);
  }
  return decoded;
}

function isRepositoryPart(value, maxLength) {
  var text = String(value || "");
  return text.length > 0 && text.length <= (maxLength || 100) && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(text) && text !== "." && text !== "..";
}

function parseRepositoryUrl(value) {
  if (value instanceof URL) value = value.toString();
  if (typeof value !== "string" || !value.trim() || value.length > MAX_PROXY_URL_LENGTH) return null;
  if (isControlCharacter(value)) return null;

  var parsed;
  try {
    parsed = new URL(value.trim());
  } catch (_) {
    return null;
  }
  if (!hasSafeUrlParts(parsed) || !isGithubWebHost(parsed.hostname)) return null;
  if (parsed.search || parsed.hash) return null;
  var parts = pathSegments(parsed.pathname);
  if (!parts || parts.length !== 2) return null;
  var owner = parts[0];
  var repo = parts[1];
  if (repo.toLowerCase().slice(-4) === ".git") repo = repo.slice(0, -4);
  if (!isRepositoryPart(owner, 39) || !isRepositoryPart(repo, 100)) return null;
  return {
    owner: owner,
    repo: repo,
    canonical: "https://github.com/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo),
    url: parsed
  };
}

function validateGithubRepoParts(parts) {
  return parts && parts.length >= 2 && isRepositoryPart(parts[0], 39) && isRepositoryPart(parts[1], 100);
}

// Also embedded in the page so both entry points accept the same file URLs.
function huggingFaceFile(parsed) {
  if (parsed.hostname !== "huggingface.co" && parsed.hostname !== "hf.co") return null;
  if (parsed.port || parsed.href.length > MAX_PROXY_URL_LENGTH) return null;
  var parts = pathSegments(parsed.pathname);
  if (!parts || parsed.pathname.endsWith("/")) return null;
  var start = parts[0] === "datasets" || parts[0] === "spaces" ? 1 : 0;
  var route = start + 1;
  if (!["resolve", "blob", "raw"].includes(parts[route])) route++;
  if (!["resolve", "blob", "raw"].includes(parts[route]) || parts.length < route + 3) return null;
  for (var i = start; i < route; i++) {
    if (!isRepositoryPart(parts[i], 96)) return null;
  }
  var url = new URL(parsed.href);
  url.hostname = "huggingface.co";
  var segments = url.pathname.split("/");
  if (parts[route] === "blob") segments[route + 1] = "resolve";
  url.pathname = segments.join("/");
  return { url: url, host: url.hostname, kind: "huggingface" };
}

function huggingFaceRedirect(url) {
  if (!hasSafeUrlParts(url) || url.hash) return null;
  var host = url.hostname;
  if (host === "huggingface.co" || host === "hf.co") {
    var parts = pathSegments(url.pathname);
    if (!parts || parts.length < 6 || parts[0] !== "api" || parts[1] !== "resolve-cache" ||
        !["models", "datasets", "spaces"].includes(parts[2])) return huggingFaceFile(url);
  } else if (![
    "cas-bridge.xethub.hf.co", "us.aws.cdn.hf.co", "eu.aws.cdn.hf.co",
    "cdn-lfs.huggingface.co", "cdn-lfs.hf.co", "cdn-lfs-us-1.hf.co", "cdn-lfs-eu-1.hf.co"
  ].includes(host)) return null;
  return { url: url, host: host, kind: "huggingface" };
}

function parseResourceTarget(value) {
  if (value instanceof URL) value = value.toString();
  if (typeof value !== "string" || !value.trim() || value.length > MAX_PROXY_URL_LENGTH || isControlCharacter(value)) return null;

  var parsed;
  try {
    parsed = new URL(value.trim());
  } catch (_) {
    return null;
  }
  if (!hasSafeUrlParts(parsed) || parsed.hash) return null;
  if (!isAllowedResourceHost(parsed.hostname)) return huggingFaceFile(parsed);

  var host = parsed.hostname.toLowerCase();
  var parts = pathSegments(parsed.pathname);
  if (!parts) return null;
  var result = { url: parsed, host: host, kind: null, owner: null, repo: null, ref: null, path: [] };

  if (isGithubWebHost(host)) {
    if (parts.length === 2 && validateGithubRepoParts(parts)) {
      result.kind = "repository";
      result.owner = parts[0];
      result.repo = parts[1];
      if (result.repo.toLowerCase().slice(-4) === ".git") result.repo = result.repo.slice(0, -4);
      return result;
    }
    if (parts.length < 3 || !validateGithubRepoParts(parts)) return null;
    result.owner = parts[0];
    result.repo = parts[1];
    var route = parts[2].toLowerCase();
    if (route === "blob" || route === "raw" || route === "resolve") {
      if (parts.length < 5) return null;
      result.kind = route === "blob" ? "blob" : "raw";
      var rawRef = parts.slice(3);
      if (rawRef[0] === "refs" && (rawRef[1] === "heads" || rawRef[1] === "tags") && rawRef.length >= 4) {
        result.ref = rawRef.slice(0, 3).join("/");
        result.path = rawRef.slice(3);
      } else {
        result.ref = rawRef[0];
        result.path = rawRef.slice(1);
      }
      if (!result.ref || !result.path.length) return null;
      return result;
    }
    // Git smart HTTP endpoints use these paths rather than /git/...:
    //   GET  /owner/repo.git/info/refs?service=git-upload-pack
    //   POST /owner/repo.git/git-upload-pack
    //   POST /owner/repo.git/git-receive-pack
    if (route === "info" && parts.length === 4 && parts[3].toLowerCase() === "refs") {
      result.kind = "git";
      result.gitOperation = "info/refs";
      result.path = parts.slice(2);
      return result;
    }
    if ((route === "git-upload-pack" || route === "git-receive-pack") && parts.length === 3) {
      result.kind = "git";
      result.gitOperation = route;
      result.path = parts.slice(2);
      return result;
    }
    if (route === "archive") {
      if (parts.length < 4) return null;
      result.kind = "archive";
      result.path = parts.slice(2);
      return result;
    }
    if (route === "tarball" || route === "zipball") {
      if (parts.length < 4) return null;
      result.kind = "archive";
      result.path = parts.slice(2);
      return result;
    }
    if (route === "releases") {
      if (parts.length < 5 || (parts[3].toLowerCase() !== "download" && parts[3].toLowerCase() !== "latest")) return null;
      result.kind = "release";
      result.path = parts.slice(2);
      return result;
    }
    if (route === "tags") {
      if (parts.length < 3) return null;
      result.kind = "tags";
      result.path = parts.slice(2);
      return result;
    }
    if (route === "git") {
      if (parts.length < 4) return null;
      result.kind = "git";
      result.path = parts.slice(2);
      return result;
    }
    return null;
  }

  if (host === "raw.githubusercontent.com") {
    if (parts.length < 4 || !validateGithubRepoParts(parts)) return null;
    result.kind = "raw";
    result.owner = parts[0];
    result.repo = parts[1];
    result.ref = parts[2];
    result.path = parts.slice(3);
    return result;
  }

  if (host === "gist.github.com" || host === "gist.githubusercontent.com") {
    if (parts.length < 1) return null;
    result.kind = "gist";
    result.path = parts;
    return result;
  }

  if (host === "codeload.github.com") {
    if (parts.length < 4 || !validateGithubRepoParts(parts)) return null;
    result.kind = "archive";
    result.owner = parts[0];
    result.repo = parts[1];
    result.path = parts.slice(2);
    return result;
  }

  if (host === "cdn.jsdelivr.net") {
    if (parts.length < 3 || parts[0].toLowerCase() !== "gh") return null;
    var repoAtRef = parts[2];
    var at = repoAtRef.indexOf("@");
    if (at <= 0 || at === repoAtRef.length - 1 || !validateGithubRepoParts([parts[1], repoAtRef.slice(0, at)])) return null;
    result.kind = "raw";
    result.owner = parts[1];
    result.repo = repoAtRef.slice(0, at);
    result.ref = repoAtRef.slice(at + 1);
    result.path = parts.slice(3);
    if (!result.path.length) return null;
    return result;
  }

  if (
    host === "objects.githubusercontent.com" ||
    host === "github-releases.githubusercontent.com" ||
    host === "release-assets.githubusercontent.com" ||
    host === "github-cloud.s3.amazonaws.com" ||
    /^github-production-release-asset-[a-z0-9-]+\.s3\.amazonaws\.com$/.test(host)
  ) {
    if (!parts.length) return null;
    result.kind = "release";
    result.path = parts;
    return result;
  }

  return null;
}

function isRepositoryTarget(value) {
  var parsed = parseResourceTarget(value);
  return !!parsed && parsed.kind === "repository";
}

function buildJsDelivrUrl(info) {
  if (!info || (info.kind !== "blob" && info.kind !== "raw") || !info.owner || !info.repo || !info.ref || !info.path || !info.path.length) return null;
  if (info.host === "cdn.jsdelivr.net") return null;
  var refParts = String(info.ref).split("/");
  var encodedRef = refParts.map(encodeURIComponent).join("/");
  var encodedPath = info.path.map(encodeURIComponent).join("/");
  return "https://cdn.jsdelivr.net/gh/" + encodeURIComponent(info.owner) + "/" + encodeURIComponent(info.repo) + "@" + encodedRef + "/" + encodedPath + (info.url.search || "");
}

function buildProxyUrl(request, target, config) {
  var origin = getOrigin(request);
  var runtime = config || getRuntimeConfig();
  return origin + runtime.PREFIX + String(target);
}

function extractProxyTarget(requestUrl, prefix) {
  var pathname = requestUrl.pathname;
  if (!pathname.startsWith(prefix)) return null;
  var remainder = pathname.slice(prefix.length);
  if (!remainder) return null;
  if (remainder.indexOf("https%3A") === 0 || remainder.indexOf("HTTPS%3A") === 0) {
    try {
      remainder = decodeURIComponent(remainder);
    } catch (_) {
      return null;
    }
  }
  // Some Worker/router combinations normalize the `//` following the embedded
  // scheme. Restore it before strict URL and host validation below.
  var schemeMatch = remainder.match(/^(https?):\/+/i);
  if (schemeMatch) remainder = schemeMatch[1].toLowerCase() + "://" + remainder.slice(schemeMatch[0].length);
  if (!/^https?:\/\//i.test(remainder)) return null;
  // The documented proxy format places the absolute URL after PREFIX.  A
  // target query becomes the outer query in an unencoded URL, so retain it.
  if (requestUrl.search && remainder.indexOf("?") === -1) remainder += requestUrl.search;
  return remainder;
}

function copyHeadersWithoutSensitive(source) {
  var output = new Headers();
  if (!source) return output;
  var add = function (name, value) {
    var lower = String(name).toLowerCase();
    if (BLOCKED_REQUEST_HEADERS[lower] || lower.indexOf("x-forwarded-") === 0 || lower === "host" || lower === "content-length") return;
    output.set(name, value);
  };
  if (typeof source.forEach === "function") {
    source.forEach(function (value, name) { add(name, value); });
  } else if (typeof source.entries === "function") {
    var iterator = source.entries();
    var step;
    while (!(step = iterator.next()).done) add(step.value[0], step.value[1]);
  } else if (isObject(source)) {
    Object.keys(source).forEach(function (name) { add(name, source[name]); });
  }
  return output;
}

function copyUpstreamHeaders(source) {
  var output = new Headers();
  if (source && typeof source.forEach === "function") {
    source.forEach(function (value, name) {
      if (!BLOCKED_RESPONSE_HEADERS[String(name).toLowerCase()]) output.set(name, value);
    });
  }
  return output;
}

function addCommonHeaders(headers, contentType) {
  Object.keys(CORS_HEADERS).forEach(function (name) { headers.set(name, CORS_HEADERS[name]); });
  Object.keys(RESPONSE_SECURITY_HEADERS).forEach(function (name) { headers.set(name, RESPONSE_SECURITY_HEADERS[name]); });
  if (contentType && !headers.has("Content-Type")) headers.set("Content-Type", contentType);
  return headers;
}

function responseWithHeaders(body, status, headers, contentType) {
  var output = headers instanceof Headers ? headers : new Headers(headers || {});
  addCommonHeaders(output, contentType);
  return new Response(body, { status: status, headers: output });
}

function jsonResponse(payload, status, request) {
  var headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
  return responseWithHeaders(requestMethod(request) === "HEAD" ? null : JSON.stringify(payload), status || 200, headers);
}

function errorResponse(code, status, request) {
  var safeCode = ERROR_MESSAGES[code] ? code : "internal_error";
  var payload = { error: safeCode, message: ERROR_MESSAGES[safeCode] };
  return jsonResponse(payload, status || 400, request);
}

function optionsResponse() {
  return responseWithHeaders(null, 204, new Headers());
}

function redirectResponse(location, status) {
  var headers = new Headers({ Location: String(location) });
  return responseWithHeaders(null, status || 302, headers);
}

function requestMethod(request) {
  return String((request && request.method) || "GET").toUpperCase();
}

function getFetcher(env, options) {
  if (options && typeof options.fetch === "function") return options.fetch;
  if (env && typeof env.fetch === "function") return env.fetch;
  if (typeof fetch === "function") return fetch;
  return null;
}

function getToken(env) {
  if (env && typeof env.GITHUB_TOKEN === "string" && env.GITHUB_TOKEN.trim()) return env.GITHUB_TOKEN.trim();
  try {
    if (typeof GITHUB_TOKEN !== "undefined" && typeof GITHUB_TOKEN === "string" && GITHUB_TOKEN.trim()) return GITHUB_TOKEN.trim();
  } catch (_) {
    // The classic Worker global may not define a token.
  }
  try {
    if (typeof globalThis !== "undefined" && typeof globalThis.GITHUB_TOKEN === "string" && globalThis.GITHUB_TOKEN.trim()) return globalThis.GITHUB_TOKEN.trim();
  } catch (_) {
    // Ignore unavailable globals.
  }
  return "";
}

function makeGithubApiHeaders(env) {
  var headers = new Headers({
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "github-resource-proxy"
  });
  var token = getToken(env);
  if (token) headers.set("Authorization", "Bearer " + token);
  return headers;
}

function encodePathPart(value) {
  return encodeURIComponent(String(value));
}

function buildGithubContentsPath(owner, repo, path, ref) {
  var pathPart = "";
  if (path) {
    pathPart = "/" + String(path).split("/").map(encodePathPart).join("/");
  }
  return "/repos/" + encodePathPart(owner) + "/" + encodePathPart(repo) + "/contents" + pathPart + "?ref=" + encodeURIComponent(ref);
}

function buildGithubRepoPath(owner, repo, suffix) {
  return "/repos/" + encodePathPart(owner) + "/" + encodePathPart(repo) + (suffix || "");
}

function responseHeader(response, name) {
  try {
    return response && response.headers ? response.headers.get(name) : null;
  } catch (_) {
    return null;
  }
}

async function readJsonBody(response) {
  try {
    if (response && typeof response.json === "function") return await response.json();
    if (response && typeof response.text === "function") {
      var text = await response.text();
      return text ? JSON.parse(text) : null;
    }
  } catch (_) {
    return null;
  }
  return null;
}

function isRateLimitResponse(status, headers, data) {
  if (status === 429) return true;
  var remaining = headers && typeof headers.get === "function" ? headers.get("x-ratelimit-remaining") : null;
  if (status === 403 && remaining === "0") return true;
  var message = data && typeof data.message === "string" ? data.message : "";
  return status === 403 && /rate\s*limit|abuse detection/i.test(message);
}

function githubErrorInfo(status, headers, data, critical) {
  if (isRateLimitResponse(status, headers, data)) return { code: "github_rate_limited", status: 429 };
  if (status === 401) return { code: "github_api_unauthorized", status: 401 };
  if (status === 403) return { code: "github_api_forbidden", status: 403 };
  if (status === 404 && critical) return { code: "repository_not_found", status: 404 };
  if (status === 404) return { code: "github_api_error", status: 404 };
  if (status === 422) return { code: "github_api_invalid_request", status: 422 };
  if (status >= 500) return { code: "github_api_unavailable", status: 502 };
  return { code: "github_api_error", status: status >= 400 && status < 500 ? status : 502 };
}

// Cache upstream JSON, never generated proxy URLs (which depend on the caller).
// Memory/queues are isolate-local; Cache API shares completed entries in a PoP.
var githubClients = new WeakMap();
var GITHUB_FRESH_MS = 300000;
var GITHUB_STALE_MS = 1800000;
var GITHUB_MAX_ENTRY_BYTES = 1048576;

async function githubClient(env, options) {
  var fetcher = getFetcher(env, options);
  if (!fetcher) return null;
  var scopes = githubClients.get(fetcher);
  if (!scopes) { scopes = new Map(); githubClients.set(fetcher, scopes); }
  var origin = options && options.request ? getOrigin(options.request) : "https://passage.invalid";
  var token = getToken(env);
  var key = origin + "\n" + token;
  var client = scopes.get(key);
  if (client) return client;
  client = { fetcher: fetcher, entries: new Map(), bytes: 0, pending: new Map(), tail: Promise.resolve(),
    blockedUntil: 0, strikes: 0, cache: null, cacheBase: null };
  scopes.set(key, client);
  // Deployment credentials are normally fixed; bound retained rotated scopes.
  if (scopes.size > 8) scopes.delete(scopes.keys().next().value);
  client.ready = (async function () {
    try {
      var cache = env && env.API_CACHE ? env.API_CACHE : (typeof caches !== "undefined" ? caches.default : null);
      if (!cache || typeof crypto === "undefined" || !crypto.subtle) return;
      var digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("passage-v1\n" + token));
      var hash = Array.from(new Uint8Array(digest)).map(function (v) { return v.toString(16).padStart(2, "0"); }).join("");
      client.cache = cache;
      client.cacheBase = origin + "/__passage_api_cache/v1/" + hash;
    } catch (_) { /* Cache availability must not prevent API access. */ }
  })();
  return client;
}

function rememberGithub(client, key, entry) {
  var previous = client.entries.get(key);
  if (previous) client.bytes -= previous.bytes;
  client.entries.delete(key);
  if (!entry) return;
  var bytes = new TextEncoder().encode(JSON.stringify(entry)).length;
  if (bytes > GITHUB_MAX_ENTRY_BYTES) return;
  client.entries.set(key, { value: entry, bytes: bytes });
  client.bytes += bytes;
  while (client.entries.size > 128 || client.bytes > 2 * GITHUB_MAX_ENTRY_BYTES) {
    var first = client.entries.keys().next().value;
    client.bytes -= client.entries.get(first).bytes;
    client.entries.delete(first);
  }
}

async function readGithubCache(client, path) {
  var memory = client.entries.get(path);
  if (memory && memory.value.until > Date.now()) return memory.value;
  if (memory) rememberGithub(client, path, null);
  if (!client.cache) return null;
  try {
    var response = await client.cache.match(client.cacheBase + path);
    var entry = response && await response.json();
    if (entry && entry.until > Date.now() && typeof entry.status === "number") {
      rememberGithub(client, path, entry);
      return entry;
    }
  } catch (_) { }
  return null;
}

async function writeGithubCache(client, path, entry) {
  rememberGithub(client, path, entry);
  if (!client.cache) return;
  try {
    if (!entry) { await client.cache.delete(client.cacheBase + path); return; }
    var body = JSON.stringify(entry);
    if (new TextEncoder().encode(body).length > GITHUB_MAX_ENTRY_BYTES) {
      await client.cache.delete(client.cacheBase + path);
      return;
    }
    await client.cache.put(client.cacheBase + path, new Response(body, { headers: {
      "Content-Type": "application/json", "Cache-Control": "public, max-age=" + Math.max(1, Math.ceil((entry.until - Date.now()) / 1000))
    } }));
  } catch (_) { /* Fall back to the bounded memory cache. */ }
}

function githubCachedResult(entry, stale) {
  return { ok: entry.status >= 200 && entry.status < 300, status: entry.status,
    data: entry.data, headers: new Headers(entry.headers), stale: !!stale || !!entry.degraded };
}

function githubPausedResult(until) {
  return { ok: false, status: 429, data: null, headers: new Headers({
    "Retry-After": String(Math.max(1, Math.ceil((until - Date.now()) / 1000))),
    "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(Math.ceil(until / 1000))
  }) };
}

function githubDelay(headers, now, fallback) {
  var retry = headers.get("retry-after");
  var retryUntil = retry && /^\d+(\.\d+)?$/.test(retry.trim()) ? now + Number(retry) * 1000 : Date.parse(retry || "");
  var reset = headers.get("x-ratelimit-remaining") === "0" ? Number(headers.get("x-ratelimit-reset")) * 1000 : 0;
  var until = Math.max(isFinite(retryUntil) ? retryUntil : 0, isFinite(reset) ? reset : 0);
  return until > now ? until : now + fallback;
}

async function githubUpstream(apiPath, env, client, cached) {
  var marker = await readGithubCache(client, "/__cooldown");
  if (marker) client.blockedUntil = Math.max(client.blockedUntil, marker.until);
  if (client.blockedUntil > Date.now()) {
    return cached && cached.status === 200 && cached.until > Date.now() ? githubCachedResult(cached, true) : githubPausedResult(client.blockedUntil);
  }
  var headers = makeGithubApiHeaders(env);
  if (cached && cached.status === 200) {
    var validators = new Headers(cached.headers);
    if (validators.get("etag")) headers.set("If-None-Match", validators.get("etag"));
    else if (validators.get("last-modified")) headers.set("If-Modified-Since", validators.get("last-modified"));
  }
  var controller = new AbortController();
  var timeout = setTimeout(function () { controller.abort(); }, 12000);
  var result;
  try {
    // Invoke the runtime function directly: client.fetcher(...) changes `this`
    // to our cache object and can trigger Illegal invocation in Workers.
    var fetcher = client.fetcher;
    var response = await fetcher("https://api.github.com" + apiPath, { method: "GET", headers: headers, redirect: "manual", signal: controller.signal });
    var data = response.status === 304 ? null : await readJsonBody(response);
    var now = Date.now();
    var limited = isRateLimitResponse(response.status, response.headers, data);
    if (limited || response.headers.get("x-ratelimit-remaining") === "0") {
      if (limited) client.strikes = Math.min(6, client.strikes + 1);
      client.blockedUntil = githubDelay(response.headers, now, 60000 * Math.pow(2, Math.max(0, client.strikes - 1)));
      await writeGithubCache(client, "/__cooldown", { status: 429, until: client.blockedUntil, fresh: client.blockedUntil, headers: [], data: null });
    } else if (response.ok || response.status === 304) { client.strikes = 0; }
    if (response.status === 304 && cached && cached.status === 200) {
      var merged = new Headers(cached.headers);
      response.headers.forEach(function (value, name) { merged.set(name, value); });
      cached = { status: 200, data: cached.data, headers: Array.from(merged.entries()), fresh: now + GITHUB_FRESH_MS, until: now + GITHUB_STALE_MS };
      await writeGithubCache(client, apiPath, cached);
      return githubCachedResult(cached, false);
    }
    result = limited ? githubPausedResult(client.blockedUntil) : { ok: response.ok && data !== null, status: response.ok && data === null ? 502 : response.status, data: data, headers: response.headers };
    if (result.ok || response.status === 404) {
      var ttl = result.ok ? GITHUB_FRESH_MS : 60000;
      await writeGithubCache(client, apiPath, { status: response.status, data: data, headers: Array.from(response.headers.entries()), fresh: now + ttl, until: now + (result.ok ? GITHUB_STALE_MS : ttl) });
    } else if (!limited && response.status < 500) {
      // Never serve old data after access was revoked or the resource vanished.
      await writeGithubCache(client, apiPath, null);
    }
    if (!limited && result.status < 500) return result;
  } catch (_) {
    result = { ok: false, status: 502, network: true, headers: new Headers(), data: null };
  } finally { clearTimeout(timeout); }
  if (cached && cached.status === 200 && cached.until > Date.now()) {
    cached = Object.assign({}, cached, { fresh: Math.min(cached.until, Date.now() + 15000), degraded: true });
    await writeGithubCache(client, apiPath, cached);
    return githubCachedResult(cached, true);
  }
  if (result.status >= 500) await writeGithubCache(client, apiPath, { status: 502, data: null, headers: [], fresh: Date.now() + 10000, until: Date.now() + 10000 });
  return result;
}

async function fetchGithubJson(apiPath, env, options) {
  var client = await githubClient(env, options);
  if (!client) return { ok: false, error: { code: "github_api_unavailable", status: 502 } };
  await client.ready;
  var pending = client.pending.get(apiPath);
  if (!pending) {
    if (client.pending.size >= 32) return { ok: false, error: { code: "github_api_unavailable", status: 503 }, headers: new Headers({ "Retry-After": "5" }) };
    pending = (async function () {
      var cached = await readGithubCache(client, apiPath);
      if (cached && cached.fresh > Date.now()) return githubCachedResult(cached, false);
      // A credential-scoped queue prevents the three secondary repo requests
      // from hitting GitHub in parallel. Recheck cooldown at dispatch time.
      var queuedAt = Date.now();
      var task = client.tail.then(function () {
        if (Date.now() - queuedAt > 10000) return { ok: false, status: 503, headers: new Headers({ "Retry-After": "5" }), data: null };
        return githubUpstream(apiPath, env, client, cached);
      });
      client.tail = task.then(function () {}, function () {});
      return task;
    })();
    client.pending.set(apiPath, pending);
    pending.then(function () { client.pending.delete(apiPath); }, function () { client.pending.delete(apiPath); });
  }
  var result = await pending;
  if (!result.ok) return Object.assign({}, result, { error: githubErrorInfo(result.status, result.headers, result.data, !!(options && options.critical)) });
  return result;
}

function githubFailureResponse(result, request) {
  var response = errorResponse(result.error.code, result.error.status, request);
  ["retry-after", "x-ratelimit-reset", "x-ratelimit-remaining"].forEach(function (name) {
    var value = result.headers && result.headers.get(name);
    if (value) response.headers.set(name, value);
  });
  return response;
}

function mapRepository(value) {
  if (!isObject(value)) return null;
  var owner = isObject(value.owner) ? value.owner : {};
  var license = isObject(value.license) ? value.license : null;
  return {
    id: typeof value.id === "number" ? value.id : null,
    full_name: typeof value.full_name === "string" ? value.full_name : null,
    name: typeof value.name === "string" ? value.name : null,
    owner: { login: typeof owner.login === "string" ? owner.login : null },
    html_url: typeof value.html_url === "string" ? value.html_url : null,
    tarball_url: typeof value.tarball_url === "string" ? value.tarball_url : null,
    zipball_url: typeof value.zipball_url === "string" ? value.zipball_url : null,
    description: typeof value.description === "string" ? value.description : null,
    default_branch: typeof value.default_branch === "string" ? value.default_branch : null,
    language: typeof value.language === "string" ? value.language : null,
    stargazers_count: typeof value.stargazers_count === "number" ? value.stargazers_count : 0,
    forks_count: typeof value.forks_count === "number" ? value.forks_count : 0,
    open_issues_count: typeof value.open_issues_count === "number" ? value.open_issues_count : 0,
    updated_at: typeof value.updated_at === "string" ? value.updated_at : null,
    private: value.private === true,
    archived: value.archived === true,
    license: license ? {
      spdx_id: typeof license.spdx_id === "string" ? license.spdx_id : null,
      name: typeof license.name === "string" ? license.name : null
    } : null
  };
}

function safeProxyUrl(request, target, config) {
  var info = parseResourceTarget(target);
  if (!info || info.kind === "repository") return null;
  return buildProxyUrl(request, info.url.toString(), config);
}

function mapRelease(value, request, config) {
  if (!isObject(value)) return null;
  var assets = Array.isArray(value.assets) ? value.assets.slice(0, 50).map(function (asset) {
    if (!isObject(asset)) return null;
    var browserUrl = typeof asset.browser_download_url === "string" ? asset.browser_download_url : null;
    var proxyUrl = browserUrl ? safeProxyUrl(request, browserUrl, config) : null;
    return {
      id: typeof asset.id === "number" ? asset.id : null,
      name: typeof asset.name === "string" ? asset.name : null,
      label: typeof asset.label === "string" ? asset.label : null,
      size: typeof asset.size === "number" ? asset.size : 0,
      download_count: typeof asset.download_count === "number" ? asset.download_count : 0,
      browser_download_url: browserUrl,
      proxy_url: proxyUrl
    };
  }).filter(Boolean) : [];
  return {
    id: typeof value.id === "number" ? value.id : null,
    name: typeof value.name === "string" ? value.name : null,
    tag_name: typeof value.tag_name === "string" ? value.tag_name : null,
    html_url: typeof value.html_url === "string" ? value.html_url : null,
    published_at: typeof value.published_at === "string" ? value.published_at : null,
    created_at: typeof value.created_at === "string" ? value.created_at : null,
    prerelease: value.prerelease === true,
    draft: value.draft === true,
    assets: assets
  };
}

function mapContent(value, request, config) {
  if (!isObject(value)) return null;
  var downloadUrl = typeof value.download_url === "string" ? value.download_url : null;
  return {
    type: typeof value.type === "string" ? value.type : null,
    name: typeof value.name === "string" ? value.name : null,
    path: typeof value.path === "string" ? value.path : null,
    size: typeof value.size === "number" ? value.size : 0,
    sha: typeof value.sha === "string" ? value.sha : null,
    html_url: typeof value.html_url === "string" ? value.html_url : null,
    download_url: downloadUrl,
    proxy_url: downloadUrl ? safeProxyUrl(request, downloadUrl, config) : null
  };
}

function mapReadme(value, request, config) {
  if (!isObject(value)) return null;
  var downloadUrl = typeof value.download_url === "string" ? value.download_url : null;
  return {
    name: typeof value.name === "string" ? value.name : null,
    path: typeof value.path === "string" ? value.path : null,
    size: typeof value.size === "number" ? value.size : 0,
    sha: typeof value.sha === "string" ? value.sha : null,
    encoding: typeof value.encoding === "string" ? value.encoding : null,
    html_url: typeof value.html_url === "string" ? value.html_url : null,
    download_url: downloadUrl,
    proxy_url: downloadUrl ? safeProxyUrl(request, downloadUrl, config) : null
  };
}

function warningFor(resource, result) {
  var error = result && result.error ? result.error : { code: "github_api_error", status: 502 };
  return { resource: resource, code: error.code, status: error.status };
}

async function handleRepoApi(request, env, config) {
  var requestUrl = new URL(request.url);
  var rawUrl = requestUrl.searchParams.get("url");
  var repository = parseRepositoryUrl(rawUrl || "");
  if (!repository) return errorResponse("invalid_repository_url", 400, request);

  var repoPath = buildGithubRepoPath(repository.owner, repository.repo);
  var repoResult = await fetchGithubJson(repoPath, env, { critical: true, request: request });
  if (!repoResult.ok) return githubFailureResponse(repoResult, request);
  var mappedRepository = mapRepository(repoResult.data);
  if (!mappedRepository) return errorResponse("invalid_github_response", 502, request);
  var branch = mappedRepository.default_branch || "HEAD";

  var results = await Promise.all([
    fetchGithubJson(buildGithubRepoPath(repository.owner, repository.repo, "/releases?per_page=20"), env, { critical: false, request: request }),
    fetchGithubJson(buildGithubContentsPath(repository.owner, repository.repo, "", branch), env, { critical: false, request: request }),
    fetchGithubJson(buildGithubRepoPath(repository.owner, repository.repo, "/readme?ref=" + encodeURIComponent(branch)), env, { critical: false, request: request })
  ]);
  var warnings = [];
  [repoResult].concat(results).forEach(function (result, index) {
    if (result.stale) warnings.push({ resource: ["repository", "releases", "contents", "readme"][index], code: "github_cached_response", status: 200 });
  });
  var releasesResult = results[0];
  var contentsResult = results[1];
  var readmeResult = results[2];
  var releases = [];
  var contents = [];
  var readme = null;

  if (releasesResult.ok && Array.isArray(releasesResult.data)) {
    releases = releasesResult.data.slice(0, 20).map(function (release) { return mapRelease(release, request, config); }).filter(Boolean);
  } else if (!releasesResult.ok) {
    warnings.push(warningFor("releases", releasesResult));
  } else {
    warnings.push({ resource: "releases", code: "invalid_github_response", status: 502 });
  }

  if (contentsResult.ok && Array.isArray(contentsResult.data)) {
    contents = contentsResult.data.map(function (entry) { return mapContent(entry, request, config); }).filter(Boolean);
  } else if (!contentsResult.ok) {
    warnings.push(warningFor("contents", contentsResult));
  } else {
    warnings.push({ resource: "contents", code: "invalid_github_response", status: 502 });
  }

  if (readmeResult.ok && isObject(readmeResult.data)) {
    readme = mapReadme(readmeResult.data, request, config);
  } else if (!readmeResult.ok) {
    warnings.push(warningFor("readme", readmeResult));
  } else {
    warnings.push({ resource: "readme", code: "invalid_github_response", status: 502 });
  }

  return jsonResponse({ repository: mappedRepository, releases: releases, contents: contents, readme: readme, warnings: warnings }, 200, request);
}

function parseContentsQuery(requestUrl) {
  var owner = requestUrl.searchParams.get("owner") || "";
  var repo = requestUrl.searchParams.get("repo") || "";
  var path = requestUrl.searchParams.get("path") || "";
  var ref = requestUrl.searchParams.get("ref") || "";
  if (!isRepositoryPart(owner, 39) || !isRepositoryPart(repo, 100)) return null;
  if (repo.toLowerCase().slice(-4) === ".git") repo = repo.slice(0, -4);
  if (path.length > 2048 || isControlCharacter(path) || path.indexOf("\\") !== -1 || path.charAt(0) === "/") return null;
  if (path) {
    var pathParts = path.split("/");
    for (var i = 0; i < pathParts.length; i += 1) {
      if (!pathParts[i] || pathParts[i] === "." || pathParts[i] === "..") return null;
    }
  }
  if (!ref || ref.length > 256 || isControlCharacter(ref) || ref.indexOf("\\") !== -1 || ref.split("/").some(function (part) { return !part || part === "." || part === ".."; })) return null;
  return { owner: owner, repo: repo, path: path, ref: ref };
}

async function handleContentsApi(request, env, config) {
  var requestUrl = new URL(request.url);
  var query = parseContentsQuery(requestUrl);
  if (!query) return errorResponse("invalid_contents_query", 400, request);
  var result = await fetchGithubJson(buildGithubContentsPath(query.owner, query.repo, query.path, query.ref), env, { critical: true, request: request });
  if (!result.ok) return githubFailureResponse(result, request);
  var values = Array.isArray(result.data) ? result.data : [result.data];
  var contents = values.map(function (entry) { return mapContent(entry, request, config); }).filter(Boolean);
  if (!contents.length && !Array.isArray(result.data)) return errorResponse("invalid_github_response", 502, request);
  return jsonResponse({ contents: contents, warnings: result.stale ? [{ resource: "contents", code: "github_cached_response", status: 200 }] : [] }, 200, request);
}

async function fetchProxyResource(request, env, config, targetInfo) {
  var fetcher = getFetcher(env);
  if (!fetcher) return errorResponse("proxy_fetch_failed", 502, request);
  var current = targetInfo;
  var isHuggingFace = targetInfo.kind === "huggingface";
  var seen = {};
  var redirects = 0;
  var method = requestMethod(request);
  var requestHeaders = copyHeadersWithoutSensitive(request.headers);
  var requestBody;

  if (method === "POST") {
    try {
      // Buffer the verified git request once so a 307/308 redirect can safely
      // replay the body.  GET and HEAD never receive an init.body property.
      requestBody = request && typeof request.arrayBuffer === "function" ? await request.arrayBuffer() : request.body;
    } catch (_) {
      return errorResponse("proxy_fetch_failed", 502, request);
    }
  }

  while (true) {
    var key = current.url.toString();
    if (seen[key]) return errorResponse("redirect_loop", 502, request);
    seen[key] = true;
    var init = { method: method, headers: requestHeaders, redirect: "manual" };
    if (method === "POST") init.body = requestBody;
    var upstream;
    try {
      // GET/HEAD intentionally have no body.  This also avoids forwarding a
      // request stream that has already been consumed by the Worker runtime.
      upstream = await fetcher(key, init);
    } catch (_) {
      return errorResponse("proxy_fetch_failed", 502, request);
    }
    if (!upstream) return errorResponse("proxy_fetch_failed", 502, request);
    var status = Number(upstream.status || 0);
    if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
      if (redirects >= config.MAX_REDIRECTS) return errorResponse("redirect_limit", 502, request);
      var location = responseHeader(upstream, "location");
      if (!location || isControlCharacter(location)) return errorResponse("invalid_redirect", 502, request);
      var next;
      try {
        next = new URL(location, key);
      } catch (_) {
        return errorResponse("invalid_redirect", 502, request);
      }
      var nextInfo = isHuggingFace ? huggingFaceRedirect(next) :
        (isAllowedResourceHost(next.hostname) ? parseResourceTarget(next) : null);
      if (!nextInfo || nextInfo.kind === "repository") return errorResponse("unsafe_redirect", 502, request);
      if (method === "POST" && (nextInfo.kind !== "git" || (nextInfo.gitOperation !== "git-upload-pack" && nextInfo.gitOperation !== "git-receive-pack"))) return errorResponse("unsafe_redirect", 502, request);
      if (method !== "POST" && nextInfo.kind === "git" && nextInfo.gitOperation && nextInfo.gitOperation !== "info/refs") return errorResponse("unsafe_redirect", 502, request);
      current = nextInfo;
      redirects += 1;
      continue;
    }
    var headers = copyUpstreamHeaders(upstream.headers);
    addCommonHeaders(headers);
    if (isHuggingFace) headers.set("Content-Security-Policy", "sandbox; default-src 'none'");
    var body = method === "HEAD" || status === 204 || status === 205 || status === 304 ? null : upstream.body;
    return new Response(body, { status: status || 502, statusText: upstream.statusText || "", headers: headers });
  }
}

function escapeHtml(value) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function jsonForScript(value) {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

/**
 * Render the standalone repository browser and resource proxy interface.
 * The Worker passes its normalized runtime config as the second argument.
 */
function generateHomePage(input, runtimeConfig) {
  var configuredPrefix = runtimeConfig && typeof runtimeConfig.PREFIX === "string"
    ? runtimeConfig.PREFIX.trim()
    : (typeof PREFIX === "string" ? PREFIX.trim() : "/");
  configuredPrefix = configuredPrefix.split(/[?#]/, 1)[0].replace(/\\/g, "/");
  var prefixCore = configuredPrefix.replace(/^\/+|\/+$/g, "");
  var normalizedPrefix = prefixCore ? "/" + prefixCore + "/" : "/";
  var clientConfig = jsonForScript({ prefix: normalizedPrefix });

  return String.raw`<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <meta name="referrer" content="strict-origin-when-cross-origin">
  <meta name="description" content="浏览公开 GitHub 仓库，并为 GitHub 资源和 Hugging Face 文件生成代理链接。">
  <title>Passage — GitHub 与 Hugging Face 资源中转</title>
  <style>
    :root {
      color-scheme:light;
      --bg:#fafafa; --surface:#fff; --low:#f4f4f4; --tone:#ebebeb;
      --ink:#191919; --primary:#151515; --on-primary:white; --muted:#595959;
      --line:#dedede; --outline:#999; --warning:var(--tone); --on-warning:var(--ink);
      --error:var(--ink); --hover:#0000000c; --art:#161616; --paper:white;
    }
    :root[data-theme=dark] {
      color-scheme:dark;
      --bg:#101010; --surface:#1c1c1c; --low:#252525; --tone:#303030;
      --ink:#f5f5f5; --primary:#fafafa; --on-primary:#151515; --muted:#bcbcbc;
      --line:#414141; --outline:#888; --hover:#ffffff15; --art:#f1f1f1; --paper:#242424;
    }
    * { box-sizing:border-box; min-width:0 }
    [hidden] { display:none!important }
    body { margin:0; color:var(--ink); background:var(--bg); font:16px/1.55 Roboto,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif }
    button,input,a { font:inherit; color:inherit }
    button,a,summary { -webkit-tap-highlight-color:transparent; cursor:pointer; transition:background .16s,transform .16s,box-shadow .16s }
    button,input { border:0; padding:0; background:none }
    button:disabled { cursor:wait; opacity:.6 }
    button:active,a:active { transform:scale(.98) }
    a { text-decoration:none }
    :focus-visible { outline:3px solid var(--ink); outline-offset:3px }
    svg { display:block; flex:none }
    .icon { width:22px; height:22px; fill:none; stroke:currentColor; stroke-width:1.8; stroke-linecap:round; stroke-linejoin:round }
    h1,h2,h3,p { margin:0 }
    h1 { font-size:clamp(36px,4.4vw,56px); line-height:1.22; letter-spacing:-.045em; font-weight:650 }
    h2 { font-size:24px; line-height:1.35; font-weight:600 }
    h3 { font-size:17px; font-weight:600 }
    .topbar,.brand,.tools,.primary-button,.secondary-button,.button-link,.secondary-link,.icon-button,.example,.example-icon,.hero,.field,.input-row,.examples-heading,footer {
      display:flex; align-items:center; gap:10px
    }
    .skip-link { position:absolute; left:12px; top:-100px; background:var(--surface); padding:12px; z-index:1 }
    .skip-link:focus { top:10px }
    .topbar { justify-content:space-between; padding:18px clamp(20px,5vw,88px) }
    .brand { font-size:24px; font-weight:650; letter-spacing:-1px }
    .brand svg { width:36px; height:36px }
    .tools { gap:4px }
    .icon-button,.primary-button,.secondary-button,.button-link,.secondary-link { justify-content:center; min-height:44px; border-radius:100px; font-size:14px; font-weight:600; padding:0 20px; white-space:nowrap }
    .icon-button { padding:0; width:44px; flex:none }
    .primary-button,.button-link { background:var(--primary); color:var(--on-primary) }
    .secondary-button,.secondary-link { background:var(--tone) }
    .icon-button:hover,.file-actions a:hover,.asset-link:hover,.text-button:hover,.release-summary:hover { background:var(--hover) }
    .primary-button:hover,.button-link:hover,.secondary-button:hover,.secondary-link:hover { box-shadow:0 2px 6px #0003; opacity:.88 }
    main { width:min(960px,92%); margin:clamp(32px,7vh,84px) auto 48px }
    .workspace { background:var(--low); border-radius:36px; padding:clamp(28px,4vw,52px); position:relative }
    .hero { justify-content:space-between; margin-bottom:32px; position:relative }
    .hero p { color:var(--muted); margin-top:14px; font-size:16px; line-height:1.7; text-wrap:balance }
    .flight { width:36%; max-width:320px; margin:-18px 0; color:var(--art); pointer-events:none }
    .input-row { padding:9px; border-radius:40px; background:var(--surface); box-shadow:0 2px 6px #0000000d,0 0 0 1px var(--line); transition:box-shadow .18s }
    .input-row:focus-within { box-shadow:0 0 0 2px var(--ink) }
    .field { flex:1; padding-left:15px; gap:14px; color:var(--muted) }
    .field input { width:100%; height:48px; outline:none; color:var(--ink) }
    input::placeholder { color:var(--muted); opacity:1 }
    kbd { font:14px/24px monospace; text-align:center; border:1px solid var(--line); border-radius:6px; width:26px; flex:none }
    .field:focus-within kbd,.field:has(input:not(:placeholder-shown)) kbd { display:none }
    .input-submit { min-height:50px; min-width:120px; padding:0 24px; font-size:16px; gap:14px }
    .hint-row { display:flex; gap:8px; align-items:center; margin:14px 20px -8px }
    .hint-row:has(.form-hint:empty),.form-hint:empty { display:none }
    .form-hint { color:var(--muted); font-size:14px; margin-top:12px }
    .hint-row .form-hint { margin:0 }
    .form-hint.error { font-weight:600 }
    .form-hint.error::before { content:"⚠ "; font-family:Arial,sans-serif }
    .examples { margin-top:36px }
    .examples-heading { font-weight:550; font-size:17px; padding:0 4px 16px }
    .example-grid { display:grid; grid-template-columns:repeat(3,1fr); gap:16px }
    .example { border:1px solid var(--line); background:var(--surface); border-radius:22px; text-align:left; padding:24px 20px; gap:14px; position:relative }
    .example:hover { transform:translateY(-2px); box-shadow:0 4px 12px #00000010; background:var(--low) }
    .example-icon { width:46px; height:46px; background:var(--low); border-radius:50%; justify-content:center; flex:none }
    .example-icon svg { width:26px; height:26px }
    .example b { font-size:16px; font-weight:600 }
    .example small { display:block; font-size:13px; margin-top:3px; color:var(--muted) }
    .example>.icon { width:18px; margin-left:auto; align-self:flex-start }
    footer { justify-content:center; font-size:13px; color:var(--muted); margin:44px 0 }
    footer svg.icon { width:16px; height:16px }
    .results:has(> :not([hidden])) { margin-top:24px }
    main:has(.results > :not([hidden])) .examples { display:none }
    dialog { background:var(--surface); color:var(--ink); border:0; width:min(460px,92%); border-radius:28px; padding:28px }
    dialog::backdrop { background:#0008 }
    dialog p { font-size:15px; color:var(--muted); margin:16px 0 }
    dialog button { margin:20px 0 0 auto }
    @media(max-width:900px) {
      .example { align-items:flex-start; flex-direction:column; padding:20px }
      .example>.icon { position:absolute; right:18px; top:20px }
      .hero p { max-width:320px }
    }
    @media(max-width:680px) {
      main { margin:20px auto 28px }
      .topbar { padding:10px 16px }
      .brand { font-size:21px }
      .brand svg { width:32px; height:32px }
      .workspace { padding:28px 18px 22px; border-radius:26px }
      .hero { padding-left:4px; margin-bottom:22px }
      h1 { font-size:clamp(28px,7.4vw,36px) }
      .hero p { margin-top:14px; font-size:14px; max-width:none }
      .flight { position:absolute; width:30%; right:-4px; top:-13px; margin:0; max-width:118px }
      .hero h1 { min-height:44px }
      .input-row { flex-wrap:wrap; background:none; box-shadow:none!important; padding:0; gap:12px }
      .field { flex-basis:100%; padding:0 8px 0 15px; border-radius:28px; background:var(--surface); gap:8px; box-shadow:0 0 0 1px var(--line) }
      .field:focus-within { box-shadow:0 0 0 2px var(--ink) }
      .field input { height:54px }
      kbd { display:none }
      .input-submit { width:100% }
      .hint-row { margin:12px 4px 0 }
      .example-grid { grid-template-columns:1fr; gap:10px }
      .example { align-items:center; flex-direction:row; padding:14px 16px; border-radius:18px }
      .example>.icon { position:static; align-self:center }
      .examples { margin-top:26px }
      footer { margin:28px 0 }
    }
    @media(prefers-reduced-motion:reduce) { *,*::before,*::after { animation:none!important; transition:none!important } }
    /* Resource and repository views */
    .results, #project-result { display:grid; gap:18px; scroll-margin-top:24px }
    .panel { padding:clamp(20px,3vw,32px); background:var(--surface); border-radius:28px; overflow-wrap:anywhere }
    .panel-header,.repo-top,.release-top,.readme-card,.file-row,.asset-row {
      display:flex; align-items:center; justify-content:space-between; gap:16px; flex-wrap:wrap
    }
    .panel-header { margin-bottom:20px }
    .link-actions,.repo-actions,.file-tools,.file-actions,.repo-name-row,.release-title,.release-summary-side,.file-main,.directory-toggle {
      display:flex; align-items:center; gap:10px; flex-wrap:wrap
    }
    .section-kicker,.field-label,.metric-label,.clone-label { display:block; font-size:13px; color:var(--muted); margin-bottom:6px }
    .section-kicker { color:var(--primary); font-weight:600 }
    .section-caption,.repo-description,.release-meta,.asset-size,.readme-card p,.status-copy,.release-empty,.empty-state,.file-placeholder {
      color:var(--muted); font-size:14px; margin-top:5px
    }
    .badge,.file-kind { display:inline-flex; padding:5px 12px; font-size:12px; line-height:18px; border-radius:10px; background:var(--tone); color:var(--primary) }
    .warning-panel,.badge.warning { background:var(--warning); color:var(--on-warning) }
    .warning-panel .section-kicker { color:inherit }
    .badge.danger,.file-error,.error { color:var(--error) }
    .proxy-grid { display:grid; gap:16px; margin-bottom:20px }
    .output-input,.file-filter { height:48px; padding:0 16px; background:var(--low); border:1px solid var(--outline); border-radius:12px; font-size:15px; width:100% }
    #proxy-output { color:var(--primary); background:var(--tone); border-color:transparent }
    .repo-top>div:first-child { flex:1 1 320px }
    .overview-grid,.skeleton-grid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:6px; margin:24px 0 }
    .metric,.skeleton { background:var(--low); padding:16px; border-radius:16px }
    .metric-value { font-size:18px; font-weight:550 }
    .clone-box { display:flex; flex-wrap:wrap; align-items:center; gap:12px }
    .clone-label { margin:0 }
    .clone-command { flex:1 1 240px; font:14px/1.6 Consolas,monospace; background:var(--low); padding:12px; border-radius:12px }
    .release-card { background:var(--low); border-radius:16px; margin-top:8px }
    .release-summary { list-style:none; padding:18px; cursor:pointer; border-radius:16px }
    .release-summary::-webkit-details-marker { display:none }
    .release-chevron { width:10px; height:10px; border:solid currentColor; border-width:0 2px 2px 0; transform:rotate(45deg); margin:0 6px 4px }
    details[open] .release-chevron { transform:rotate(225deg); margin-bottom:-4px }
    .release-body { padding:0 18px 16px }
    .asset-list,.file-list { list-style:none; padding:0; margin:0 }
    .asset-row,.file-row { padding:10px 0; border-top:1px solid var(--line); font-size:14px; gap:8px }
    .asset-name,.file-main { flex:1 1 230px }
    .file-filter { width:min(210px,100%); height:42px }
    .file-list .file-list { padding-inline-start:clamp(6px,1.5vw,18px); border-left:1px solid var(--line) }
    .file-main,.directory-toggle { flex-wrap:nowrap; text-align:left }
    .directory-toggle { min-height:40px; font-size:14px; padding:0; color:var(--primary) }
    .disclosure { font-size:24px }
    [aria-expanded=true] .disclosure { transform:rotate(90deg) }
    .file-kind { padding:2px 7px; border-radius:6px }
    .file-actions { gap:2px; margin-left:auto }
    .file-actions a,.asset-link,.text-button { padding:10px; border-radius:24px; color:var(--primary); font-weight:600 }
    .file-placeholder,.empty-state { padding:16px 0 }
    .status-panel { text-align:center }
    .status-title { font-size:20px; font-weight:600 }
    .status-actions { margin-top:16px }
    .status-orbit { margin:0 auto 16px; width:36px; height:36px; border-radius:50%; border:4px solid var(--tone); border-top-color:var(--primary); animation:spin .85s linear infinite }
    .skeleton { height:70px; animation:pulse 1s alternate infinite }
    @keyframes spin { to { transform:rotate(360deg) } }
    @keyframes pulse { to { opacity:.35 } }
    @media(max-width:640px) {
      .overview-grid,.skeleton-grid { grid-template-columns:repeat(2,minmax(0,1fr)) }
      .metric { padding:12px }
      .metric-value { font-size:16px }
      .file-main { flex-basis:100% }
      .file-actions { margin:0 }
      .link-actions { gap:6px }
    }
  </style>
</head>
<body>
  <a class="skip-link" href="#main-content">跳到主要内容</a>
  <header class="topbar">
    <a class="brand" href="${escapeHtml(normalizedPrefix)}" aria-label="Passage 首页">
      <svg viewBox="0 0 40 40" aria-hidden="true"><rect width="40" height="40" rx="13" fill="var(--primary)"/><path fill="var(--on-primary)" d="M8 11h7l8 9-8 9H8l8-9zm11 0h7l8 9-8 9h-7l8-9z"/></svg>Passage
    </a>
    <div class="tools">
      <button class="icon-button" id="help" aria-label="使用帮助" title="使用帮助">
        <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.3 9a2.8 2.8 0 1 1 4.5 2.2Q12 12.4 12 14m0 3v.1"/></svg>
      </button>
      <button class="icon-button" id="theme-toggle" aria-label="切换主题">
        <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path id="theme-icon"/></svg>
      </button>
    </div>
  </header>
  <dialog id="guide" aria-labelledby="guide-title">
    <h2 id="guide-title">使用帮助</h2>
    <p><b>浏览 GitHub 仓库</b><br>粘贴公开仓库首页链接，查看版本、文件和 README，或复制克隆命令。</p>
    <p><b>生成代理链接</b><br>支持 GitHub 的 Raw、Blob、Release、Archive、Gist 等资源，也支持 Hugging Face 的公开模型、数据集和 Space 文件。请使用 HTTPS 链接。</p>
    <p><b>快捷键</b><br>按 / 聚焦输入框，按 Enter 提交，在输入框内按 Esc 清空。</p>
    <form method="dialog"><button class="primary-button">知道了</button></form>
  </dialog>
  <main id="main-content">
    <section class="workspace" aria-labelledby="page-title">
      <div class="hero">
        <div>
          <h1 id="page-title">资源中转站</h1>
          <p>浏览 GitHub 仓库，为 GitHub 和 Hugging Face 文件生成代理链接。</p>
        </div>
        <svg class="flight" viewBox="0 0 320 164" aria-hidden="true">
          <defs>
            <pattern id="dots" width="5" height="5" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r=".9" fill="currentColor"/></pattern>
            <path id="spark" d="M0-11Q1-1 10 0Q1 1 0 11Q-1 1-10 0Q-1-1 0-11Z" fill="currentColor"/>
          </defs>
          <ellipse cx="204" cy="142" rx="72" ry="7" fill="url(#dots)"/>
          <path d="M6 118C55 161 133 100 95 89C54 79 75 173 163 99" stroke="currentColor" stroke-width="2" stroke-dasharray="5 6" stroke-linecap="round" fill="none"/>
          <g stroke="currentColor" stroke-width="2.6" stroke-linejoin="round">
            <path fill="var(--paper)" d="M119 64 285 13 230 128 181 91Z"/>
            <path fill="currentColor" d="M166 84 285 13 191 96 171 117Z"/>
            <path fill="url(#dots)" d="M171 117 181 91 198 102Z"/>
            <path fill="var(--paper)" d="M181 91 285 13 230 128Z"/>
            <path d="M136 39 161 29m-5 12 24-9m86 78 15-28m-5 32 7-13" fill="none" stroke-linecap="round"/>
          </g>
          <use href="#spark" x="83" y="44"/><use href="#spark" x="302" y="63"/>
          <use href="#spark" transform="translate(44 87) scale(.62)"/>
          <circle cx="110" cy="20" r="2.8" fill="currentColor"/>
        </svg>
      </div>
      <form id="url-form" autocomplete="off" novalidate>
        <div class="input-row">
          <div class="field">
            <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 15l6-6m-4-2 2-2a4.3 4.3 0 0 1 6 6l-3 3m-3 3-2 2a4.3 4.3 0 0 1-6-6l3-3"/></svg>
            <input id="url-input" aria-label="仓库或文件链接" aria-describedby="input-hint" type="url" inputmode="url" placeholder="粘贴仓库或文件链接" autocapitalize="off" spellcheck="false" required>
            <kbd aria-hidden="true">/</kbd>
            <button id="clear-input" type="button" class="icon-button" aria-label="清空输入" hidden><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button>
          </div>
          <button id="submit-button" class="primary-button input-submit" type="submit"><span id="submit-label">继续</span><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h16m-7-7 7 7-7 7"/></svg></button>
        </div>
        <div class="hint-row"><p id="input-hint" class="form-hint" aria-live="polite"></p></div>
      </form>
    </section>
    <section class="examples" aria-labelledby="examples-title">
      <h2 id="examples-title" class="examples-heading">试试这些示例</h2>
      <div class="example-grid">
        <button class="example" type="button" data-example="https://github.com/cloudflare/workers-sdk">
          <span class="example-icon"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 17V5a2 2 0 0 1 2-2h12v18H7a2 2 0 0 1 0-4h12M9 3v8l2.5-2 2.5 2V3"/></svg></span>
          <span><b>GitHub 仓库</b><small>浏览项目与发行版本</small></span>
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14m-6-6 6 6-6 6"/></svg>
        </button>
        <button class="example" type="button" data-example="https://raw.githubusercontent.com/cloudflare/workers-sdk/main/README.md">
          <span class="example-icon"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16"/></svg></span>
          <span><b>Raw 文件</b><small>获取源码文件代理链接</small></span>
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14m-6-6 6 6-6 6"/></svg>
        </button>
        <button class="example" type="button" data-example="https://huggingface.co/google-bert/bert-base-uncased/blob/main/config.json">
          <span class="example-icon"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2 9 5v10l-9 5-9-5V7zm0 20V12L3 7m9 5 9-5M7.5 4.5l9 5"/></svg></span>
          <span><b>Hugging Face</b><small>下载模型配置文件</small></span>
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14m-6-6 6 6-6 6"/></svg>
        </button>
      </div>
    </section>

    <div id="results" class="results">
      <section id="global-status" class="panel status-panel" aria-live="polite" aria-atomic="true" hidden></section>

      <section id="resource-result" class="panel" aria-labelledby="resource-title" hidden>
        <div class="panel-header">
          <div>
            <h2 id="resource-title">代理链接已生成</h2>
          </div>
          <span id="resource-kind" class="badge success">GitHub 资源</span>
        </div>
        <div class="proxy-grid">
          <div class="url-card">
            <label class="field-label" for="original-output">原始地址</label>
            <input id="original-output" class="output-input" type="text" readonly>
          </div>
          <div class="url-card">
            <label class="field-label" for="proxy-output">代理地址</label>
            <input id="proxy-output" class="output-input" type="text" readonly>
          </div>
        </div>
        <div class="proxy-actions">
          <div class="link-actions">
            <button id="copy-proxy" class="primary-button" type="button">复制地址</button>
            <a id="open-proxy" class="secondary-link" href="#" target="_blank" rel="noopener noreferrer">打开资源 ↗</a>
            <a id="open-original" class="secondary-link" href="#" target="_blank" rel="noopener noreferrer">查看原地址 ↗</a>
          </div>
          <p id="copy-status" class="form-hint" aria-live="polite"></p>
        </div>
      </section>

      <div id="project-result" hidden>
        <section id="warnings-panel" class="panel warning-panel" aria-labelledby="warnings-title" hidden>
          <span class="section-kicker">加载提示</span>
          <h2 id="warnings-title">部分信息暂不可用</h2>
          <ul id="warnings-list" class="warning-list"></ul>
        </section>

        <section id="overview-panel" class="panel" aria-labelledby="overview-title" hidden>
          <span class="section-kicker">仓库概览</span>
          <div class="repo-top">
            <div>
              <div class="repo-name-row">
                <h2 id="overview-title">项目概览</h2>
                <span id="repo-visibility" class="badge"></span>
                <span id="repo-archived" class="badge warning" hidden>已归档</span>
              </div>
              <p id="repo-description" class="repo-description"></p>
            </div>
            <div class="repo-actions">
              <a id="repo-link" class="button-link" href="#" target="_blank" rel="noopener noreferrer">GitHub ↗</a>
              <a id="download-zip" class="secondary-link" href="#" target="_blank" rel="noopener noreferrer">下载 ZIP ↓</a>
            </div>
          </div>
          <div id="overview-grid" class="overview-grid"></div>
          <div class="clone-box">
            <span class="clone-label">克隆仓库</span>
            <code id="clone-command" class="clone-command"></code>
            <button id="copy-clone" class="secondary-button" type="button">复制命令</button>
          </div>
          <p id="clone-status" class="form-hint" aria-live="polite"></p>
        </section>

        <section id="releases-panel" class="panel" aria-labelledby="releases-title" hidden>
          <div class="panel-header">
            <div>
              <span class="section-kicker">版本记录</span>
              <h2 id="releases-title">Releases</h2>
              <p class="section-caption">展开版本，查看并下载附件。</p>
            </div>
            <span id="release-count" class="badge"></span>
          </div>
          <div id="release-list"></div>
        </section>

        <section id="files-panel" class="panel" aria-labelledby="files-title" hidden>
          <div class="panel-header">
            <div>
              <span class="section-kicker">仓库内容</span>
              <h2 id="files-title">项目文件</h2>
              <p id="files-caption" class="section-caption">根目录 · 目录可展开</p>
            </div>
            <div class="file-tools">
              <input id="file-filter" class="file-filter" type="search" placeholder="筛选文件…" aria-label="筛选根目录文件">
              <span id="branch-badge" class="badge"></span>
            </div>
          </div>
          <div id="file-browser" class="file-browser"></div>
        </section>

        <section id="readme-panel" class="panel" aria-labelledby="readme-title" hidden>
          <div class="panel-header">
            <div>
              <span class="section-kicker">项目说明</span>
              <h2 id="readme-title">README</h2>
              <p class="section-caption">查看完整内容，或获取原始文件。</p>
            </div>
          </div>
          <div id="readme-content"></div>
        </section>
      </div>
    </div>
    <footer><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 4 5v6q0 7 8 11 8-4 8-11V5Zm-4 9 3 3 5-5"/></svg>仅支持公开资源，请勿粘贴包含密钥的链接</footer>
  </main>


  <script id="app-config" type="application/json">__APP_CONFIG__</script>
  <script>
  (function () {
    "use strict";

    var configNode = document.getElementById("app-config");
    var config = JSON.parse(configNode.textContent || "{}");
    var rawPrefix = typeof config.prefix === "string" ? config.prefix : "/";
    var prefixCore = rawPrefix.replace(/^\/+|\/+$/g, "");
    var prefix = prefixCore ? "/" + prefixCore + "/" : "/";
    var origin = window.location.origin;
    var requestSequence = 0;
    var activeController = null;
    var lastAction = null;
    var nodeSequence = 0;
    var rootContents = [];
    var rootContext = null;

    var form = byId("url-form");
    var input = byId("url-input");
    var submitButton = byId("submit-button");
    var clearButton = byId("clear-input");
    var inputHint = byId("input-hint");

    var globalStatus = byId("global-status");
    var resourceResult = byId("resource-result");
    var projectResult = byId("project-result");
    var copyButton = byId("copy-proxy");
    var fileFilter = byId("file-filter");

    function byId(id) {
      return document.getElementById(id);
    }

    function makeElement(tag, className, text) {
      var node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    }

    function setVisible(node, visible) {
      node.hidden = !visible;
    }

    function setInputHint(message, kind) {
      var nextClass = "form-hint" + (kind ? " " + kind : "");
      if (inputHint.textContent !== message) inputHint.textContent = message;
      if (inputHint.className !== nextClass) inputHint.className = nextClass;
    }

    function apiUrl(route, parameters) {
      var target = new URL(prefix + route, origin);
      Object.keys(parameters || {}).forEach(function (key) {
        var value = parameters[key];
        if (value !== undefined && value !== null) target.searchParams.set(key, String(value));
      });
      return target.href;
    }

    function safeHttpsUrl(value, allowedHosts) {
      if (typeof value !== "string" || !value) return null;
      try {
        var parsed = new URL(value);
        var host = parsed.hostname.toLowerCase();
        if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
        if (allowedHosts && allowedHosts.indexOf(host) === -1) return null;
        return parsed;
      } catch (error) {
        return null;
      }
    }

    function cleanProjectSegment(segment) {
      var decoded;
      try {
        decoded = decodeURIComponent(segment);
      } catch (error) {
        return null;
      }
      if (!decoded || decoded === "." || decoded === ".." || /[\\/\u0000-\u001f\u007f]/.test(decoded)) return null;
      if (!/^[A-Za-z0-9_.-]+$/.test(decoded)) return null;
      return decoded;
    }

    var MAX_PROXY_URL_LENGTH = ${MAX_PROXY_URL_LENGTH};
    ${isControlCharacter}
    ${decodeSegment}
    ${pathSegments}
    ${isRepositoryPart}
    ${huggingFaceFile}

    function classifyInput(value) {
      var parsed = safeHttpsUrl(String(value || "").trim());
      if (!parsed) return { type: "invalid", message: "请输入有效的 HTTPS 链接。" };
      parsed.hash = "";
      var host = parsed.hostname.toLowerCase();
      var rawSegments = parsed.pathname.split("/").filter(Boolean);
      if (host === "huggingface.co" || host === "hf.co") {
        var file = huggingFaceFile(parsed);
        if (!file) return { type: "invalid", message: "请粘贴 Hugging Face 文件的 blob、resolve 或 raw 链接。" };
        return { type: "resource", url: parsed.href, kind: "Hugging Face 文件" };
      }

      if ((host === "github.com" || host === "www.github.com") && rawSegments.length === 2) {
        var owner = cleanProjectSegment(rawSegments[0]);
        var repo = cleanProjectSegment(rawSegments[1]);
        if (repo && /\.git$/i.test(repo)) repo = repo.slice(0, -4);
        if (!owner || !repo) return { type: "invalid", message: "仓库链接中的 owner 或仓库名无效。" };
        var canonical = new URL("https://github.com/");
        canonical.pathname = "/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo);
        return { type: "project", url: canonical.href, owner: owner, repo: repo };
      }

      if (isSupportedResource(parsed, rawSegments)) {
        return { type: "resource", url: parsed.href, kind: resourceKind(parsed, rawSegments) };
      }
      return { type: "invalid", message: "请输入支持的 GitHub 或 Hugging Face 链接。" };
    }

    function isSupportedResource(parsed, segments) {
      var host = parsed.hostname.toLowerCase();
      var route = segments.length > 2 ? String(segments[2]).toLowerCase() : "";
      if (host === "github.com" || host === "www.github.com") {
        if (segments.length < 3) return false;
        if ((route === "blob" || route === "raw" || route === "resolve") && segments.length >= 5) return true;
        if (route === "archive" && segments.length >= 4) return true;
        if ((route === "tarball" || route === "zipball") && segments.length >= 4) return true;
        if (route === "releases" && segments.length >= 5 && (String(segments[3]).toLowerCase() === "download" || String(segments[3]).toLowerCase() === "latest")) return true;
        return false;
      }
      if (host === "raw.githubusercontent.com") return segments.length >= 4;
      if (host === "gist.github.com" || host === "gist.githubusercontent.com") return segments.length >= 1;
      if (host === "codeload.github.com") return segments.length >= 4;
      if (host === "cdn.jsdelivr.net") return segments.length >= 4 && String(segments[0]).toLowerCase() === "gh" && String(segments[2]).indexOf("@") > 0;
      if (
        host === "objects.githubusercontent.com" ||
        host === "github-releases.githubusercontent.com" ||
        host === "release-assets.githubusercontent.com" ||
        host === "github-cloud.s3.amazonaws.com" ||
        /^github-production-release-asset-[a-z0-9-]+\.s3\.amazonaws\.com$/.test(host)
      ) return segments.length >= 1;
      return false;
    }

    function resourceKind(parsed, segments) {
      var host = parsed.hostname.toLowerCase();
      var route = segments.length > 2 ? String(segments[2]).toLowerCase() : "";
      if (host === "raw.githubusercontent.com" || host === "cdn.jsdelivr.net" || route === "blob" || route === "raw" || route === "resolve") return "源码文件";
      if (host.indexOf("gist.") === 0) return "Gist";
      if (host === "codeload.github.com" || route === "archive" || route === "tarball" || route === "zipball") return "源码归档";
      if (route === "releases" || host.indexOf("release") !== -1 || host === "objects.githubusercontent.com" || /\.s3\.amazonaws\.com$/.test(host)) return "Release 资源";
      return "GitHub 资源";
    }

    function proxyUrl(externalUrl) {
      var classification = classifyInput(externalUrl);
      if (classification.type !== "resource") return null;
      return origin + prefix + classification.url;
    }

    function setExternalLink(link, value, hosts) {
      var safe = safeHttpsUrl(value, hosts);
      if (!safe) {
        link.removeAttribute("href");
        link.setAttribute("aria-disabled", "true");
        link.hidden = true;
        return false;
      }
      link.href = safe.href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.removeAttribute("aria-disabled");
      link.hidden = false;
      return true;
    }

    function externalAnchor(label, value, hosts, className) {
      var link = makeElement("a", className || "", label);
      if (!setExternalLink(link, value, hosts)) return null;
      return link;
    }

    function proxiedAnchor(label, value, className) {
      var href = proxyUrl(value);
      if (!href) return null;
      var link = makeElement("a", className || "", label);
      link.href = href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      return link;
    }

    function updateAddress(value, replace) {
      try {
        var target = new URL(window.location.href);
        target.searchParams.delete("q");
        if (value) target.searchParams.set("url", value);
        else target.searchParams.delete("url");
        window.history[replace ? "replaceState" : "pushState"]({}, "", target.href);
      } catch (error) {
        return;
      }
    }

    function resetResults() {
      submitButton.disabled = false;
      setVisible(resourceResult, false);
      setVisible(projectResult, false);
      hideStatus();
      if (activeController) activeController.abort();
      activeController = null;
      requestSequence += 1;
    }

    function hideStatus() {
      globalStatus.replaceChildren();
      setVisible(globalStatus, false);
    }

    function showLoadingStatus(message) {
      globalStatus.replaceChildren();
      var orbit = makeElement("div", "status-orbit");
      orbit.setAttribute("aria-hidden", "true");
      var title = makeElement("p", "status-title", message);
      var copy = makeElement("p", "status-copy", "正在获取仓库概览、版本、文件与 README。");
      var skeletons = makeElement("div", "skeleton-grid");
      skeletons.setAttribute("aria-hidden", "true");
      for (var index = 0; index < 6; index += 1) skeletons.appendChild(makeElement("div", "skeleton"));
      globalStatus.append(orbit, title, copy, skeletons);
      setVisible(globalStatus, true);
    }

    function showErrorStatus(titleText, message, retry) {
      globalStatus.replaceChildren();
      var title = makeElement("p", "status-title", titleText);
      var copy = makeElement("p", "status-copy", message);
      globalStatus.append(title, copy);
      if (retry) {
        var actions = makeElement("div", "status-actions");
        var retryButton = makeElement("button", "secondary-button", "重新尝试");
        retryButton.type = "button";
        retryButton.addEventListener("click", retry);
        actions.appendChild(retryButton);
        globalStatus.appendChild(actions);
      }
      setVisible(globalStatus, true);
    }

    function AppError(status, message, kind) {
      this.name = "AppError";
      this.status = status;
      this.message = message;
      this.kind = kind || "server";
    }
    AppError.prototype = Object.create(Error.prototype);
    AppError.prototype.constructor = AppError;

    async function fetchJson(url, options) {
      var response;
      try {
        response = await fetch(url, Object.assign({
          method: "GET",
          credentials: "same-origin",
          headers: { Accept: "application/json" }
        }, options || {}));
      } catch (error) {
        if (error && error.name === "AbortError") throw error;
        throw new AppError(0, "无法连接到服务，请检查网络后重试。", "network");
      }

      var body = null;
      try {
        body = await response.json();
      } catch (error) {
        if (response.ok) throw new AppError(response.status, "服务返回了无法解析的数据。", "invalid-response");
      }

      if (!response.ok) {
        var serverMessage = body && typeof body === "object" ? (body.message || body.error) : "";
        var message = typeof serverMessage === "string" ? serverMessage : "";
        if (body && body.error === "github_api_unavailable") message = "暂时无法连接 GitHub API，请稍后重试。";
        if (response.status === 429 || (response.status === 403 && /rate.?limit/i.test(message))) {
          var retryAfter = response.headers.get("retry-after");
          var reset = response.headers.get("x-ratelimit-reset");
          var extra = retryAfter ? " 请在 " + retryAfter + " 秒后重试。" : "";
          if (!extra && reset && /^\d+$/.test(reset)) extra = " 请在 " + formatDate(Number(reset) * 1000) + " 后重试。";
          throw new AppError(response.status, "GitHub API 请求已达到限额。" + extra, "rate-limit");
        }
        if (response.status === 404) throw new AppError(404, "找不到该仓库，请确认它是可公开访问的项目。", "not-found");
        if (response.status === 403) throw new AppError(403, message || "GitHub 拒绝了请求；仓库可能是私有的或当前请求受限。", "forbidden");
        throw new AppError(response.status, message || "服务请求失败，请稍后重试。", "server");
      }
      return body;
    }

    function describeError(error) {
      if (error instanceof AppError) {
        if (error.kind === "rate-limit") return { title: "请求达到限额", message: error.message };
        if (error.kind === "not-found") return { title: "仓库不存在或不可访问", message: error.message };
        if (error.kind === "network") return { title: "网络连接失败", message: error.message };
        return { title: "暂时无法完成请求", message: error.message };
      }
      return { title: "出现未知错误", message: "页面未能完成请求，请重新尝试。" };
    }

    function handleClassification(classification, options) {
      input.removeAttribute("aria-invalid");
      if (classification.type === "project") {
        setInputHint("已识别为公开仓库，正在打开项目视图。", "success");
        if (!options || options.updateHistory !== false) updateAddress(classification.url, false);
        loadRepository(classification, options);
      } else if (classification.type === "resource") {
        setInputHint("已识别为 " + classification.kind + "，正在生成代理地址。", "success");
        if (!options || options.updateHistory !== false) updateAddress(classification.url, false);
        renderResource(classification.url, classification.kind, options);
      } else {
        input.setAttribute("aria-invalid", "true");
        setInputHint(classification.message, "error");
        input.focus();
      }
    }

    function renderResource(resourceUrl, kind, options) {
      resetResults();
      var proxied = proxyUrl(resourceUrl);
      if (!proxied) {
        setInputHint("该资源无法安全转换为代理地址。", "error");
        return;
      }
      byId("original-output").value = resourceUrl;
      byId("proxy-output").value = proxied;
      byId("open-proxy").href = proxied;
      setExternalLink(byId("open-original"), resourceUrl);
      byId("resource-kind").textContent = kind || "GitHub 资源";
      byId("copy-status").textContent = "";
      setVisible(resourceResult, true);
      document.title = "代理链接 — Passage";
      lastAction = function () { renderResource(resourceUrl, kind); };
      updateInputPreview();
      setInputHint((kind || "GitHub 资源") + " · 代理地址已生成。", "success");
      if (!options || options.scroll !== false) byId("results").scrollIntoView({
        block: "start",
        behavior: window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth"
      });
    }

    async function loadRepository(classification, options) {
      resetResults();
      setVisible(projectResult, true);
      ["warnings-panel", "overview-panel", "releases-panel", "files-panel", "readme-panel"].forEach(function (id) {
        setVisible(byId(id), false);
      });
      showLoadingStatus("正在打开 " + classification.owner + "/" + classification.repo);
      submitButton.disabled = true;
      byId("submit-label").textContent = "加载中…";
      var sequence = requestSequence;
      var controller = new AbortController();
      activeController = controller;
      lastAction = function () { loadRepository(classification); };

      try {
        var data = await fetchJson(apiUrl("api/repo", { url: classification.url }), { signal: controller.signal });
        if (sequence !== requestSequence) return;
        if (!data || typeof data !== "object" || !data.repository || typeof data.repository !== "object") {
          throw new AppError(200, "项目接口缺少 repository 数据。", "invalid-response");
        }
        renderRepository(data, classification, options);
        hideStatus();
      } catch (error) {
        if (error && error.name === "AbortError") return;
        if (sequence !== requestSequence) return;
        var described = describeError(error);
        showErrorStatus(described.title, described.message, lastAction);
      } finally {
        if (sequence === requestSequence) {
          submitButton.disabled = false;
          updateInputPreview();
          if (!byId("overview-panel").hidden) setInputHint("仓库已加载，可以更换链接继续浏览。", "success");
          activeController = null;
        }
      }
    }

    function renderRepository(data, classification, options) {
      var repository = data.repository;
      var owner = repository.owner && typeof repository.owner.login === "string" ? repository.owner.login : classification.owner;
      var repo = typeof repository.name === "string" && repository.name ? repository.name : classification.repo;
      var branch = typeof repository.default_branch === "string" ? repository.default_branch : "";
      var context = { owner: owner, repo: repo, ref: branch };
      renderWarnings(data.warnings);
      renderOverview(repository, owner, repo);
      renderReleases(data.releases);
      renderRootContents(data.contents, context);
      renderReadme(data.readme, context);
      ["overview-panel", "releases-panel", "files-panel", "readme-panel"].forEach(function (id) {
        setVisible(byId(id), true);
      });
      document.title = (repository.full_name || owner + "/" + repo) + " — Passage";
      if (!options || options.scroll !== false) byId("results").scrollIntoView({
        block: "start",
        behavior: window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth"
      });
    }

    function warningText(warning) {
      if (typeof warning === "string") return warning;
      if (!warning || typeof warning !== "object") return "部分数据加载失败。";
      var scope = warning.scope || warning.resource || warning.source || "";
      var scopeNames = { repository: "仓库概览", releases: "Releases", contents: "文件目录", readme: "README" };
      var warningMessages = {
        github_rate_limited: "GitHub 请求达到限额，请稍后重试",
        github_cached_response: "GitHub 暂时不可用，正在显示近期缓存",
        github_api_unavailable: "GitHub API 暂时不可用",
        github_api_forbidden: "GitHub 拒绝了该项请求",
        github_api_unauthorized: "当前服务暂时无法访问 GitHub",
        repository_not_found: "仓库不可访问",
        invalid_github_response: "GitHub 返回的信息暂时无法读取"
      };
      var message = warning.message || warning.error || warningMessages[warning.code] || "加载失败";
      return (scope ? (scopeNames[String(scope)] || String(scope)) + "：" : "") + String(message);
    }

    function renderWarnings(warnings) {
      var panel = byId("warnings-panel");
      var list = byId("warnings-list");
      list.replaceChildren();
      if (!Array.isArray(warnings) || warnings.length === 0) {
        setVisible(panel, false);
        return;
      }
      warnings.forEach(function (warning) {
        list.appendChild(makeElement("li", "", warningText(warning)));
      });
      setVisible(panel, true);
    }

    function renderOverview(repository, owner, repo) {
      var fullName = typeof repository.full_name === "string" ? repository.full_name : owner + "/" + repo;
      byId("overview-title").textContent = fullName;
      byId("repo-description").textContent = typeof repository.description === "string" && repository.description ? repository.description : "这个项目还没有填写简介。";
      var visibility = byId("repo-visibility");
      visibility.textContent = repository.private ? "Private" : "Public";
      visibility.className = "badge" + (repository.private ? " warning" : " success");
      setVisible(byId("repo-archived"), repository.archived === true);
      var repoHref = safeHttpsUrl(repository.html_url, ["github.com"]);
      var fallbackHref = "https://github.com/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo);
      setExternalLink(byId("repo-link"), repoHref ? repoHref.href : fallbackHref, ["github.com"]);

      var branch = repository.default_branch || "HEAD";
      var branchPath = String(branch).split("/").filter(Boolean).map(encodeURIComponent).join("/");
      var archiveUrl = "https://github.com/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) + "/archive/refs/heads/" + branchPath + ".zip";
      var archiveProxy = proxyUrl(archiveUrl);
      if (archiveProxy) {
        byId("download-zip").href = archiveProxy;
        byId("download-zip").hidden = false;
      } else {
        byId("download-zip").hidden = true;
      }

      var metrics = [
        ["Stars", formatNumber(repository.stargazers_count)],
        ["Forks", formatNumber(repository.forks_count)],
        ["Open issues", formatNumber(repository.open_issues_count)],
        ["Language", repository.language || "未标注"],
        ["Default branch", branch],
        ["Updated", formatDate(repository.updated_at, true)]
      ];
      var grid = byId("overview-grid");
      grid.replaceChildren();
      metrics.forEach(function (metric) {
        var card = makeElement("div", "metric");
        card.append(makeElement("span", "metric-label", metric[0]), makeElement("span", "metric-value", metric[1]));
        grid.appendChild(card);
      });

      var repositoryUrl = "https://github.com/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) + ".git";
      var cloneCommand = "git clone " + origin + prefix + repositoryUrl;
      byId("clone-command").textContent = cloneCommand;
      byId("clone-status").textContent = "";
    }

    function formatNumber(value) {
      var numeric = Number(value);
      if (!Number.isFinite(numeric)) return "—";
      try { return new Intl.NumberFormat("zh-CN").format(numeric); }
      catch (error) { return String(numeric); }
    }

    function formatDate(value, dateOnly) {
      if (value === null || value === undefined || value === "") return "—";
      var date = new Date(value);
      if (Number.isNaN(date.getTime())) return "—";
      try {
        return new Intl.DateTimeFormat("zh-CN", dateOnly ? { dateStyle: "medium" } : { dateStyle: "medium", timeStyle: "short" }).format(date);
      } catch (error) {
        return date.toLocaleString();
      }
    }

    function formatBytes(value) {
      var bytes = Number(value);
      if (!Number.isFinite(bytes) || bytes < 0) return "未知大小";
      if (bytes < 1024) return formatNumber(bytes) + " B";
      var units = ["KB", "MB", "GB", "TB"];
      var amount = bytes;
      var unit = -1;
      do { amount /= 1024; unit += 1; } while (amount >= 1024 && unit < units.length - 1);
      return amount.toFixed(amount >= 10 ? 1 : 2).replace(/\.0+$/, "") + " " + units[unit];
    }

    function renderReleases(releases) {
      var list = byId("release-list");
      list.replaceChildren();
      var safeReleases = Array.isArray(releases) ? releases.filter(function (release) {
        return release && typeof release === "object";
      }) : [];
      byId("release-count").textContent = formatNumber(safeReleases.length) + " 个版本";
      if (safeReleases.length === 0) {
        list.appendChild(makeElement("div", "empty-state", "该项目暂未发布 GitHub Release。"));
        return;
      }
      var collapseOlderReleases = safeReleases.length > 4;
      var container = makeElement("div", "release-list");
      safeReleases.forEach(function (release, releaseIndex) {
        var assets = Array.isArray(release.assets) ? release.assets : [];
        var card = makeElement("details", "release-card");
        if (!collapseOlderReleases || releaseIndex === 0) card.setAttribute("open", "");
        var summary = makeElement("summary", "release-summary");
        var top = makeElement("div", "release-top");
        var headingWrap = makeElement("div");
        var titleRow = makeElement("div", "release-title");
        var titleText = release.name || release.tag_name || "未命名版本";
        var title = makeElement("h3", "", titleText);
        titleRow.appendChild(title);
        if (release.draft) titleRow.appendChild(makeElement("span", "badge danger", "Draft"));
        if (release.prerelease) titleRow.appendChild(makeElement("span", "badge warning", "Prerelease"));
        if (!release.draft && !release.prerelease) titleRow.appendChild(makeElement("span", "badge success", "Release"));
        headingWrap.appendChild(titleRow);
        headingWrap.appendChild(makeElement("p", "release-meta", "TAG " + (release.tag_name || "—") + " · " + formatDate(release.published_at || release.created_at)));
        top.appendChild(headingWrap);
        var summarySide = makeElement("span", "release-summary-side");
        summarySide.appendChild(makeElement("span", "badge", assets.length ? formatNumber(assets.length) + " 个附件" : "无附件"));
        var chevron = makeElement("span", "release-chevron");
        chevron.setAttribute("aria-hidden", "true");
        summarySide.appendChild(chevron);
        top.appendChild(summarySide);
        summary.appendChild(top);
        card.appendChild(summary);

        var body = makeElement("div", "release-body");
        var releaseLink = externalAnchor("在 GitHub 查看 ↗", release.html_url, ["github.com"], "secondary-link");
        if (releaseLink) {
          var bodyActions = makeElement("div", "release-body-actions");
          bodyActions.appendChild(releaseLink);
          body.appendChild(bodyActions);
        }
        if (assets.length) {
          var assetList = makeElement("ul", "asset-list");
          assets.forEach(function (asset) {
            if (!asset || typeof asset !== "object") return;
            var row = makeElement("li", "asset-row");
            row.appendChild(makeElement("span", "asset-name", asset.name || "未命名资源"));
            var detail = formatBytes(asset.size);
            if (Number(asset.download_count) > 0) detail += " · " + formatNumber(asset.download_count) + " 次下载";
            row.appendChild(makeElement("span", "asset-size", detail));
            var download = proxiedAnchor("代理下载 ↓", asset.browser_download_url, "asset-link");
            if (download) row.appendChild(download);
            else row.appendChild(makeElement("span", "asset-size", "链接不可用"));
            assetList.appendChild(row);
          });
          if (assetList.childElementCount) body.appendChild(assetList);
        } else {
          body.appendChild(makeElement("p", "release-empty", "该版本没有附件资源。"));
        }
        card.appendChild(body);
        container.appendChild(card);
      });
      if (!container.childElementCount) list.appendChild(makeElement("div", "empty-state", "Release 数据为空。"));
      else list.appendChild(container);
    }

    function normalizeContentsPayload(payload) {
      if (Array.isArray(payload)) return payload;
      if (payload && typeof payload === "object" && Array.isArray(payload.contents)) return payload.contents;
      throw new AppError(200, "目录接口返回了无法识别的数据。", "invalid-response");
    }

    function sortedContents(items) {
      return items.filter(function (item) { return item && typeof item === "object"; }).slice().sort(function (left, right) {
        var leftDirectory = left.type === "dir" ? 0 : 1;
        var rightDirectory = right.type === "dir" ? 0 : 1;
        if (leftDirectory !== rightDirectory) return leftDirectory - rightDirectory;
        return String(left.name || "").localeCompare(String(right.name || ""), undefined, { sensitivity: "base", numeric: true });
      });
    }

    function renderRootContents(payload, context) {
      var items;
      try {
        items = normalizeContentsPayload(payload);
      } catch (error) {
        rootContents = [];
        rootContext = context;
        renderFilteredRoot();
        return;
      }
      rootContents = items;
      rootContext = context;
      fileFilter.value = "";
      byId("branch-badge").textContent = context.ref ? "branch / " + context.ref : "默认分支";
      renderFilteredRoot();
    }

    function renderFilteredRoot() {
      var browser = byId("file-browser");
      browser.replaceChildren();
      if (!rootContext) {
        browser.appendChild(makeElement("div", "empty-state file-error", "目录上下文不可用。"));
        return;
      }
      var query = fileFilter.value.trim().toLocaleLowerCase();
      var items = rootContents.filter(function (item) {
        return !query || String(item && item.name || "").toLocaleLowerCase().indexOf(query) !== -1;
      });
      byId("files-caption").textContent = query ? "根目录 · 找到 " + formatNumber(items.length) + " 项" : "根目录 · " + formatNumber(rootContents.length) + " 项 · 目录按需展开";
      if (!items.length) {
        browser.appendChild(makeElement("div", "empty-state", query ? "没有匹配的根目录项目。" : "根目录为空，或目录数据暂不可用。"));
        return;
      }
      browser.appendChild(createContentsList(items, rootContext, 1, true));
    }

    function createContentsList(items, context, level, isTree) {
      var list = makeElement("ul", "file-list");
      list.setAttribute("role", isTree ? "tree" : "group");
      sortedContents(items).forEach(function (item) {
        list.appendChild(createContentNode(item, context, level));
      });
      return list;
    }

    function fileKind(name) {
      var value = String(name || "");
      var dot = value.lastIndexOf(".");
      if (dot > 0 && dot < value.length - 1) return value.slice(dot + 1, dot + 6);
      return "file";
    }

    function createContentNode(item, context, level) {
      var node = makeElement("li", "file-node");
      node.setAttribute("role", "treeitem");
      node.setAttribute("aria-level", String(level));
      var row = makeElement("div", "file-row");
      var main = makeElement("div", "file-main");
      var actions = makeElement("div", "file-actions");
      var name = typeof item.name === "string" && item.name ? item.name : "(未命名)";

      if (item.type === "dir") {
        var controlId = "directory-" + (++nodeSequence);
        var toggle = makeElement("button", "directory-toggle");
        toggle.type = "button";
        toggle.setAttribute("aria-expanded", "false");
        toggle.setAttribute("aria-controls", controlId);
        toggle.setAttribute("aria-label", "展开目录 " + name);
        var disclosure = makeElement("span", "disclosure", "›");
        disclosure.setAttribute("aria-hidden", "true");
        var directoryKind = makeElement("span", "file-kind directory", "dir");
        directoryKind.setAttribute("aria-hidden", "true");
        toggle.append(disclosure, directoryKind, makeElement("span", "file-name", name));
        main.appendChild(toggle);
        var group = makeElement("ul", "file-list");
        group.id = controlId;
        group.setAttribute("role", "group");
        group.hidden = true;
        var state = { loaded: false, loading: false };

        async function expand() {
          toggle.setAttribute("aria-expanded", "true");
          toggle.setAttribute("aria-label", "收起目录 " + name);
          group.hidden = false;
          if (!state.loaded && !state.loading) await loadDirectory(item, context, level + 1, group, state, toggle);
        }
        function collapse() {
          toggle.setAttribute("aria-expanded", "false");
          toggle.setAttribute("aria-label", "展开目录 " + name);
          group.hidden = true;
        }
        toggle.addEventListener("click", function () {
          if (toggle.getAttribute("aria-expanded") === "true") collapse();
          else expand();
        });
        toggle.addEventListener("keydown", function (event) {
          if (event.key === "ArrowRight") {
            event.preventDefault();
            if (toggle.getAttribute("aria-expanded") !== "true") expand();
            else {
              var childToggle = group.querySelector(".directory-toggle, a");
              if (childToggle) childToggle.focus();
            }
          } else if (event.key === "ArrowLeft") {
            event.preventDefault();
            if (toggle.getAttribute("aria-expanded") === "true") collapse();
          }
        });
        node.append(row, group);
      } else {
        var kind = makeElement("span", "file-kind", fileKind(name));
        kind.setAttribute("aria-hidden", "true");
        main.append(kind, makeElement("span", "file-name", name));
        node.appendChild(row);
      }

      var githubLink = externalAnchor("GitHub", item.html_url, ["github.com"]);
      if (githubLink) actions.appendChild(githubLink);
      if (item.type !== "dir" && item.download_url) {
        var rawLink = externalAnchor("Raw", item.download_url, ["raw.githubusercontent.com", "gist.githubusercontent.com"]);
        var proxyLink = proxiedAnchor("代理 ↓", item.download_url);
        if (rawLink) actions.appendChild(rawLink);
        if (proxyLink) actions.appendChild(proxyLink);
      }
      row.append(main, actions);
      return node;
    }

    async function loadDirectory(item, context, level, group, state, toggle) {
      state.loading = true;
      group.replaceChildren();
      var loading = makeElement("li", "file-placeholder", "正在加载目录…");
      loading.setAttribute("role", "status");
      group.appendChild(loading);
      try {
        var payload = await fetchJson(apiUrl("api/contents", {
          owner: context.owner,
          repo: context.repo,
          path: item.path || "",
          ref: context.ref
        }));
        var contents = normalizeContentsPayload(payload);
        group.replaceChildren();
        if (!contents.length) {
          var empty = makeElement("li", "file-placeholder", "该目录为空。");
          empty.setAttribute("role", "treeitem");
          group.appendChild(empty);
        } else {
          var nested = createContentsList(contents, context, level, false);
          while (nested.firstChild) group.appendChild(nested.firstChild);
        }
        if (Array.isArray(payload.warnings) && payload.warnings.some(function (warning) { return warning.code === "github_cached_response"; })) {
          var cacheNote = makeElement("li", "file-placeholder", "GitHub 暂时不可用，正在显示近期缓存。");
          cacheNote.setAttribute("role", "treeitem");
          group.appendChild(cacheNote);
        }
        state.loaded = true;
      } catch (error) {
        var described = describeError(error);
        group.replaceChildren();
        var failure = makeElement("li", "file-placeholder file-error");
        failure.setAttribute("role", "treeitem");
        failure.appendChild(document.createTextNode(described.message));
        var retry = makeElement("button", "text-button", "重试");
        retry.type = "button";
        retry.addEventListener("click", function () {
          state.loaded = false;
          state.loading = false;
          toggle.setAttribute("aria-expanded", "true");
          loadDirectory(item, context, level, group, state, toggle);
        });
        failure.appendChild(retry);
        group.appendChild(failure);
      } finally {
        state.loading = false;
      }
    }

    function renderReadme(readme, context) {
      var container = byId("readme-content");
      container.replaceChildren();
      if (!readme || typeof readme !== "object") {
        container.appendChild(makeElement("div", "empty-state", "该项目没有可用的 README，或 README 信息暂时加载失败。"));
        return;
      }
      var card = makeElement("div", "readme-card");
      var copy = makeElement("div");
      copy.appendChild(makeElement("h3", "", readme.name || "README"));
      copy.appendChild(makeElement("p", "", "在 GitHub 阅读项目说明，或下载原始文件。"));
      var actions = makeElement("div", "link-actions");
      var fallbackGithub = null;
      if (readme.path && context.owner && context.repo && context.ref) {
        fallbackGithub = "https://github.com/" + encodeURIComponent(context.owner) + "/" + encodeURIComponent(context.repo) + "/blob/" + encodeURIComponent(context.ref) + "/" + encodePath(readme.path);
      }
      var githubLink = externalAnchor("GitHub 查看 ↗", readme.html_url || fallbackGithub, ["github.com"], "button-link");
      var rawLink = externalAnchor("Raw ↗", readme.download_url, ["raw.githubusercontent.com", "gist.githubusercontent.com"], "secondary-link");
      var proxyLink = proxiedAnchor("代理下载 ↓", readme.download_url, "secondary-link");
      if (githubLink) actions.appendChild(githubLink);
      if (rawLink) actions.appendChild(rawLink);
      if (proxyLink) actions.appendChild(proxyLink);
      if (!actions.childElementCount) actions.appendChild(makeElement("span", "section-caption", "README 链接不可用。"));
      card.append(copy, actions);
      container.appendChild(card);
    }

    function encodePath(path) {
      return String(path).split("/").filter(Boolean).map(function (segment) {
        return encodeURIComponent(segment);
      }).join("/");
    }

    async function copyText(value, statusNode, successMessage) {
      try {
        if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error("clipboard unavailable");
        await navigator.clipboard.writeText(value);
        statusNode.textContent = successMessage;
        statusNode.className = "form-hint success";
      } catch (error) {
        statusNode.textContent = "无法自动复制，请手动选择并复制。";
        statusNode.className = "form-hint";
      }
    }

    function updateInputPreview() {
      input.removeAttribute("aria-invalid");
      var value = input.value.trim();
      setVisible(clearButton, value.length > 0);
      if (!value) {
        setInputHint("");
        byId("submit-label").textContent = "继续";
        return;
      }
      var classification = classifyInput(value);
      if (classification.type === "project") {
        setInputHint("仓库链接已识别。", "success");
        byId("submit-label").textContent = "浏览仓库";
      } else if (classification.type === "resource") {
        setInputHint(classification.kind + " 资源已识别。", "success");
        byId("submit-label").textContent = "生成代理";
      } else {
        setInputHint("继续输入完整的 HTTPS 链接。");
        byId("submit-label").textContent = "继续";
      }
    }

    function loadFromAddress(options) {
      var parameters = new URL(window.location.href).searchParams;
      var value = parameters.get("url") || parameters.get("q") || "";
      input.value = value;
      updateInputPreview();
      if (!value) {
        resetResults();
        document.title = "Passage — GitHub 与 Hugging Face 资源中转";
        return;
      }
      handleClassification(classifyInput(value), { updateHistory: false, scroll: options && options.scroll === true });
    }

    var systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
    var preference;
    try { preference = localStorage.getItem("passage-theme"); } catch (_) {}

    function initializeTheme() {
      var dark = preference === "dark" || (preference !== "light" && systemTheme.matches);
      document.documentElement.dataset.theme = dark ? "dark" : "light";
      var button = byId("theme-toggle");
      button.title = dark ? "切换到浅色模式" : "切换到深色模式";
      button.setAttribute("aria-label", button.title);
      byId("theme-icon").setAttribute("d", dark
        ? "M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"
        : "M20.5 14A9 9 0 0 1 10 3.5 9 9 0 1 0 20.5 14Z");
    }

    byId("help").addEventListener("click", function () { byId("guide").showModal(); });
    byId("theme-toggle").addEventListener("click", function () {
      preference = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      try { localStorage.setItem("passage-theme", preference); } catch (_) {}
      initializeTheme();
    });
    systemTheme.addEventListener("change", initializeTheme);
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      handleClassification(classifyInput(input.value));
    });

    input.addEventListener("input", function () {
      if (activeController || !resourceResult.hidden || !projectResult.hidden) {
        resetResults();
        updateAddress("", false);
        document.title = "Passage — GitHub 与 Hugging Face 资源中转";
      }
      updateInputPreview();
    });

    clearButton.addEventListener("click", function () {
      input.value = "";
      updateInputPreview();
      updateAddress("", false);
      resetResults();
      document.title = "Passage — GitHub 与 Hugging Face 资源中转";
      input.focus();
    });

    document.querySelectorAll("[data-example]").forEach(function (button) {
      button.addEventListener("click", function () {
        input.value = button.getAttribute("data-example") || "";
        updateInputPreview();
        handleClassification(classifyInput(input.value));
      });
    });

    copyButton.addEventListener("click", function () {
      copyText(byId("proxy-output").value, byId("copy-status"), "代理链接已复制。");
    });

    byId("copy-clone").addEventListener("click", function () {
      copyText(byId("clone-command").textContent, byId("clone-status"), "Git clone 命令已复制。");
    });

    fileFilter.addEventListener("input", renderFilteredRoot);

    document.addEventListener("keydown", function (event) {
      var tag = event.target && event.target.tagName ? event.target.tagName.toLowerCase() : "";
      if (byId("guide").open) return;
      if (event.key === "/" && tag !== "input" && tag !== "textarea") {
        event.preventDefault();
        input.focus();
      }
      if (event.key === "Escape" && document.activeElement === input && input.value) clearButton.click();
    });

    window.addEventListener("popstate", function () {
      loadFromAddress({ scroll: false });
    });

    initializeTheme();
    loadFromAddress({ scroll: false });
  }());
  </script>
</body>
</html>`.replace("__APP_CONFIG__", clientConfig);
}

function rootRouteResponse(request, env, config) {
  var url = new URL(request.url);
  var q = url.searchParams.get("q");
  if (q !== null) {
    var repository = parseRepositoryUrl(q);
    if (repository) {
      var project = getOrigin(request) + config.PREFIX + "?url=" + encodeURIComponent(repository.canonical);
      return redirectResponse(project, 302);
    }
    var resource = parseResourceTarget(q);
    if (!resource || resource.kind === "repository") return errorResponse("invalid_target", 400, request);
    return redirectResponse(buildProxyUrl(request, resource.url.toString(), config), 302);
  }
  return responseWithHeaders(requestMethod(request) === "HEAD" ? null : generateHomePage(request, config), 200, new Headers({ "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'" }));
}

function routeIs(pathname, prefix, route) {
  return pathname === prefix + route || pathname === prefix + route + "/";
}

async function handleRequest(request, env, options) {
  var method = requestMethod(request);
  if (method === "OPTIONS") return optionsResponse();
  if (method !== "GET" && method !== "HEAD" && method !== "POST") return errorResponse("method_not_allowed", 405, request);
  try {
    var requestUrl = new URL(request.url);
    var configSource = env && env.CONFIG ? env.CONFIG : env;
    var config = getRuntimeConfig(configSource);
    var prefixWithoutSlash = config.PREFIX.length > 1 ? config.PREFIX.slice(0, -1) : config.PREFIX;
    if (requestUrl.pathname === prefixWithoutSlash && config.PREFIX !== "/") {
      return redirectResponse(getOrigin(request) + config.PREFIX + requestUrl.search, 308);
    }
    if (requestUrl.pathname === config.PREFIX) {
      if (method === "POST") return errorResponse("method_not_allowed", 405, request);
      return rootRouteResponse(request, env, config);
    }
    if (routeIs(requestUrl.pathname, config.PREFIX, "api/repo")) {
      if (method === "POST") return errorResponse("method_not_allowed", 405, request);
      return handleRepoApi(request, env, config);
    }
    if (routeIs(requestUrl.pathname, config.PREFIX, "api/contents")) {
      if (method === "POST") return errorResponse("method_not_allowed", 405, request);
      return handleContentsApi(request, env, config);
    }
    if (requestUrl.pathname.indexOf(config.PREFIX + "api/") === 0) return errorResponse("bad_request", 400, request);

    var target = extractProxyTarget(requestUrl, config.PREFIX);
    if (!target) return errorResponse("invalid_target", 400, request);
    var targetInfo = parseResourceTarget(target);
    if (!targetInfo) return errorResponse("invalid_target", 400, request);
    if (targetInfo.kind === "repository") return errorResponse("repository_url_requires_api", 400, request);
    if (method === "POST") {
      if (targetInfo.kind !== "git" || (targetInfo.gitOperation !== "git-upload-pack" && targetInfo.gitOperation !== "git-receive-pack")) {
        return errorResponse("method_not_allowed", 405, request);
      }
    } else if (targetInfo.kind === "git" && targetInfo.gitOperation && targetInfo.gitOperation !== "info/refs") {
      return errorResponse("method_not_allowed", 405, request);
    }
    if (config.jsDelivr && (targetInfo.kind === "blob" || targetInfo.kind === "raw")) {
      var jsDelivrUrl = buildJsDelivrUrl(targetInfo);
      if (jsDelivrUrl) return redirectResponse(jsDelivrUrl, 302);
    }
    return fetchProxyResource(request, env, config, targetInfo);
  } catch (_) {
    return errorResponse("internal_error", 500, request);
  }
}

if (typeof addEventListener === "function") {
  addEventListener("fetch", function (event) {
    event.respondWith(handleRequest(event.request));
  });
}

// Exports are ignored by Cloudflare and make the pure routing helpers easy to
// exercise with Node's built-in test runner.
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    handleRequest: handleRequest,
    generateHomePage: generateHomePage,
    normalizePrefix: normalizePrefix,
    getRuntimeConfig: getRuntimeConfig,
    parseRepositoryUrl: parseRepositoryUrl,
    parseResourceTarget: parseResourceTarget,
    buildJsDelivrUrl: buildJsDelivrUrl,
    buildProxyUrl: buildProxyUrl,
    buildGithubContentsPath: buildGithubContentsPath,
    parseContentsQuery: parseContentsQuery,
    copyHeadersWithoutSensitive: copyHeadersWithoutSensitive,
    fetchProxyResource: fetchProxyResource
  };
}
