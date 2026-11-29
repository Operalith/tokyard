import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, test, expect, vi } from "vitest";

const providerFetch = vi.hoisted(() => vi.fn());
vi.mock("open-sse/utils/proxyFetch.js", async importOriginal => ({ ...(await importOriginal()), proxyAwareFetch: providerFetch }));
vi.mock("@/lib/usageDb.js", async importOriginal => ({
  ...(await importOriginal()),
  saveRequestUsage: vi.fn(async () => {}),
}));

vi.mock("@/sse/services/model.js", () => ({ getModelInfo: async model => ({ provider: model === "smart" ? "systemone" : model.split("/")[0], model: model.split("/").slice(1).join("/") || model }), getComboModels: async model => model === "combo" ? ["openai/test"] : null }));
vi.mock("@/sse/services/keyAccess.js", async importOriginal => ({
  ...(await importOriginal()),
  getKeyAccessContext: async () => null, enforceKeyAccess: async () => null,
}));
let dir, w, db, key, user, meter;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tokyard-meter-"));
  process.env.DATA_DIR = dir;
  delete global._dbAdapter;
  vi.resetModules();
  w = await import("@/lib/workspace.js");
  db = await w.ensureWorkspace();
  user = await w.createWorkspaceUser({ name: "Member", email: "member@example.com", password: "test-password-123" });
  key = await w.createWorkspaceKey(user.id, "Test");
  meter = (await import("@/lib/workspaceMetering.js")).meterWorkspaceChat;
});
afterEach(() => { db?.close(); delete global._dbAdapter; fs.rmSync(dir, { recursive: true, force: true }); });
const request = (key, body = {}, url = "/v1/chat/completions") => new Request(`http://localhost${url}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ model: "openai/test", messages: [{ role: "user", content: "Hello" }], ...body }) });

test("JSON response settles raw usage and clamps output before dispatch", async () => {
  const response = await meter(request(key.key, { max_tokens: 99999 }), async req => {
    expect((await req.json()).max_tokens).toBe(4096);
    expect(req.tokyardMeter.keyId).toBe(key.id);
    req.tokyardMeter.onDispatch();
    req.tokyardMeter.onUsage({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 20, cache_creation_input_tokens: 7 });
    return Response.json({ choices: [{ message: { content: "Hi" } }] });
  });
  expect(response.status).toBe(200);
  expect((await response.json()).choices[0].message.content).toBe("Hi");
  expect(response.headers.get("x-tokyard-request-id")).toBeTruthy();
  expect(await w.getUserBudget(user.id)).toMatchObject({ consumed: 42, inputTokens: 37, outputTokens: 5, unclassifiedTokens: 0, reserved: 0 });
});

test.each(["/v1/chat/completions", "/v1/messages", "/v1/responses"])("usage-only %s tracks usage with exhausted personal and shared limits", async url => {
  await w.saveProfile({ usageOnly: true, tokenLimit: 0, dailyTokenLimit: 0, quotaMode: "shared", sharedTokenLimit: 0, sharedDailyTokenLimit: 0 }, "standard");
  await w.updateWorkspaceUser(user.id, { tokenLimit: 0, dailyTokenLimit: 0 });
  for (const clientKey of [key, await w.createWorkspaceKey(user.id, "Another client")]) {
    const response = await meter(request(clientKey.key, { max_tokens: 131072 }, url), async req => {
      const body = await req.json();
      expect(body.max_output_tokens ?? body.max_tokens).toBe(131072);
      expect(req.tokyardMeter.outputCap).toBe(131072);
      req.tokyardMeter.onDispatch();
      req.tokyardMeter.onUsage({ prompt_tokens: 700000, completion_tokens: 7 });
      return Response.json({});
    });
    expect(response.status).toBe(200);
  }
  expect(await w.getUserBudget(user.id)).toMatchObject({ consumed: 1400014, reserved: 0, limit: null, remaining: null, available: null, shared: null, daily: { limit: null, consumed: 1400014 } });
  await w.saveProfile({ usageOnly: false }, "standard");
  const dispatch = vi.fn();
  expect((await meter(request(key.key), dispatch)).status).toBe(429);
  expect(dispatch).not.toHaveBeenCalled();
});

test.each(["/v1/chat/completions", "/v1/messages", "/v1/responses"])("usage-only %s leaves omitted output limits unset and settles actual usage", async url => {
  await w.saveProfile({ usageOnly: true, maxOutputTokens: 1 }, "standard");
  const original = request(key.key, {}, url);
  const inputBound = Buffer.byteLength(await original.clone().text()) + 2048;
  const response = await meter(original, async req => {
    const body = await req.json();
    for (const field of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) expect(body[field]).toBeUndefined();
    expect(req.tokyardMeter.outputCap).toBeNull();
    expect((await w.getUserBudget(user.id)).reserved).toBe(inputBound);
    req.tokyardMeter.onDispatch();
    req.tokyardMeter.onUsage({ prompt_tokens: 20, completion_tokens: 65536 });
    return Response.json({});
  });
  expect(response.status).toBe(200);
  expect(await w.getUserBudget(user.id)).toMatchObject({ consumed: 65556, reserved: 0 });
});

test.each(["fixed", "shared", "usage only"])("%s accepts large Responses text and rejects text above 50 MiB", async mode => {
  await w.saveProfile({
    usageOnly: mode === "usage only",
    quotaMode: mode === "shared" ? "shared" : "fixed",
    tokenLimit: 20_000_000,
    sharedTokenLimit: 20_000_000,
  }, "standard");
  const submit = size => meter(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { authorization: `Bearer ${key.key}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "openai/test", input: "x".repeat(size), max_output_tokens: 1 }),
  }), dispatch);
  const dispatch = vi.fn(async req => {
    expect((await req.json()).input.length).toBe(2 * 1024 * 1024);
    req.tokyardMeter.onDispatch();
    req.tokyardMeter.onUsage({ input_tokens: 240000, output_tokens: 1 });
    return Response.json({});
  });
  expect((await submit(2 * 1024 * 1024)).status).toBe(200);
  const tooLarge = await submit(50 * 1024 * 1024);
  expect(tooLarge.status).toBe(413);
  expect((await tooLarge.json()).error.message).toBe("Text request exceeds 50 MiB");
  expect(dispatch).toHaveBeenCalledOnce();
  expect(await w.getUserBudget(user.id)).toMatchObject({ consumed: 240001, reserved: 0 });
});

test.each(["fixed", "shared"])("%s profiles enforce configured output caps above 32K", async quotaMode => {
  await w.saveProfile({ maxOutputTokens: 131072, quotaMode, sharedTokenLimit: 1000000 }, "standard");
  const response = await meter(request(key.key, { max_completion_tokens: 200000 }), async req => {
    expect((await req.json()).max_completion_tokens).toBe(131072);
    expect(req.tokyardMeter.outputCap).toBe(131072);
    req.tokyardMeter.onDispatch();
    req.tokyardMeter.onUsage({ prompt_tokens: 10, completion_tokens: 65536 });
    return Response.json({});
  });
  expect(response.status).toBe(200);
  expect(await w.getUserBudget(user.id)).toMatchObject({ consumed: 65546, reserved: 0 });
});

test("usage-only streams settle, missing usage stays visible, and revoked keys cannot dispatch", async () => {
  await w.saveProfile({ usageOnly: true, tokenLimit: 0, dailyTokenLimit: 0 }, "standard");
  const response = await meter(request(key.key, { stream: true }), async req => {
    expect((await req.json()).stream_options.include_usage).toBe(true);
    req.tokyardMeter.onDispatch();
    req.tokyardMeter.onUsage({ prompt_tokens: 15, completion_tokens: 5 });
    return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  });
  await response.text();
  const missing = await meter(request(key.key), async req => { req.tokyardMeter.onDispatch(); return Response.json({}); });
  expect(missing.status).toBe(200);
  expect(await w.getUserBudget(user.id)).toMatchObject({ consumed: 20, inputTokens: 15, outputTokens: 5, limit: null });
  expect((await w.listWorkspaceRequests(user.id)).some(row => row.status === "uncertain")).toBe(true);
  await w.revokeWorkspaceKey(user.id, key.id);
  const dispatch = vi.fn();
  expect((await meter(request(key.key), dispatch)).status).toBe(401);
  expect(dispatch).not.toHaveBeenCalled();
});

test("output fits the smaller daily/monthly balance and daily exhaustion blocks before dispatch", async () => {
  await w.saveProfile({ dailyTokenLimit: 3000 }, "standard");
  for (const monthlyLimit of [1000000, 2500]) {
    await w.updateWorkspaceUser(user.id, { tokenLimit: monthlyLimit });
    const before = await w.getUserBudget(user.id);
    const req = request(key.key, { max_tokens: 99999 });
    const inputBound = Buffer.byteLength(await req.clone().text()) + 2048;
    const response = await meter(req, async metered => {
      expect((await metered.json()).max_tokens).toBe(Math.min(before.remaining, before.daily.remaining) - inputBound);
      metered.tokyardMeter.onDispatch();
      metered.tokyardMeter.onUsage({ input_tokens: 30, output_tokens: 7 });
      return Response.json({});
    });
    expect(response.status).toBe(200);
  }
  expect(await w.getUserBudget(user.id)).toMatchObject({ consumed: 74, reserved: 0, daily: { consumed: 74, reserved: 0 } });
  await w.updateWorkspaceUser(user.id, { dailyTokenLimit: 0 });
  const dispatch = vi.fn();
  const denied = await meter(request(key.key), dispatch);
  expect(denied.status).toBe(429);
  expect((await denied.json()).error.message).toContain("daily");
  expect(dispatch).not.toHaveBeenCalled();
});

test.each(["tokenLimit", "dailyTokenLimit"])("increasing profile %s immediately unblocks an exhausted existing key", async field => {
  await w.saveProfile({ [field]: 10000 }, "standard");
  const dispatch = vi.fn(async req => {
    req.tokyardMeter.onDispatch();
    req.tokyardMeter.onUsage({ input_tokens: 9990, output_tokens: 10 });
    return Response.json({});
  });
  expect((await meter(request(key.key), dispatch)).status).toBe(200);
  expect((await meter(request(key.key), dispatch)).status).toBe(429);
  expect(dispatch).toHaveBeenCalledTimes(1);
  await w.saveProfile({ [field]: 25000 }, "standard");
  expect((await meter(request(key.key), dispatch)).status).toBe(200);
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(await w.getUserBudget(user.id)).toMatchObject({ consumed: 20000, reserved: 0 });
});

test.each(["sharedTokenLimit", "sharedDailyTokenLimit"])("output fits %s and pool rejection explains the limiting balance", async field => {
  await w.saveProfile({ quotaMode: "shared", sharedTokenLimit: 5000, sharedDailyTokenLimit: 5000, [field]: 3000 }, "standard");
  const other = await w.createWorkspaceUser({ name: "Other", email: "other@example.test", password: "test-password-123" });
  const otherKey = await w.createWorkspaceKey(other.id, "Other client");
  const previous = await w.reserveWorkspaceTokens(otherKey.id, 500, "openai/test");
  await w.settleWorkspaceTokens(previous.id, 500);
  const before = await w.getUserBudget(user.id);
  expect(before.available).toBe(2500);
  const req = request(key.key, { max_tokens: 99999 });
  const inputBound = Buffer.byteLength(await req.clone().text()) + 2048;
  const response = await meter(req, async metered => {
    expect((await metered.json()).max_tokens).toBe(2500 - inputBound);
    metered.tokyardMeter.onDispatch();
    metered.tokyardMeter.onUsage({ prompt_tokens: 20, completion_tokens: 10 });
    return Response.json({});
  });
  expect(response.status).toBe(200);
  expect((await w.getUserBudget(user.id)).available).toBe(2470);
  const dispatch = vi.fn();
  const denied = await meter(request(key.key, { messages: [{ role: "user", content: "x".repeat(1000) }] }), dispatch);
  expect(denied.status).toBe(429);
  const message = (await denied.json()).error.message;
  for (const detail of [field === "sharedTokenLimit" ? "monthly" : "daily", "shared profile pool", "3000", "530", "2470"]) expect(message).toContain(detail);
  expect(dispatch).not.toHaveBeenCalled();
});

test("insufficient balance explains the updated limit, used tokens and minimum reservation", async () => {
  await w.saveProfile({ tokenLimit: 10000 }, "standard");
  const previous = await w.reserveWorkspaceTokens(key.id, 10000, "openai/test");
  await w.settleWorkspaceTokens(previous.id, 10000);
  await w.saveProfile({ tokenLimit: 25000 }, "standard");
  const req = request(key.key, { messages: [{ role: "user", content: "x".repeat(14000) }] });
  const required = Buffer.byteLength(await req.clone().text()) + 2048 + 1;
  const dispatch = vi.fn();
  const response = await meter(req, dispatch);
  expect(response.status).toBe(429);
  const message = (await response.json()).error.message;
  for (const detail of ["monthly", "25000", "10000", "15000", String(required), "profile"]) expect(message).toContain(detail);
  expect(dispatch).not.toHaveBeenCalled();
  expect(await w.getUserBudget(user.id)).toMatchObject({ limit: 25000, consumed: 10000, reserved: 0, remaining: 15000 });
});

test.each(["tokenLimit", "dailyTokenLimit"])("a personal %s override stays explicit after increasing its profile", async field => {
  await w.updateWorkspaceUser(user.id, { [field]: 10000 });
  await w.saveProfile({ [field]: 25000 }, "standard");
  const req = request(key.key, { messages: [{ role: "user", content: "x".repeat(10000) }] });
  const dispatch = vi.fn();
  const response = await meter(req, dispatch);
  expect(response.status).toBe(429);
  expect((await response.json()).error.message).toContain("10000 personal override limit");
  expect(dispatch).not.toHaveBeenCalled();
  await w.updateWorkspaceUser(user.id, { [field]: null });
  expect((await meter(request(key.key), async () => Response.json({}))).status).toBe(200);
});

test("stream settles at EOF; estimated or missing usage stays held", async () => {
  const response = await meter(request(key.key, { stream: true }), async req => {
    req.tokyardMeter.onDispatch();
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); req.tokyardMeter.onUsage({ prompt_tokens: 15, completion_tokens: 5 }); controller.close(); } }), { headers: { "content-type": "text/event-stream" } });
  });
  await response.text();
  expect(await w.getUserBudget(user.id)).toMatchObject({ consumed: 20, reserved: 0 });
  const unknown = await meter(request(key.key), async req => { req.tokyardMeter.onDispatch(); req.tokyardMeter.onUsage({ prompt_tokens: 15, completion_tokens: 5, estimated: true }); return Response.json({}); });
  expect(unknown.status).toBe(200);
  expect((await w.getUserBudget(user.id)).reserved).toBeGreaterThan(0);
  expect((await w.listWorkspaceRequests(user.id)).some(r => r.status === "uncertain")).toBe(true);
});

test("disconnect never refunds unknown upstream usage", async () => {
  const response = await meter(request(key.key, { stream: true }), async req => { req.tokyardMeter.onDispatch(); return new Response(new ReadableStream({ pull() {} }), { headers: { "content-type": "text/event-stream" } }); });
  await response.body.cancel();
  expect((await w.getUserBudget(user.id)).reserved).toBeGreaterThan(0);
  expect((await w.listWorkspaceRequests(user.id))[0].status).toBe("uncertain");
});

test("output cap survives translator bumps for tools, Claude thinking and Gemini bodies", async () => {
  const { adjustMaxTokens, capOutputTokens } = await import("open-sse/translator/formats/maxTokens.js");
  // Why the cap must run after translation: tools alone lift 4096 to 32000.
  expect(adjustMaxTokens({ max_tokens: 4096, tools: [{}] }, 128000)).toBe(32000);
  expect(capOutputTokens({ max_tokens: 32000, max_completion_tokens: 32000 }, 4096)).toEqual({ max_tokens: 4096, max_completion_tokens: 4096 });
  expect(capOutputTokens({ max_tokens: 101024, thinking: { type: "enabled", budget_tokens: 100000 } }, 4096)).toEqual({ max_tokens: 4096, thinking: { type: "enabled", budget_tokens: 3072 } });
  expect(capOutputTokens({ max_tokens: 64000, thinking: { type: "enabled", budget_tokens: 10000 } }, 1024)).toEqual({ max_tokens: 1024 });
  // Gemini's maxOutputTokens includes thinking, so the budget is left as sent (forcing it could undercut model minimums).
  expect(capOutputTokens({ request: { generationConfig: { maxOutputTokens: 64000, thinkingConfig: { thinkingBudget: -1 } } } }, 4096))
    .toEqual({ request: { generationConfig: { maxOutputTokens: 4096, thinkingConfig: { thinkingBudget: -1 } } } });
  expect(capOutputTokens({ max_output_tokens: 10 }, 4096)).toEqual({ max_output_tokens: 10 });
});

test("a metered cap sent as max_completion_tokens reaches Gemini, Antigravity and Ollama", async () => {
  const { openaiToGeminiRequest, openaiToAntigravityRequest } = await import("open-sse/translator/request/openai-to-gemini.js");
  const { openaiToOllamaRequest } = await import("open-sse/translator/request/openai-to-ollama.js");
  // Metering keeps the client's field name; these translators used to read only max_tokens and send no limit at all.
  const body = () => ({ model: "gemini-2.5-flash", messages: [{ role: "user", content: "Hi" }], max_completion_tokens: 100 });
  expect(openaiToGeminiRequest("gemini-2.5-flash", body(), false).generationConfig.maxOutputTokens).toBe(100);
  expect(openaiToAntigravityRequest("gemini-2.5-flash", body(), false, { email: "member@example.com" }).request.generationConfig.maxOutputTokens).toBe(100);
  expect(openaiToOllamaRequest("llama3", body(), false).options.num_predict).toBe(100);
  expect(openaiToGeminiRequest("gemini-2.5-flash", { ...body(), max_tokens: 50 }, false).generationConfig.maxOutputTokens).toBe(50);
});

test("token-dense input is rejected at admission instead of overspending the allowance", async () => {
  await w.saveProfile({ tokenLimit: 25000 }, "standard");
  // "aA" never merges under cl100k_base: 40,000 content bytes are 40,000 tokens, so only a byte bound is safe.
  const dispatch = vi.fn();
  const response = await meter(request(key.key, { model: "openai/gpt-4-turbo", messages: [{ role: "user", content: "aA".repeat(20000) }], max_tokens: 1 }), dispatch);
  expect(response.status).toBe(429);
  expect(dispatch).not.toHaveBeenCalled();
  expect(await w.getUserBudget(user.id)).toMatchObject({ consumed: 0, reserved: 0 });
});

test("local rejection releases reservation; failed or retried upstream stays held", async () => {
  await meter(request(key.key), async () => Response.json({ error: "No credentials" }, { status: 404 }));
  expect(await w.getUserBudget(user.id)).toMatchObject({ consumed: 0, reserved: 0 });
  const response = await meter(request(key.key), async req => { req.tokyardMeter.onDispatch(); throw new Error("network failed"); });
  expect(response.status).toBe(503);
  expect((await w.getUserBudget(user.id)).reserved).toBeGreaterThan(0);
  await meter(request(key.key), async req => { req.tokyardMeter.onDispatch(); req.tokyardMeter.onDispatch(); req.tokyardMeter.onUsage({ prompt_tokens: 10, completion_tokens: 2 }); return Response.json({}); });
  expect((await w.listWorkspaceRequests(user.id)).filter(r => r.status === "uncertain")).toHaveLength(2);
});

test("invalid, multimodal, stateful and smart requests fail before dispatch", async () => {
  const dispatch = vi.fn();
  for (const body of [{ n: 2 }, { max_tokens: -1 }, { model: "combo" }, { model: "smart" }, { tools: [{ type: "web_search" }] }, { previous_response_id: "resp_old" }, { messages: [{ content: [{ type: "input_image", image_url: "https://example.com/x" }] }] }]) {
    const res = await meter(request(key.key, body), dispatch);
    expect(res.status).toBeGreaterThanOrEqual(400);
  }
  expect(dispatch).not.toHaveBeenCalled();
  expect(await w.getUserBudget(user.id)).toMatchObject({ consumed: 0, reserved: 0 });
});

const imageUrl = "data:image/png;base64,iVBORw0KGgo=";
const imageBody = model => ({ model, messages: [{ role: "user", content: [{ type: "text", text: "Describe" }, { type: "image_url", image_url: { url: imageUrl } }] }] });

const jpegUrl = "data:image/jpeg;base64,/9j/";
const responsesImages = [imageUrl, jpegUrl, imageUrl].map(image_url => ({ type: "input_image", image_url }));
const responsesVisionBody = () => ({
  model: "codex/gpt-6.2-sol",
  stream: true,
  store: false,
  tool_choice: "auto",
  parallel_tool_calls: false,
  reasoning: { effort: "medium" },
  include: ["reasoning.encrypted_content"],
  prompt_cache_key: "vision-test",
  input: [
    { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "inspect", parameters: { type: "object" } }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "Compare the images" }, { ...responsesImages[0] }, { ...responsesImages[1] }] },
    { type: "message", role: "user", content: [{ ...responsesImages[2] }] },
    { type: "function_call", name: "inspect", arguments: "{}", call_id: "call_1" },
    { type: "function_call_output", call_id: "call_1", output: "ready" },
  ],
});

test.each([true, false])("the Responses route sends all Codex images in one dispatch and settles only complete usage (%s)", async (complete) => {
  await w.saveProfile({ usageOnly: true, allowedModels: ["codex/gpt-6.2-sol"] }, "standard");
  const { createProviderConnection } = await import("@/lib/localDb");
  await createProviderConnection({ provider: "codex", authType: "oauth", accessToken: "fixture", isActive: true });
  const { POST } = await import("@/app/api/v1/responses/route.js");
  const req = new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { authorization: `Bearer ${key.key}`, "user-agent": "codex-tui/0.167.1", "content-type": "application/json" },
    body: JSON.stringify(responsesVisionBody()).replaceAll("/", "\\/"),
  });
  const usage = complete ? { input_tokens: 120, output_tokens: 9, total_tokens: 129 } : { input_tokens: 120 };
  const upstream = { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [], usage } };
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) vi.stubEnv(name, "");
  providerFetch.mockResolvedValueOnce(new Response(`event: response.completed\ndata: ${JSON.stringify(upstream)}\n\n`, { headers: { "content-type": "text/event-stream" } }));
  try {
    const response = await POST(req);
    expect(response.status, response.ok ? undefined : await response.clone().text()).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(await response.text()).toContain('"type":"response.completed"');
    expect(providerFetch).toHaveBeenCalledOnce();
    const [endpoint, options] = providerFetch.mock.calls[0];
    expect(endpoint).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(options.singleAttempt).toBe(true);
    const sent = JSON.parse(options.body);
    expect(sent.input.filter(item => item.role === "user").flatMap(item => item.content).filter(part => part.type === "input_image")).toEqual(responsesImages);
    expect(sent.input[0].tools[0].name).toBe("inspect");
    expect(sent.store).toBe(false);
    const budget = await w.getUserBudget(user.id);
    if (complete) expect(budget).toMatchObject({ inputTokens: 120, outputTokens: 9, consumed: 129, reserved: 0 });
    else {
      expect(budget.consumed).toBe(0);
      expect(budget.reserved).toBeGreaterThan(0);
      expect((await w.listWorkspaceRequests(user.id))[0].status).toBe("uncertain");
    }
  } finally {
    vi.unstubAllEnvs();
    providerFetch.mockReset();
  }
});

test.each([
  ["/v1/responses", "codex"],
  ["/v1/responses", "openai"],
  ["/v1/chat/completions", "codex"],
  ["/v1/chat/completions", "openai"],
])("%s sends images returned by Figma tools via %s", async (route, provider) => {
  const isResponses = route === "/v1/responses";
  const isCodex = provider === "codex";
  const model = isCodex ? "codex/gpt-6.2-sol" : "openai/gpt-4o";
  await w.saveProfile({ usageOnly: true, allowedModels: [model] }, "standard");
  const { createProviderConnection } = await import("@/lib/localDb");
  await createProviderConnection({ provider, authType: isCodex ? "oauth" : "apikey", accessToken: "fixture", apiKey: "fixture", isActive: true });
  const { POST } = isResponses
    ? await import("@/app/api/v1/responses/route.js")
    : await import("@/app/api/v1/chat/completions/route.js");
  const screenshot = { type: "input_image", image_url: jpegUrl, detail: "auto" };
  const output = [{ type: "input_text", text: "Figma screenshot" }, screenshot];
  const call = (call_id, name) => ({ type: "function_call", call_id, name, arguments: "{}" });
  const calls = [call("call_figma", "mcp__figma__get_screenshot"), call("call_context", "mcp__figma__get_design_context")];
  const body = isResponses ? { store: false, input: [
    { type: "message", role: "user", content: [{ type: "input_text", text: "Review the design" }] },
    ...calls,
    { type: "function_call_output", call_id: "call_figma", output },
    { type: "function_call_output", call_id: "call_context", output: "Design context" },
  ] } : {
    tools: calls.map(({ name }) => ({ type: "function", function: { name, parameters: { type: "object" } } })),
    messages: [
      { role: "user", content: "Review the design" },
      { role: "assistant", content: null, tool_calls: calls.map(({ call_id, name }) => ({
        id: call_id, type: "function", function: { name, arguments: "{}" },
      })) },
      { role: "tool", tool_call_id: "call_figma", content: [
        { type: "text", text: "Figma screenshot" },
        { type: "image_url", image_url: { url: jpegUrl } },
      ] },
      { role: "tool", tool_call_id: "call_context", content: "Design context" },
    ],
  };
  const raw = JSON.stringify({ model, stream: isCodex, ...body }).replaceAll("/", "\\/");
  const req = new Request(`http://localhost${route}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key.key}`, "user-agent": "codex-tui/0.172.0", "content-type": "application/json" },
    body: raw,
  });
  const usage = { input_tokens: 120, output_tokens: 9, total_tokens: 129 };
  const completed = { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [], usage } };
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) vi.stubEnv(name, "");
  providerFetch.mockImplementationOnce(async () => {
    const encodedImageBytes = Buffer.byteLength(JSON.stringify(jpegUrl).replaceAll("/", "\\/"));
    expect((await w.getUserBudget(user.id)).reserved).toBe(Buffer.byteLength(raw) - encodedImageBytes + 2048);
    return isCodex
      ? new Response(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`, { headers: { "content-type": "text/event-stream" } })
      : Response.json({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage });
  });
  try {
    const response = await POST(req);
    expect(response.status, response.ok ? undefined : await response.clone().text()).toBe(200);
    if (isCodex) {
      expect(await response.text()).toContain(isResponses ? '"type":"response.completed"' : '"object":"chat.completion.chunk"');
    } else {
      const result = await response.json();
      if (isResponses) expect(result.object).toBe("response");
      else expect(result.choices[0].message.content).toBe("ok");
    }
    expect(providerFetch).toHaveBeenCalledOnce();
    const [endpoint, options] = providerFetch.mock.calls[0];
    expect(options.singleAttempt).toBe(true);
    const sent = JSON.parse(options.body);
    if (isCodex) {
      expect(endpoint).toBe("https://chatgpt.com/backend-api/codex/responses");
      const toolResult = sent.input.find(item => item.type === "function_call_output" && item.call_id === "call_figma");
      expect(toolResult?.output).toEqual(isResponses ? output : "Figma screenshot");
      if (!isResponses) {
        const userImages = sent.input.filter(item => item.role === "user").flatMap(item => item.content).filter(part => part.type === "input_image");
        expect(userImages).toEqual([{ ...screenshot, detail: "low" }]);
      }
    } else {
      expect(endpoint).toBe("https://api.openai.com/v1/chat/completions");
      expect(sent.messages.map(message => message.role)).toEqual(["user", "assistant", "tool", "tool", "user"]);
      expect(sent.messages[2]).toMatchObject({ tool_call_id: "call_figma", content: "Figma screenshot" });
      expect(sent.messages[3]).toMatchObject({ tool_call_id: "call_context", content: "Design context" });
      expect(sent.messages[4].content).toContainEqual({ type: "image_url", image_url: { url: jpegUrl, detail: isResponses ? "auto" : "low" } });
    }
    expect(await w.getUserBudget(user.id)).toMatchObject({ inputTokens: 120, outputTokens: 9, consumed: 129, reserved: 0 });
  } finally {
    vi.unstubAllEnvs();
    providerFetch.mockReset();
  }
});

const claudeImage = (media_type, data) => ({ type: "image", source: { type: "base64", media_type, data } });
const messagesVisionBody = model => ({
  model,
  max_tokens: 500,
  system: [{ type: "text", text: "Describe the images." }],
  tools: [{ type: "custom", name: "read", input_schema: { type: "object" } }],
  messages: [
    { role: "user", content: [claudeImage("image/png", "iVBORw0KGgo=")] },
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [claudeImage("image/jpeg", "/9j/")] }] },
  ],
});

test.each([
  ["anthropic", "claude-sonnet-4-20250514", "https://api.anthropic.com/v1/messages", false],
  ["anthropic", "claude-sonnet-4-20250514", "https://api.anthropic.com/v1/messages", true],
  ["codex", "gpt-6.1-terra", "https://chatgpt.com/backend-api/codex/responses", false],
  ["codex", "gpt-6.1-terra", "https://chatgpt.com/backend-api/codex/responses", true],
  ["codex", "gpt-6.2-sol[1m]", "https://chatgpt.com/backend-api/codex/responses", true],
  ["anthropic", "claude-opus-4-20250514", "https://api.anthropic.com/v1/messages", false],
  ["openai", "gpt-4o", "https://api.openai.com/v1/chat/completions", false],
  ["gemini", "gemini-2.5-flash", "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent", false],
])("Messages dispatches multiple images via %s/%s (%s, stream=%s)", async (provider, model, url, stream) => {
  const isCodex = provider === "codex";
  const requestedModel = `${provider}/${model}`;
  await w.saveProfile({ usageOnly: true, allowedModels: [requestedModel] }, "standard");
  const { createProviderConnection } = await import("@/lib/localDb");
  await createProviderConnection({ provider, authType: isCodex ? "oauth" : "apikey", apiKey: "fixture", accessToken: "fixture", isActive: true });
  const { POST } = await import("@/app/api/v1/messages/route.js");
  const raw = JSON.stringify({ ...messagesVisionBody(requestedModel), stream }).replaceAll("/", "\\/");
  const req = new Request("http://localhost/v1/messages", {
    method: "POST", headers: { "x-api-key": key.key, "user-agent": "claude-cli/2.1.332", "content-type": "application/json" }, body: raw,
  });
  const usage = { input_tokens: 120, output_tokens: 9 };
  const anthropic = { id: "msg_fixture", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage };
  const upstream = { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [], usage: { ...usage, total_tokens: 129 } } };
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) vi.stubEnv(name, "");
  providerFetch.mockImplementationOnce(async () => {
    const imageBytes = Buffer.byteLength(JSON.stringify("iVBORw0KGgo=")) + Buffer.byteLength(JSON.stringify("/9j/").replaceAll("/", "\\/"));
    expect((await w.getUserBudget(user.id)).reserved).toBe(Buffer.byteLength(raw) - imageBytes + 2048 + 500);
    if (provider === "openai") return Response.json({
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 120, completion_tokens: 9, total_tokens: 129 },
    });
    if (provider === "gemini") return Response.json({
      candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 9, totalTokenCount: 129 },
    });
    if (!isCodex && !stream) return Response.json(anthropic);
    const events = isCodex ? [upstream] : [
      { type: "message_start", message: { ...anthropic, content: [], stop_reason: null, usage: { input_tokens: 120, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } },
      { type: "message_stop" },
    ];
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  });
  try {
    const response = await POST(req);
    expect(response.status, response.ok ? undefined : await response.clone().text()).toBe(200);
    if (stream) {
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      expect(await response.text()).toContain('"type":"message_stop"');
    } else {
      expect((await response.json()).type).toBe("message");
    }
    expect(providerFetch).toHaveBeenCalledOnce();
    const [endpoint, options] = providerFetch.mock.calls[0];
    expect(endpoint).toBe(url);
    expect(options.singleAttempt).toBe(true);
    const sent = JSON.parse(options.body);
    if (isCodex) {
      expect(sent.input.flatMap(item => Array.isArray(item.content) ? item.content : []).filter(part => part.type === "input_image").map(part => part.image_url)).toEqual([imageUrl, jpegUrl]);
      expect(sent.max_output_tokens).toBeUndefined();
    } else if (provider === "openai") {
      const parts = sent.messages.flatMap(item => Array.isArray(item.content) ? item.content : []);
      expect(parts.filter(part => part.type === "image_url").map(part => part.image_url.url)).toEqual([imageUrl, jpegUrl]);
    } else if (provider === "gemini") {
      const inlineImages = sent.contents.flatMap(item => item.parts).flatMap(part => part.inlineData ? [part.inlineData] : []);
      expect(inlineImages).toEqual([{ mime_type: "image/png", data: "iVBORw0KGgo=" }, { mime_type: "image/jpeg", data: "/9j/" }]);
    } else {
      expect(sent.messages[0].content).toContainEqual(claudeImage("image/png", "iVBORw0KGgo="));
      expect(sent.messages[2].content[0].content).toContainEqual(claudeImage("image/jpeg", "/9j/"));
      expect(sent.max_tokens).toBe(500);
    }
    expect(await w.getUserBudget(user.id)).toMatchObject({ inputTokens: 120, outputTokens: 9, consumed: 129, reserved: 0 });
  } finally {
    vi.unstubAllEnvs();
    providerFetch.mockReset();
  }
});

test("Messages vision rejects unsupported models, remote and file images, hosted tools, and quota profiles", async () => {
  await w.saveProfile({ usageOnly: true }, "standard");
  const model = "anthropic/claude-sonnet-4-20250514";
  const dispatch = vi.fn();
  const submit = body => meter(request(key.key, body, "/v1/messages"), dispatch);
  for (const alter of [
    body => { body.messages[0].content[0].source = { type: "url", url: "https://example.com/image.png" }; },
    body => { body.messages[0].content[0].source = { type: "file", file_id: "file_test" }; },
    body => { body.tools.push({ type: "web_search_20250305", name: "web_search" }); },
    body => { body.model = "deepseek/deepseek-v4-flash"; },
  ]) {
    const body = messagesVisionBody(model);
    alter(body);
    expect((await submit(body)).status).toBe(403);
  }
  await w.saveProfile({ usageOnly: false }, "standard");
  expect((await submit(messagesVisionBody(model))).status).toBe(403);
  expect(dispatch).not.toHaveBeenCalled();
  expect((await w.getUserBudget(user.id)).reserved).toBe(0);
});

test("Responses image admission blocks URLs, extra attachments, stored state and hosted tools", async () => {
  await w.saveProfile({ usageOnly: true }, "standard");
  const dispatch = vi.fn(async () => Response.json({}));
  const submit = body => meter(new Request("http://localhost/v1/responses", {
    method: "POST", headers: { authorization: `Bearer ${key.key}` }, body: JSON.stringify(body),
  }), dispatch);
  for (const alter of [
    body => { body.input[1].content[1].image_url = "https://example.com/image.png"; },
    body => { body.input[1].content.push({ type: "input_audio", input_audio: { data: "AA==" } }); },
    body => { body.input[1].content[1].file_id = "file-test"; },
    body => { body.input.at(-1).output = [{ type: "input_image", image_url: "https://example.com/figma.png" }]; },
    body => { body.input.at(-1).output = [{ type: "input_image", file_id: "file-test" }]; },
    body => { body.input.at(-1).output = [{ type: "input_file", file_id: "file-test" }]; },
    body => { body.input.at(-1).output = [responsesImages[0]]; delete body.input.at(-1).call_id; },
    body => { body.previous_response_id = "resp_test"; },
    body => { body.store = true; },
    body => { body.input[0].tools.push({ type: "web_search" }); },
    body => { body.input.push({ type: "item_reference", id: "msg_test" }); },
  ]) {
    const body = responsesVisionBody();
    alter(body);
    expect((await submit(body)).status).toBeGreaterThanOrEqual(400);
  }
  await w.saveProfile({ usageOnly: false }, "standard");
  expect((await submit(responsesVisionBody())).status).toBe(403);
  expect(dispatch).not.toHaveBeenCalled();
  expect((await w.getUserBudget(user.id)).reserved).toBe(0);
});

test("usage-only allows registered non-OpenAI vision without inventing image tokens", async () => {
  await w.saveProfile({ usageOnly: true, tokenLimit: 0 }, "standard");
  const original = request(key.key, imageBody("gemini/gemini-2.5-flash"));
  const raw = await original.clone().text();
  const inputBound = Buffer.byteLength(raw) - Buffer.byteLength(JSON.stringify(imageUrl)) + 2048;
  const response = await meter(original, async req => {
    expect((await w.getUserBudget(user.id)).reserved).toBe(inputBound);
    expect(req.tokyardMeter.vision).toEqual({ urls: [imageUrl], provider: "gemini", model: "gemini-2.5-flash" });
    expect((await req.json()).messages[0].content[1].image_url.detail).toBe("low");
    req.tokyardMeter.onDispatch();
    req.tokyardMeter.onUsage({ prompt_tokens: 5000, completion_tokens: 10 });
    return Response.json({});
  });
  expect(response.status).toBe(200);
  expect(await w.getUserBudget(user.id)).toMatchObject({ consumed: 5010, reserved: 0 });
});

test.each(["fixed", "shared"])("%s rejects all image prompts before reservation", async quotaMode => {
  await w.saveProfile({ quotaMode, sharedTokenLimit: 1000000 }, "standard");
  const dispatch = vi.fn();
  for (const model of ["openai/gpt-4o", "gemini/gemini-2.5-flash", "openai/gpt-4"]) {
    expect((await meter(request(key.key, imageBody(model)), dispatch)).status).toBe(403);
  }
  expect(dispatch).not.toHaveBeenCalled();
  expect((await w.getUserBudget(user.id)).reserved).toBe(0);
});

test("reservation rechecks Usage only after a profile change", async () => {
  await w.saveProfile({ usageOnly: true }, "standard");
  await w.saveProfile({ usageOnly: false }, "standard");
  await expect(w.reserveWorkspaceTokens(key.id, 1, "openai/gpt-4o", true)).rejects.toMatchObject({ status: 403 });
  expect((await w.getUserBudget(user.id)).reserved).toBe(0);
});

test("decoded image sizes count all copies toward the 50 MiB limit", async () => {
  const { validateVision } = await import("@/lib/workspaceVision.js");
  const info = { provider: "openai", model: "gpt-4o" };
  const body = imageBody("openai/gpt-4o");
  const bytes = Buffer.alloc(25 * 1024 * 1024);
  Buffer.from(imageUrl.split(",")[1], "base64").copy(bytes);
  const url = `data:image/png;base64,${bytes.toString("base64")}`;
  body.messages[0].content = [
    { type: "image_url", image_url: { url } },
    { type: "image_url", image_url: { url } },
  ];
  expect(validateVision(body, "/v1/chat/completions", info)).toHaveLength(2);
  body.messages[0].content.push({ type: "image_url", image_url: { url: imageUrl } });
  expect(() => validateVision(body, "/v1/chat/completions", info)).toThrow("Images exceed 50 MiB combined");
});

test("wire and remaining text limits survive escaped image URLs", async () => {
  const dispatch = vi.fn(async () => Response.json({}));
  await w.saveProfile({ usageOnly: true }, "standard");
  const rawRequest = (raw, headers = {}) => new Request("http://localhost/v1/chat/completions", {
    method: "POST", headers: { authorization: `Bearer ${key.key}`, ...headers }, body: raw,
  });
  const body = imageBody("openai/gpt-4o");
  const [text] = body.messages[0].content;
  body.messages[0].content.push({ type: "image_url", image_url: { url: jpegUrl } });
  const escaped = () => JSON.stringify(body).replaceAll("/", "\\/");
  text.text = "x".repeat(2 * 1024 * 1024);
  expect((await meter(rawRequest(escaped()), dispatch)).status).toBe(200);
  text.text = "x".repeat(50 * 1024 * 1024);
  const textTooLarge = await meter(rawRequest(escaped()), dispatch);
  expect(textTooLarge.status).toBe(413);
  expect((await textTooLarge.json()).error.message).toBe("Text request exceeds 50 MiB");
  const bodyTooLarge = await meter(rawRequest("", { "content-length": String(100 * 1024 * 1024 + 1) }), dispatch);
  expect(bodyTooLarge.status).toBe(413);
  expect((await bodyTooLarge.json()).error.message).toBe("Request exceeds 100 MiB");
  expect(dispatch).toHaveBeenCalledOnce();
});

test("JSON-escaped image URLs reserve exactly the same as canonical URLs", async () => {
  await w.saveProfile({ usageOnly: true }, "standard");
  const base = JSON.stringify({ ...imageBody("openai/gpt-4o"), max_tokens: 1, messages: [{ role: "user", content: [{ type: "text", text: imageUrl }, { type: "image_url", image_url: { url: imageUrl } }] }] });
  const rawUrl = JSON.stringify(imageUrl);
  const escaped = rawUrl.replaceAll("/", "\\/").replace("data:", "\\u0064ata:");
  const raw = base.slice(0, base.lastIndexOf(rawUrl)) + escaped + base.slice(base.lastIndexOf(rawUrl) + rawUrl.length);
  const reserves = [];
  for (const payload of [base, raw]) {
    const req = new Request("http://localhost/v1/chat/completions", { method: "POST", headers: { authorization: `Bearer ${key.key}` }, body: payload });
    const response = await meter(req, async metered => {
      reserves.push((await w.getUserBudget(user.id)).reserved);
      expect(metered.tokyardMeter.vision.urls).toEqual([imageUrl]);
      return Response.json({});
    });
    expect(response.status).toBe(200);
  }
  expect(reserves[0]).toBe(Buffer.byteLength(base) - Buffer.byteLength(rawUrl) + 2048 + 1);
  expect(reserves[1]).toBe(reserves[0]);
});

test("persistent ledger unavailable refuses dispatch", async () => {
  const real = db.driver;
  db.driver = "sql.js";
  const dispatch = vi.fn();
  expect((await meter(request(key.key), dispatch)).status).toBe(503);
  expect(dispatch).not.toHaveBeenCalled();
  db.driver = real;
});

test.each([
  { provider: "openai", model: "gpt-4o", path: "/v1/chat/completions", kind: "HTTP 429" },
  { provider: "anthropic", model: "claude-opus-4-20250514", path: "/v1/messages", kind: "SSE overload" },
  { provider: "gemini", model: "gemini-2.5-flash", path: "/v1/chat/completions", kind: "JSON capacity" },
  { provider: "openai", model: "gpt-4o", path: "/v1/responses", kind: "translated SSE capacity" },
  { provider: "codex", model: "gpt-6.2-sol", path: "/v1/responses", kind: "vision Responses capacity" },
])("$path $kind isolates capacity from Usage-only accounting and other models", async ({ provider, model, path, kind }) => {
  await w.saveProfile({ usageOnly: true, maxConcurrent: 1, maxOutputTokens: 1, tokenLimit: 0, dailyTokenLimit: 0 }, "standard");
  // An already running request must not consume a Usage-only concurrency slot.
  await w.reserveWorkspaceTokens(key.id, 100, model);
  const { createProviderConnection } = await import("@/lib/localDb");
  const vision = kind === "vision Responses capacity";
  for (const token of ["account-a", "account-b"]) {
    await createProviderConnection({
      provider, name: token, authType: vision ? "oauth" : "apikey",
      apiKey: token, accessToken: token, isActive: true,
    });
  }
  const { POST } = path.endsWith("/responses") ? await import("@/app/api/v1/responses/route.js")
    : path.endsWith("/messages") ? await import("@/app/api/v1/messages/route.js")
      : await import("@/app/api/v1/chat/completions/route.js");
  const sse = (...events) => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream", "retry-after": "60" },
  });
  const fail = () => provider === "gemini"
    ? Response.json({ error: { status: "RESOURCE_EXHAUSTED" } }, { headers: { "retry-after": "60" } })
    : kind === "HTTP 429"
    ? Response.json({ error: { type: "rate_limit_error" } }, { status: 429, headers: { "retry-after": "60" } })
    : kind === "SSE overload"
      ? sse({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })
      : vision
        ? sse({ type: "response.failed", response: { status: "failed", error: { code: "model_at_capacity" } } })
        : sse({ error: { code: "model_at_capacity", message: "At capacity" } });
  const usage = { input_tokens: 20, output_tokens: 40, total_tokens: 60 };
  const success = () => provider === "gemini"
    ? Response.json({
        candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 40, totalTokenCount: 60 },
      })
    : provider === "anthropic"
    ? sse(
        { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", content: [], usage: { input_tokens: 20, output_tokens: 0 } } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 40 } },
        { type: "message_stop" },
      )
    : vision
      ? sse({ type: "response.completed", response: { id: "resp_fixture", output: [], status: "completed", usage } })
      : kind === "translated SSE capacity"
        ? sse({ id: "chatcmpl-fixture", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 40 } })
        : Response.json({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 20, completion_tokens: 40 } });
  const submit = (name = model) => POST(new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key.key}`, "content-type": "application/json" },
    body: JSON.stringify({
      ...(vision ? responsesVisionBody() : {
        stream: kind !== "HTTP 429",
        ...(path.endsWith("/responses") ? { input: "Hello" } : { messages: [{ role: "user", content: "Hello" }] }),
      }),
      model: `${provider}/${name}`,
    }),
  }));
  const account = index => {
    const headers = new Headers(providerFetch.mock.calls[index][1].headers);
    return headers.get("x-api-key") || headers.get("x-goog-api-key") || headers.get("authorization")?.replace(/^Bearer /i, "")
      || new URL(providerFetch.mock.calls[index][0]).searchParams.get("key");
  };
  providerFetch.mockReset();
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) vi.stubEnv(name, "");
  try {
    providerFetch.mockImplementationOnce(async () => fail());
    const failed = await submit();
    const expectedStatus = kind === "HTTP 429" ? 429 : kind === "JSON capacity" ? 503 : 200;
    expect(failed.status, failed.status >= 400 ? await failed.clone().text() : undefined).toBe(expectedStatus);
    const failureText = await failed.text();
    if (kind === "translated SSE capacity") expect(failureText).toContain('"code":"model_at_capacity"');
    expect(providerFetch).toHaveBeenCalledOnce();
    const first = account(0);
    expect(first).toMatch(/^account-[ab]$/);
    expect((await w.listWorkspaceRequests(user.id)).find(row => row.id === failed.headers.get("x-tokyard-request-id")).status).toBe("uncertain");

    providerFetch.mockImplementationOnce(async () => success());
    const next = await submit();
    expect(next.status, next.ok ? undefined : await next.clone().text()).toBe(200);
    await next.text();
    expect(providerFetch).toHaveBeenCalledTimes(2);
    expect(account(1)).toBe(first === "account-a" ? "account-b" : "account-a");
    expect(await w.getUserBudget(user.id)).toMatchObject({ consumed: 60, inputTokens: 20, outputTokens: 40, remaining: null });

    if (!vision) {
      providerFetch.mockImplementationOnce(async () => success());
      await (await submit("another-model")).text();
      expect(account(2)).toBe(first);
    }
    providerFetch.mockImplementationOnce(async () => fail());
    await (await submit()).text();
    const attempts = providerFetch.mock.calls.length;
    const unavailable = await submit();
    expect(unavailable.status).toBe(503);
    expect(Number(unavailable.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await unavailable.json()).error.message).toContain("Upstream model capacity");
    expect(providerFetch).toHaveBeenCalledTimes(attempts);
    expect(await w.getUserBudget(user.id)).toMatchObject({ consumed: vision ? 60 : 120, remaining: null });
  } finally {
    vi.unstubAllEnvs();
    providerFetch.mockReset();
  }
});

test("routing uses load and fresh latency while preserving healthy session affinity", async () => {
  const { createWorkspaceRouting } = await import("@/sse/services/workspaceRouting.js");
  const clock = vi.spyOn(performance, "now");
  const a = { id: "a" }, b = { id: "b" };
  const accounts = [a, b];
  const route = (session, keyId = "key", model = "model") => createWorkspaceRouting({
    provider: "openai", model, request: { headers: new Headers({ "session_id": session }) },
    meter: { keyId, startedAt: 0, usage: 60, dispatches: 1 }, body: { stream: true },
  });
  const complete = { status: 200, streaming: true, complete: true };
  const record = (router, account, latency) => {
    clock.mockReturnValue(0);
    router.selected(account.id);
    router.dispatched();
    clock.mockReturnValue(latency);
    router.firstResponse();
    router.finish(complete);
  };
  try {
    const active = route("active");
    active.selected(a.id);
    expect(route("new").prefer(accounts)).toBe(b);
    active.finish({ ...complete, complete: false });
    expect(route("new").prefer(accounts)).toBeNull();

    record(route("sticky"), a, 100);
    record(route("other"), b, 85);
    expect(route("sticky").prefer(accounts)).toBe(a);
    expect(route("sticky", "another-key").prefer(accounts)).toBe(b);
    expect(route("sticky", "key", "another-model").prefer(accounts)).toBeNull();

    const blocked = route("sticky");
    blocked.selected(a.id);
    expect(blocked.onUpstreamError({ type: "invalid_request_error", message: "text mentions capacity" }, 400)).toBe(false);
    expect(blocked.onUpstreamError({ code: "model_at_capacity" }, 503, new Headers({ "retry-after": "90" }))).toBe(true);
    blocked.finish({ ...complete, status: 503 });
    expect(route("sticky").eligible(accounts)).toEqual([b]);
    expect(route("sticky", "key", "another-model").eligible(accounts)).toEqual(accounts);
    expect(route("sticky").eligible(accounts, Date.now() + 91000)).toEqual(accounts);
  } finally { clock.mockRestore(); }
});
