const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { handleRequest, parseResourceTarget, generateHomePage } = require("./worker");
const base = "https://example.org/gh/";
const model = "https://huggingface.co/google-bert/bert-base-uncased/";
const file = model + "blob/main/config.json?download=true";
const cdn = "https://us.aws.cdn.hf.co/xet-bridge-us/id/hash?Signature=A%2BB";
function proxy(url, fetch, init) {
  return handleRequest(new Request(base + url, init), { PREFIX: "/gh/", DOWNLOAD_ORIGIN: "", jsdelivr: 1, fetch });
}

test("page and worker recognize Hub files and preserve original links", () => {
  const script = generateHomePage().split("<script>")[1].split("</script>")[0];
  new vm.Script(script);
  const classify = vm.runInNewContext(script.slice(script.indexOf("function safeHttpsUrl"),
    script.indexOf("function proxyUrl")) + "\nclassifyInput", { URL });
  for (const url of [file, "https://hf.co/gpt2/resolve/main/model.safetensors",
    "https://huggingface.co/datasets/user/data/raw/v1/a%20b.csv",
    "https://huggingface.co/spaces/user/demo/blob/main/src/app.py"]) {
    assert.equal(classify(url).type, "resource");
    assert.equal(classify(url).url, url);
    assert.equal(parseResourceTarget(url).url.href,
      url.replace("hf.co/", "huggingface.co/").replace("/blob/", "/resolve/"));
  }
  for (const url of [model, model + "tree/main", model + "resolve/main",
    model + "blob/main/a%2Fb", "https://huggingface.co.evil.org/a/b/blob/main/f",
    "https://huggingface.co:8443/a/b/resolve/main/f", cdn]) {
    assert.equal(classify(url).type, "invalid");
    assert.equal(parseResourceTarget(url), null);
  }
});

test("Hub redirects preserve Range and signed query, strip credentials", async () => {
  const cache = "/api/resolve-cache/models/google-bert/bert-base-uncased/abc/config.json";
  const urls = [];
  const res = await proxy(file, async (url, init) => {
    urls.push(url);
    assert.equal(init.headers.get("range"), "bytes=0-1");
    assert.equal(init.headers.has("authorization"), false);
    assert.equal(init.headers.has("cookie"), false);
    if (urls.length < 3) return new Response(null, { status: 307,
      headers: { location: urls.length === 1 ? cache : cdn } });
    return new Response("ok", { status: 206, headers: { "content-range": "bytes 0-1/3" } });
  }, { headers: { Range: "bytes=0-1", Authorization: "Bearer test", Cookie: "a=b" } });
  assert.deepEqual(urls, [file.replace("/blob/", "/resolve/"), "https://huggingface.co" + cache, cdn]);
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-range"), "bytes 0-1/3");
  assert.equal(await res.text(), "ok");
});

test("reject unrelated redirects and POST, preserve GitHub routes and HEAD", async () => {
  for (const location of ["https://huggingface.co/api/whoami", "https://evil.hf.co/file",
    "https://github.com/u/r/raw/main/f", "http://cas-bridge.xethub.hf.co/f"]) {
    const res = await proxy(file, async () => Response.redirect(location));
    assert.equal((await res.json()).error, "unsafe_redirect");
  }
  assert.equal((await proxy(file, null, { method: "POST" })).status, 405);
  const head = await proxy(file, async (_, init) => new Response(null,
    { status: init.method === "HEAD" ? 200 : 400 }), { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  const github = await proxy("https://github.com/user/repo/blob/main/file.txt");
  assert.equal(github.status, 302);
  assert.match(github.headers.get("location"), /^https:\/\/cdn\.jsdelivr\.net\//);
});

const downloadBase = "https://dl.example.org/gh/";
const split = { PREFIX: "/gh/", DOWNLOAD_ORIGIN: "https://DL.example.org/" };
const raw = "https://raw.githubusercontent.com/user/repo/main/file.txt";

test("default deployment serves downloads only on dl.he4001.cc", async () => {
  const front = "https://example.org/";
  const download = "https://dl.he4001.cc/" + raw;
  const res = await handleRequest(new Request(front + "?q=" + encodeURIComponent(raw)));
  assert.equal(res.headers.get("location"), download);
  assert.equal((await handleRequest(new Request(front + raw))).status, 404);
  const fileResponse = await handleRequest(new Request(download), {
    fetch: async url => new Response(url)
  });
  assert.equal(await fileResponse.text(), raw);
});

test("page generates download links on the dedicated origin and keeps APIs local", async () => {
  const page = await (await handleRequest(new Request(base), split)).text();
  const config = JSON.parse(page.match(/id="app-config"[^>]*>(.*?)<\/script>/)[1]);
  const script = page.split("<script>")[1].split("</script>")[0];
  const client = vm.runInNewContext(
    script.slice(script.indexOf("var rawPrefix"), script.indexOf("var requestSequence")) +
    script.slice(script.indexOf("function apiUrl"), script.indexOf("function setExternalLink")) +
    "\n({proxyUrl, apiUrl})", { URL, config, window: { location: new URL(base) } });
  for (const target of [file, raw, "https://github.com/user/repo/releases/download/v1/a.zip",
    "https://github.com/user/repo/archive/refs/heads/main.zip"]) {
    assert.equal(client.proxyUrl(target), downloadBase + target);
  }
  assert.equal(client.apiUrl("api/repo"), base + "api/repo");
  const query = await handleRequest(new Request(base + "?q=" + encodeURIComponent(raw)), split);
  assert.equal(query.headers.get("location"), downloadBase + raw);
  const contents = await handleRequest(new Request(base + "api/contents?owner=user&repo=repo&ref=main"),
    { ...split, fetch: async () => Response.json([{ type: "file", download_url: raw }]) });
  assert.equal((await contents.json()).contents[0].proxy_url, downloadBase + raw);
});

test("split routes reject old links and isolate the download host", async () => {
  let calls = 0;
  const env = { ...split, fetch: async () => { calls++; return new Response("unexpected"); } };
  for (const url of [base + raw, base + file, base + encodeURIComponent(raw),
    downloadBase, downloadBase + "api/repo", downloadBase + "api/contents"]) {
    const res = await handleRequest(new Request(url), env);
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("location"), null);
  }
  assert.equal((await handleRequest(new Request(downloadBase + "https://evil.org/f"), env)).status, 400);
  assert.equal(calls, 0);
});

test("download host streams partial responses, including with jsDelivr enabled", async () => {
  for (const [target, upstream] of [[file, file.replace("/blob/", "/resolve/")],
    [raw, "https://cdn.jsdelivr.net/gh/user/repo@main/file.txt"]]) {
    const req = new Request(downloadBase + target, { headers: { Range: "bytes=0-1" } });
    const res = await handleRequest(req, { ...split, jsdelivr: 1, fetch: async (url, init) => {
      assert.equal(url, upstream);
      assert.equal(init.headers.get("range"), "bytes=0-1");
      return new Response("ok", { status: 206 });
    } });
    assert.equal(res.status, 206);
    assert.equal(await res.text(), "ok");
  }
});

test("invalid download settings cannot redirect users or enable local proxying", async () => {
  for (const DOWNLOAD_ORIGIN of ["http://dl.example.org", "https://user@dl.example.org",
    "https://dl.example.org/path", "https://dl.example.org?x=1"]) {
    const res = await handleRequest(new Request(base), { ...split, DOWNLOAD_ORIGIN });
    assert.equal(res.status, 500);
    assert.equal((await res.json()).error, "invalid_download_origin");
  }
});

test("classic Worker reads the download origin from a global binding", async () => {
  let listener;
  vm.runInNewContext(require("node:fs").readFileSync(require.resolve("./worker"), "utf8"), {
    URL, Headers, Response, DOWNLOAD_ORIGIN: "https://dl.example.org",
    addEventListener(name, callback) { if (name === "fetch") listener = callback; }
  });
  let response;
  listener({ request: new Request("https://example.org/?q=" + encodeURIComponent(raw)),
    respondWith(promise) { response = promise; } });
  assert.equal((await response).headers.get("location"), "https://dl.example.org/" + raw);
});
