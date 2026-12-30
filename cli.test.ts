import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { DEFAULT_MODELS } from "./src/models.js";

const exec = promisify(execFile);

test("completion prints sourceable scripts with local commands and model IDs", async () => {
  const complete = (...args: string[]) => exec(process.execPath, ["dist/index.js", "completion", ...args], {
    env: { ...process.env, SHELL: "/bin/zsh" },
  });
  const bash = await complete("bash");
  const zsh = await complete("zsh");
  assert.match(bash.stdout, /complete .* -F _hcai hcai/);
  assert.match(zsh.stdout, /compdef _hcai hcai/);
  assert.equal((await complete()).stdout, zsh.stdout);
  for (const { stdout, stderr } of [bash, zsh]) {
    assert.equal(stderr, "");
    assert.match(stdout, /\bchat\b/);
    assert.match(stdout, /\bsynthesize\b/);
    for (const id of Object.values(DEFAULT_MODELS)) assert.ok(stdout.includes(id));
  }
  await assert.rejects(complete("unknown"), { code: 1, stdout: "" });
});

test("model completion skips options before the positional ID", { skip: process.platform === "win32" }, async () => {
  const { stdout } = await exec(process.execPath, ["dist/index.js", "completion", "bash"]);
  for (const args of [
    ["models", "info", "--replicate", "mini"],
    ["--output", "json", "models", "info", "--replicate", "mini"],
    ["models", "info", "--verbose", "--output=json", "mini"],
  ]) {
    const result = await exec("bash", ["-c", `${stdout}
COMP_WORDS=(hcai "$@")
COMP_CWORD=$#
_hcai
printf '%s' "\${COMPREPLY[0]}"`, "bash", ...args]);
    assert.equal(result.stdout, DEFAULT_MODELS.speech);
  }
});

test("media generation through the installed CLI", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hcai-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requests: Array<{ path: string; body: any }> = [];
  let reply = "";
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push({ path: req.url!, body: JSON.parse(raw) });
    res.end(reply);
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const cli = (...args: string[]) => exec(process.execPath, [
    "dist/index.js", "--base-url", `http://127.0.0.1:${address.port}`, "--api-key", "test", ...args,
  ]);

  await t.test("passes local references in order and saves the decoded image", async () => {
    const a = join(dir, "a.png");
    const b = join(dir, "b.jpg");
    const out = join(dir, "out.jpg");
    await writeFile(a, "first");
    await writeFile(b, "second");
    const url = "data:image/jpeg;base64,b3V0";
    reply = JSON.stringify({ choices: [{ message: { images: [{ image_url: { url } }] } }] });
    await cli("image", "edit", "--reference", a, "--reference", b, "--out", out);
    const { path, body } = requests.at(-1)!;
    assert.equal(path, "/chat/completions");
    assert.deepEqual(body.messages[0].content, [
      { type: "text", text: "edit" },
      { type: "image_url", image_url: { url: "data:image/png;base64,Zmlyc3Q=" } },
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,c2Vjb25k" } },
    ]);
    assert.equal(await readFile(out, "utf8"), "out");
  });

  await t.test("does not report success or downgrade when a pinned model returns text only", async () => {
    reply = JSON.stringify({ choices: [{ message: { content: "No image available" } }] });
    const before = requests.length;
    await assert.rejects(cli("image", "draw", "-m", "custom/image"), /No image returned/);
    assert.equal(requests.length, before + 1);
    assert.equal(requests.at(-1)!.body.model, "custom/image");
    assert.equal(requests.at(-1)!.body.image_config.image_size, undefined);
  });

  await t.test("decodes separately padded music chunks and refuses a truncated stream", async () => {
    const out = join(dir, "song.mp3");
    const events = ["YQ==", "YmM="].map((data) =>
      `data: ${JSON.stringify({ choices: [{ delta: { audio: { data } } }] })}\r\n\r\n`,
    ).join("");
    reply = events + "data: [DONE]\r\n\r\n";
    await cli("music", "generate", "piano", "--out", out);
    assert.equal(await readFile(out, "utf8"), "abc");
    reply = events;
    await assert.rejects(cli("music", "generate", "piano", "--out", out), /Incomplete music stream/);
    assert.equal(await readFile(out, "utf8"), "abc");
  });

  await t.test("explicit Replicate selection still uses the predictions API", async () => {
    reply = JSON.stringify({ status: "succeeded" });
    await cli("music", "generate", "piano", "--model", "google/lyria-2", "--raw");
    assert.equal(requests.at(-1)!.path, "/replicate/models/google/lyria-2/predictions");
  });
});
