import { getApiKeyByKey } from "./db/repos/apiKeysRepo.js";
import { getWorkspaceUser, getUserBudget, reserveWorkspaceTokens, settleWorkspaceTokens, markWorkspaceUncertain, WorkspaceError } from "./workspace.js";
import { extractClientApiKey, getKeyAccessContext, enforceKeyAccess } from "@/sse/services/keyAccess.js";
import { getModelInfo, getComboModels } from "@/sse/services/model.js";
import { canonicalizeUsage } from "open-sse/utils/usageTracking.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { isClaudeVisionPath, isResponsesVisionPath, validateVision } from "./workspaceVision.js";

const MIB = 1024 * 1024;
const MAX_TEXT_MIB = 50;
const MAX_VISION_BODY_MIB = 100;
const INPUT_OVERHEAD_TOKENS = 2048;
const UNSUPPORTED_CONTENT = new Set(["image_url", "input_image", "image", "input_audio", "audio", "video", "document", "file", "input_file"]);

async function readBounded(request, usageOnly) {
  const limit = (usageOnly ? MAX_VISION_BODY_MIB : MAX_TEXT_MIB) * MIB;
  const sizeError = usageOnly ? `Request exceeds ${MAX_VISION_BODY_MIB} MiB` : `Text request exceeds ${MAX_TEXT_MIB} MiB`;
  const encoding = request.headers.get("content-encoding");
  if (encoding && encoding.toLowerCase() !== "identity") throw new WorkspaceError("Unsupported content encoding", 415);
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) throw new WorkspaceError(sizeError, 413);
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { void reader.cancel().catch(() => {}); throw new WorkspaceError(sizeError, 413); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)); }
  catch { throw new WorkspaceError("Invalid UTF-8"); }
}

function hasUnsupportedContent(value, depth = 0, allowedImages = null) {
  if (!value || typeof value !== "object" || allowedImages?.has(value)) return false;
  if (depth > 32) throw new WorkspaceError("Request nesting exceeds 32 levels");
  if (UNSUPPORTED_CONTENT.has(value.type)) return true;
  return Object.values(value).some(v => typeof v === "object" && hasUnsupportedContent(v, depth + 1, allowedImages));
}

export async function meterWorkspaceChat(request, dispatch) {
  const presented = extractClientApiKey(request);
  if (!presented?.startsWith("ty_")) return dispatch(request);
  const startedAt = performance.now();
  let reservation, context;
  try {
    const key = await getApiKeyByKey(presented);
    if (!key?.isActive || !key.userId) throw new WorkspaceError("Invalid API key", 401);
    const user = await getWorkspaceUser(key.userId);
    const raw = await readBounded(request, user.usageOnly);
    let body;
    const imageSources = new WeakMap();
    try { body = JSON.parse(raw, !user.usageOnly ? undefined : function (key, value, context) {
      if ((key === "url" || key === "image_url" || (key === "data" && this.type === "base64")) &&
          typeof value === "string" && context?.source) imageSources.set(this, context.source);
      return value;
    }); } catch { throw new WorkspaceError("Invalid JSON"); }
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.model !== "string" || !body.model || body.model.length > 256) throw new WorkspaceError("A valid model is required");
    const unsupported = hasUnsupportedContent(body) || body.audio || body.video || body.image || (body.modalities && (!Array.isArray(body.modalities) || body.modalities.some(m => m !== "text")));
    if (unsupported && !user.usageOnly) throw new WorkspaceError("Fixed and Shared profiles support text requests only", 403);
    const path = new URL(request.url).pathname;
    const hasVisionToolValidation = unsupported && (isResponsesVisionPath(path) || isClaudeVisionPath(path));
    if (body.n !== undefined && body.n !== 1) throw new WorkspaceError("Metered requests require n = 1");
    if (!hasVisionToolValidation && body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.some(t => !t || typeof t !== "object" || (t.type && t.type !== "function") || (!t.type && typeof t.name !== "string")))) throw new WorkspaceError("Only function tools are supported for metered keys", 403);
    if (body.stream !== undefined && typeof body.stream !== "boolean") throw new WorkspaceError("stream must be a boolean");
    if (body.previous_response_id || body.conversation || body.background) throw new WorkspaceError("Metered requests require explicit text history and synchronous execution", 403);
    const { model } = stripModelContextMarker(body.model);
    const info = await getModelInfo(model);
    if (!info?.provider || info.provider === "systemone" || await getComboModels(model)) throw new WorkspaceError("Use a direct text model with metered keys; combo and smart routing are not yet supported", 403);
    let vision, textBytes = Buffer.byteLength(raw);
    if (unsupported) {
      const images = validateVision(body, path, info);
      if (hasUnsupportedContent(body, 0, new Set(images.map(image => image.imagePart)))) throw new WorkspaceError("Unsupported metered image request", 403);
      // Count non-image wire bytes; usage-only leaves unknown image tokens unestimated.
      for (const { sourceOwner } of images) {
        const encodedImage = imageSources.get(sourceOwner);
        if (!encodedImage) throw new WorkspaceError("Image source unavailable on this runtime", 403);
        textBytes -= Buffer.byteLength(encodedImage);
      }
      vision = { urls: images.map(image => image.url), provider: info.provider, model: info.model };
    }
    if (textBytes > MAX_TEXT_MIB * MIB) throw new WorkspaceError(`Text request exceeds ${MAX_TEXT_MIB} MiB`, 413);
    const inputBound = textBytes + INPUT_OVERHEAD_TOKENS;
    const denied = await enforceKeyAccess(await getKeyAccessContext(request), body.model);
    if (denied) return denied;
    for (const field of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
      if (body[field] !== undefined && (!Number.isSafeInteger(body[field]) || body[field] < 1)) throw new WorkspaceError(`${field} must be a positive integer`);
    }
    const requestedOutput = body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens ?? user.maxOutputTokens;
    let output = requestedOutput;
    if (!user.usageOnly) {
      const budget = await getUserBudget(user.id);
      const balances = [
        ["monthly", user.tokenLimitOverride === null ? "profile" : "personal override", budget],
        ["daily", user.dailyTokenLimitOverride === null ? "profile" : "personal override", budget.daily],
        ...(budget.shared ? [["monthly", "shared profile pool", budget.shared], ["daily", "shared profile pool", budget.shared.daily]] : []),
      ].filter(([, , balance]) => balance.remaining !== null);
      const limitingBalance = balances.reduce((smallest, entry) => !smallest || entry[2].remaining <= smallest[2].remaining ? entry : smallest, null);
      const remaining = limitingBalance?.[2].remaining ?? Infinity;
      output = Math.min(requestedOutput, user.maxOutputTokens, remaining - inputBound);
      if (output !== null && output < 1) {
        const [period, source, balance] = limitingBalance;
        throw new WorkspaceError(`Insufficient ${period} token allowance for this request: ${balance.remaining} remaining (${balance.limit} ${source} limit, ${balance.consumed} used, ${balance.reserved} held); at least ${inputBound + 1} required. Reduce request history or increase the ${period} ${source} limit.`, 429);
      }
    }
    const field = path.endsWith("/responses") || path.startsWith("/codex/") ? "max_output_tokens" : body.max_completion_tokens !== undefined ? "max_completion_tokens" : "max_tokens";
    if (output !== null) {
      for (const name of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) delete body[name];
      body[field] = output;
    }
    if (body.stream === true && path.endsWith("/chat/completions")) body.stream_options = { ...body.stream_options, include_usage: true };
    // With no client output limit, usage-only holds contain the input estimate only.
    reservation = await reserveWorkspaceTokens(key.id, inputBound + (output ?? 0), body.model, Boolean(vision));
    context = {
      keyId: key.id, requestId: reservation.id, startedAt, dispatches: 0, usage: null, breakdown: null, outputCap: output, ...(vision && { vision }),
      onDispatch() { this.dispatches += 1; this.routing?.dispatched(); },
      onUsage(usage) {
        if (usage?.estimated) return;
        if (!usage || ![usage.prompt_tokens ?? usage.input_tokens, usage.completion_tokens ?? usage.output_tokens].every(n => Number.isSafeInteger(n) && n >= 0)) return;
        const normalized = canonicalizeUsage(usage);
        if (!normalized) return;
        const input = normalized.prompt_tokens, output = normalized.completion_tokens;
        if ([input, output].every(n => Number.isSafeInteger(n) && n >= 0)) {
          this.usage = Math.max(input + output, Number.isSafeInteger(usage.total_tokens) ? usage.total_tokens : 0);
          this.breakdown = { inputTokens: input, outputTokens: output };
        }
      },
    };
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    const metered = new Request(request.url, { method: request.method, headers, body: JSON.stringify(body), signal: request.signal });
    metered.tokyardMeter = context;
    let finished = null, status, streaming;
    const finish = (reason) => finished ||= (async () => {
      context.routing?.finish({ status, streaming, complete: !reason });
      if (context.usage !== null && context.dispatches <= 1) await settleWorkspaceTokens(reservation.id, context.usage, "provider", null, null, context.breakdown);
      else if (context.dispatches === 0) await settleWorkspaceTokens(reservation.id, 0, "local");
      else await markWorkspaceUncertain(reservation.id, reason || "No reliable final usage; reservation remains held for reconciliation");
    })();
    const response = await dispatch(metered);
    status = response.status;
    streaming = response.headers.get("content-type")?.includes("text/event-stream") ?? false;
    const responseHeaders = new Headers(response.headers);
    responseHeaders.set("X-TokYard-Request-Id", reservation.id);
    responseHeaders.set("Cache-Control", "no-store");
    if (!response.body) { await finish(); return new Response(null, { status: response.status, headers: responseHeaders }); }
    if (!streaming) {
      const bytes = await new Response(response.body).arrayBuffer().catch(() => null);
      if (bytes) context.routing?.firstResponse();
      await finish(bytes ? undefined : "Could not read provider response");
      if (!bytes) throw new Error("Could not read provider response");
      return new Response(bytes, { status: response.status, headers: responseHeaders });
    }
    const reader = response.body.getReader();
    const stream = new ReadableStream({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) { await finish(); controller.close(); }
          else { context.routing?.firstResponse(); controller.enqueue(value); }
        } catch (error) {
          try { await finish("Stream failed before final usage was available"); } catch {}
          controller.error(error);
        }
      },
      async cancel(reason) {
        try { await reader.cancel(reason); }
        finally { await finish("Client disconnected before final usage was available"); }
      },
    });
    return new Response(stream, { status: response.status, headers: responseHeaders });
  } catch (error) {
    context?.routing?.finish({ status: 503, complete: false });
    if (reservation) {
      try {
        if (context?.dispatches === 0) await settleWorkspaceTokens(reservation.id, 0, "local");
        else await markWorkspaceUncertain(reservation.id, "Request failed; usage requires reconciliation");
      } catch (ledgerError) { console.error("[TokYard] Reservation remains held", reservation.id, ledgerError.message); }
    }
    const status = error instanceof WorkspaceError ? error.status : 503;
    return Response.json({ error: { message: error instanceof WorkspaceError ? error.message : "Metered request failed; reserved tokens remain protected", type: "tokyard_error" } }, { status, headers: { "Cache-Control": "no-store" } });
  }
}
