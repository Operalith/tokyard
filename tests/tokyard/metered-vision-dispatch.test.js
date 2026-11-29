import { afterEach, expect, test, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(), appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}), saveRequestUsage: vi.fn(async () => {}),
}));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

import "open-sse/index.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { saveRequestDetail } from "@/lib/usageDb.js";

const url = "data:image/png;base64,aGVsbG8=";
const model = "claude-sonnet-4-20250514";
const body = () => ({ model: `anthropic/${model}`, stream: false, messages: [{ role: "user", content: [{ type: "text", text: "describe" }, { type: "image_url", image_url: { url, detail: "low" } }] }] });
const jpegUrl = "data:image/jpeg;base64,/9j/";
const vision = { provider: "anthropic", model, urls: [url] };
const run = (extra = {}) => handleChatCore({ body: body(), modelInfo: { provider: "anthropic", model }, credentials: { apiKey: "test" }, vision, ...extra });

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

test("routes all admitted images through provider translator without retaining bodies", async () => {
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) vi.stubEnv(name, "");
  proxyAwareFetch.mockResolvedValue(new Response(JSON.stringify({ id: "msg", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 2 } }), { headers: { "content-type": "application/json" } }));
  const onDispatch = vi.fn(), onUsage = vi.fn();
  const input = body();
  input.messages[0].content.push({ type: "image_url", image_url: { url: jpegUrl } }, { type: "image_url", image_url: { url } });
  const result = await run({
    body: input, vision: { ...vision, urls: [url, jpegUrl, url] },
    onDispatch, onUsage, outputTokenCap: 20, headroomEnabled: true, pxpipeEnabled: true,
  });
  expect(result.success).toBe(true);
  const [endpoint, options] = proxyAwareFetch.mock.calls[0];
  expect(endpoint).toBe("https://api.anthropic.com/v1/messages");
  const outgoing = JSON.parse(options.body);
  expect(outgoing.messages[0].content.filter(part => part.type === "image").map(part => part.source)).toEqual([
    { type: "base64", media_type: "image/png", data: "aGVsbG8=" },
    { type: "base64", media_type: "image/jpeg", data: "/9j/" },
    { type: "base64", media_type: "image/png", data: "aGVsbG8=" },
  ]);
  expect(outgoing.max_tokens).toBeLessThanOrEqual(20);
  expect(onDispatch).toHaveBeenCalledOnce();
  expect(onUsage).toHaveBeenCalled();
  expect(saveRequestDetail).not.toHaveBeenCalled();
});

test.each([false, undefined])("usage-only OpenAI vision returns JSON and records usage with stream=%s", async (stream) => {
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) vi.stubEnv(name, "");
  const model = "gpt-4o", provider = "openai";
  const input = { ...body(), model: `${provider}/${model}`, max_tokens: 20, stream };
  const usage = { prompt_tokens: 110, completion_tokens: 2, total_tokens: 112 };
  const onDispatch = vi.fn(), onUsage = vi.fn();
  proxyAwareFetch.mockResolvedValue(Response.json({
    choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage,
  }));
  const result = await run({
    body: input,
    modelInfo: { model, provider },
    vision: { ...vision, provider, model },
    clientRawRequest: { headers: { accept: "*/*" } },
    outputTokenCap: 20,
    onDispatch,
    onUsage,
  });
  expect(result.success).toBe(true);
  expect(proxyAwareFetch).toHaveBeenCalledOnce();
  const [endpoint, options] = proxyAwareFetch.mock.calls[0];
  expect(endpoint).toBe("https://api.openai.com/v1/chat/completions");
  expect(options.singleAttempt).toBe(true);
  const outgoing = JSON.parse(options.body);
  expect(outgoing.stream).toBe(stream);
  expect(outgoing.max_completion_tokens).toBe(20);
  expect(outgoing.messages[0].content[1].image_url).toEqual({ url, detail: "low" });
  expect(result.response.headers.get("content-type")).toContain("application/json");
  expect((await result.response.json()).choices[0].message.content).toBe("ok");
  expect(onDispatch).toHaveBeenCalledOnce();
  expect(onUsage).toHaveBeenCalledExactlyOnceWith(usage);
  expect(saveRequestDetail).not.toHaveBeenCalled();
});

test("rejects missing images and route mismatch before dispatch", async () => {
  const onDispatch = vi.fn();
  expect((await run({ body: { ...body(), messages: [] }, onDispatch })).success).toBe(false);
  expect((await run({ vision: { ...vision, urls: [url, jpegUrl] }, onDispatch })).success).toBe(false);
  expect((await run({ vision: { ...vision, urls: [url, url] }, onDispatch })).success).toBe(false);
  expect((await run({ vision: { ...vision, model: "wrong" }, onDispatch })).success).toBe(false);
  expect(onDispatch).not.toHaveBeenCalled();
  expect(proxyAwareFetch).not.toHaveBeenCalled();
});
