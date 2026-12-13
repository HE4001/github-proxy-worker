const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { handleRequest, parseResourceTarget, generateHomePage } = require("./worker");
const base = "https://example.org/gh/";
const model = "https://huggingface.co/google-bert/bert-base-uncased/";
const file = model + "blob/main/config.json?download=true";
const cdn = "https://us.aws.cdn.hf.co/xet-bridge-us/id/hash?Signature=A%2BB";
function proxy(url, fetch, init) {
  return handleRequest(new Request(base + url, init), { PREFIX: "/gh/", jsdelivr: 1, fetch });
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
