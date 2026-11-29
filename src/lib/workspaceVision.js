import { IMAGE_SIGNATURES } from "open-sse/config/mediaConfig.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { moveToolImagesToUserMessages } from "open-sse/translator/formats/openai.js";
import { CLAUDE_BLOCK, OPENAI_BLOCK, RESPONSES_ITEM, ROLE } from "open-sse/translator/schema/index.js";
import { WorkspaceError } from "./workspace.js";

const MAX_IMAGE_MIB = 50;
const chatFields = [
  "model", "messages", "max_tokens", "max_completion_tokens", "stream", "stream_options", "n",
  "tools", "tool_choice", "parallel_tool_calls",
];
const responsesFields = [
  "model", "input", "instructions", "tools", "tool_choice", "parallel_tool_calls",
  "reasoning", "store", "stream", "stream_options", "include", "service_tier",
  "prompt_cache_key", "prompt_cache_options", "text", "client_metadata", "max_output_tokens",
];
const claudeFields = [
  "model", "messages", "max_tokens", "stream", "system", "metadata", "tools", "tool_choice",
  "thinking", "output_config", "output_format", "temperature", "top_p", "top_k",
  "stop_sequences", "service_tier", "speed", "context_management", "cache_control",
];
const claudeHistoryTypes = new Set([
  CLAUDE_BLOCK.TEXT, CLAUDE_BLOCK.TOOL_USE, CLAUDE_BLOCK.TOOL_RESULT,
  CLAUDE_BLOCK.THINKING, CLAUDE_BLOCK.REDACTED_THINKING,
]);
const messageRoles = [ROLE.SYSTEM, ROLE.DEVELOPER, ROLE.USER, ROLE.ASSISTANT];
const toolOutputTypes = new Set([RESPONSES_ITEM.FUNCTION_CALL_OUTPUT, RESPONSES_ITEM.CUSTOM_TOOL_CALL_OUTPUT]);
const historyTypes = new Set([
  RESPONSES_ITEM.FUNCTION_CALL, RESPONSES_ITEM.CUSTOM_TOOL_CALL, RESPONSES_ITEM.REASONING,
]);
const only = (object, keys) => object && typeof object === "object" && !Array.isArray(object) && Object.keys(object).every(key => keys.includes(key));

export function isResponsesVisionPath(path) {
  return ["/v1/responses", "/api/v1/responses", "/responses"].includes(path);
}

export function isClaudeVisionPath(path) {
  return ["/v1/messages", "/api/v1/messages"].includes(path);
}

function validateClientTools(tools, reject) {
  if (!Array.isArray(tools)) reject();
  for (const tool of tools) {
    if (tool?.type === "namespace") {
      if (typeof tool.name !== "string" || !Array.isArray(tool.tools) || tool.tools.some(t => t?.type === "namespace")) reject();
      validateClientTools(tool.tools, reject);
    } else if ([OPENAI_BLOCK.FUNCTION, "custom"].includes(tool?.type)) {
      if (typeof tool.name !== "string" || !tool.name.trim()) reject();
    } else if (tool?.type === "tool_search" && tool.execution === "client") {
      continue;
    } else {
      reject();
    }
  }
}

function findChatImages(body, reject) {
  if (!only(body, chatFields) || !Array.isArray(body.messages)) reject();
  if (body.stream_options !== undefined && (!only(body.stream_options, ["include_usage"]) || typeof body.stream_options.include_usage !== "boolean")) reject();
  const images = [];
  for (const message of body.messages) {
    const role = message?.role;
    if (role === ROLE.TOOL) {
      if (!only(message, ["role", "content", "tool_call_id"]) ||
          typeof message.tool_call_id !== "string" || !message.tool_call_id.trim()) reject();
    } else if (role === ROLE.ASSISTANT && message.tool_calls !== undefined) {
      if (!only(message, ["role", "content", "tool_calls"]) || !Array.isArray(message.tool_calls) ||
          message.tool_calls.some(call => call?.type !== OPENAI_BLOCK.FUNCTION || typeof call.id !== "string" ||
            typeof call.function?.name !== "string" || typeof call.function?.arguments !== "string")) reject();
      if (message.content == null) continue;
    } else if (!messageRoles.includes(role) || !only(message, ["role", "content"])) {
      reject();
    }
    if (typeof message.content === "string") continue;
    if (!Array.isArray(message.content)) reject();
    for (const part of message.content) {
      if (only(part, ["type", "text"]) && part.type === OPENAI_BLOCK.TEXT && typeof part.text === "string") continue;
      if ((role !== ROLE.USER && role !== ROLE.TOOL) || !only(part, ["type", "image_url"]) || part.type !== OPENAI_BLOCK.IMAGE_URL ||
          !only(part.image_url, ["url", "detail"]) || ![undefined, "low"].includes(part.image_url.detail) || typeof part.image_url.url !== "string") reject();
      part.image_url.detail = "low";
      images.push({ url: part.image_url.url, imagePart: part, sourceOwner: part.image_url });
    }
  }
  body.messages = moveToolImagesToUserMessages(body.messages);
  return images;
}

function findResponsesImages(body, reject) {
  if (!only(body, responsesFields) || !Array.isArray(body.input) || (body.store !== undefined && body.store !== false)) reject();
  if (body.tools != null) validateClientTools(body.tools, reject);
  body.store = false;
  const images = [];
  function addImage(part) {
    if (!only(part, ["type", "image_url", "detail"]) || part.type !== RESPONSES_ITEM.INPUT_IMAGE ||
        typeof part.image_url !== "string" || ![undefined, "low", "auto", "high", "original"].includes(part.detail)) reject();
    images.push({ url: part.image_url, imagePart: part, sourceOwner: part });
  }
  for (const item of body.input) {
    if (item?.type === RESPONSES_ITEM.ADDITIONAL_TOOLS) {
      if (item.role !== ROLE.DEVELOPER) reject();
      validateClientTools(item.tools, reject);
      continue;
    }
    if (item?.type === "tool_search_call" || item?.type === "tool_search_output") {
      if (item.execution !== "client") reject();
      if (item.type === "tool_search_output") validateClientTools(item.tools, reject);
      continue;
    }
    if (toolOutputTypes.has(item?.type)) {
      if (Array.isArray(item.output)) {
        for (const part of item.output) {
          if (part?.type !== RESPONSES_ITEM.INPUT_IMAGE) continue;
          if (typeof item.call_id !== "string" || !item.call_id.trim()) reject();
          addImage(part);
        }
      }
      continue;
    }
    if (historyTypes.has(item?.type)) continue;
    if (!item || (item.type !== undefined && item.type !== RESPONSES_ITEM.MESSAGE) || !messageRoles.includes(item.role)) reject();
    if (typeof item.content === "string") continue;
    if (!Array.isArray(item.content)) reject();
    for (const part of item.content) {
      if ([RESPONSES_ITEM.INPUT_TEXT, RESPONSES_ITEM.OUTPUT_TEXT].includes(part?.type) && typeof part.text === "string") continue;
      if (item.role !== ROLE.USER) reject();
      addImage(part);
    }
  }
  return images;
}

function findClaudeImages(body, reject) {
  if (!only(body, claudeFields) || !Array.isArray(body.messages)) reject();
  if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.some(tool =>
    ![undefined, "custom"].includes(tool?.type) || typeof tool?.name !== "string" || !tool.name.trim()
  ))) reject();

  const images = [];
  function addImage(part) {
    const { source, cache_control: cache } = part;
    if (!only(part, ["type", "source", "cache_control"]) || !only(source, ["type", "media_type", "data"]) ||
        source.type !== "base64" || !["image/png", "image/jpeg"].includes(source.media_type) || typeof source.data !== "string") reject();
    if (cache !== undefined && (!only(cache, ["type", "ttl", "scope"]) || cache.type !== "ephemeral" ||
        (cache.ttl !== undefined && typeof cache.ttl !== "string") || (cache.scope !== undefined && typeof cache.scope !== "string"))) reject();
    images.push({ url: `data:${source.media_type};base64,${source.data}`, imagePart: part, sourceOwner: source });
  }
  for (const message of body.messages) {
    if (!only(message, ["role", "content"]) || !messageRoles.includes(message.role)) reject();
    if (typeof message.content === "string") continue;
    if (!Array.isArray(message.content)) reject();
    for (const part of message.content) {
      if (part?.type === CLAUDE_BLOCK.IMAGE && message.role === ROLE.USER) {
        addImage(part);
      } else if (part?.type === CLAUDE_BLOCK.TOOL_RESULT && message.role === ROLE.USER && Array.isArray(part.content)) {
        for (const result of part.content) {
          if (result?.type === CLAUDE_BLOCK.IMAGE) addImage(result);
          else if (result?.type !== CLAUDE_BLOCK.TEXT) reject();
        }
      } else if (!claudeHistoryTypes.has(part?.type)) {
        reject();
      }
    }
  }
  return images;
}

export function validateVision(body, path, info) {
  const reject = () => { throw new WorkspaceError("Unsupported metered image request: use inline PNG or JPEG images with a registered vision model on Chat Completions, Responses, or Anthropic Messages", 403); };
  const responses = isResponsesVisionPath(path);
  const claude = isClaudeVisionPath(path);
  const chat = ["/v1/chat/completions", "/api/v1/chat/completions"].includes(path);
  // ponytail: dynamically discovered models need audited provider-scoped metadata first.
  if ((!chat && !responses && !claude) || !getModelsByProviderId(info.provider).some(m => m.id === info.model && (!m.kind || m.kind === "imageToText")) || !getCapabilitiesForModel(info.provider, info.model).vision) reject();
  const findImages = responses ? findResponsesImages : claude ? findClaudeImages : findChatImages;
  const images = findImages(body, reject);
  if (!images.length) reject();
  let totalBytes = 0;
  for (const { url } of images) {
    const match = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
    if (!match || match[2].length % 4) throw new WorkspaceError("Expected a base64 PNG or JPEG data URL", 400);
    totalBytes += Buffer.byteLength(match[2], "base64");
    if (totalBytes > MAX_IMAGE_MIB * 1024 * 1024) throw new WorkspaceError(`Images exceed ${MAX_IMAGE_MIB} MiB combined`, 413);
    const bytes = Buffer.from(match[2], "base64");
    const { sig } = IMAGE_SIGNATURES.find(s => s.mime === match[1]);
    if (!sig.every((b, i) => bytes[i] === b) || bytes.toString("base64") !== match[2]) throw new WorkspaceError("Invalid image encoding or MIME signature", 400);
  }
  return images;
}
