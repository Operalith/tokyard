import { IMAGE_SIGNATURES } from "open-sse/config/mediaConfig.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { OPENAI_BLOCK, RESPONSES_ITEM, ROLE } from "open-sse/translator/schema/index.js";
import { WorkspaceError } from "./workspace.js";

const IMAGE_LIMIT = 4 * 1024 * 1024;
const chatFields = ["model", "messages", "max_tokens", "max_completion_tokens", "stream", "stream_options", "n"];
const responsesFields = [
  "model", "input", "instructions", "tools", "tool_choice", "parallel_tool_calls",
  "reasoning", "store", "stream", "stream_options", "include", "service_tier",
  "prompt_cache_key", "prompt_cache_options", "text", "client_metadata", "max_output_tokens",
];
const messageRoles = [ROLE.SYSTEM, ROLE.DEVELOPER, ROLE.USER, ROLE.ASSISTANT];
const historyTypes = new Set([
  RESPONSES_ITEM.FUNCTION_CALL, RESPONSES_ITEM.FUNCTION_CALL_OUTPUT,
  RESPONSES_ITEM.CUSTOM_TOOL_CALL, RESPONSES_ITEM.CUSTOM_TOOL_CALL_OUTPUT, RESPONSES_ITEM.REASONING,
]);
const only = (object, keys) => object && typeof object === "object" && !Array.isArray(object) && Object.keys(object).every(key => keys.includes(key));

export function isResponsesVisionPath(path) {
  return ["/v1/responses", "/api/v1/responses", "/responses"].includes(path);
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

function findChatImage(body, reject) {
  if (!only(body, chatFields) || !Array.isArray(body.messages)) reject();
  if (body.stream_options !== undefined && (!only(body.stream_options, ["include_usage"]) || typeof body.stream_options.include_usage !== "boolean")) reject();
  let imagePart;
  for (const message of body.messages) {
    if (!only(message, ["role", "content"]) || !messageRoles.includes(message.role)) reject();
    if (typeof message.content === "string") continue;
    if (!Array.isArray(message.content) || message.role !== ROLE.USER) reject();
    for (const part of message.content) {
      if (only(part, ["type", "text"]) && part.type === OPENAI_BLOCK.TEXT && typeof part.text === "string") continue;
      if (imagePart || !only(part, ["type", "image_url"]) || part.type !== OPENAI_BLOCK.IMAGE_URL || !only(part.image_url, ["url", "detail"]) || ![undefined, "low"].includes(part.image_url.detail) || typeof part.image_url.url !== "string") reject();
      imagePart = part;
    }
  }
  if (!imagePart) reject();
  imagePart.image_url.detail = "low";
  return { url: imagePart.image_url.url, imagePart, urlOwner: imagePart.image_url };
}

function findResponsesImage(body, reject) {
  if (!only(body, responsesFields) || !Array.isArray(body.input) || (body.store !== undefined && body.store !== false)) reject();
  if (body.tools != null) validateClientTools(body.tools, reject);
  body.store = false;
  let imagePart;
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
    if (historyTypes.has(item?.type)) continue;
    if (!item || (item.type !== undefined && item.type !== RESPONSES_ITEM.MESSAGE) || !messageRoles.includes(item.role)) reject();
    if (typeof item.content === "string") continue;
    if (!Array.isArray(item.content)) reject();
    for (const part of item.content) {
      if ([RESPONSES_ITEM.INPUT_TEXT, RESPONSES_ITEM.OUTPUT_TEXT].includes(part?.type) && typeof part.text === "string") continue;
      if (imagePart || item.role !== ROLE.USER || !only(part, ["type", "image_url", "detail"]) ||
        part.type !== RESPONSES_ITEM.INPUT_IMAGE || typeof part.image_url !== "string" ||
        ![undefined, "low", "auto", "high", "original"].includes(part.detail)) reject();
      imagePart = part;
    }
  }
  if (!imagePart) reject();
  return { url: imagePart.image_url, imagePart, urlOwner: imagePart };
}

export function validateVision(body, path, info) {
  const reject = () => { throw new WorkspaceError("Unsupported metered image request: use one inline PNG or JPEG with a registered vision model on Chat Completions or Responses", 403); };
  const responses = isResponsesVisionPath(path);
  const chat = ["/v1/chat/completions", "/api/v1/chat/completions"].includes(path);
  // ponytail: dynamically discovered models need audited provider-scoped metadata first.
  if ((!chat && !responses) || !getModelsByProviderId(info.provider).some(m => m.id === info.model && (!m.kind || m.kind === "imageToText")) || !getCapabilitiesForModel(info.provider, info.model).vision) reject();
  const validated = responses ? findResponsesImage(body, reject) : findChatImage(body, reject);
  const { url } = validated;
  if (!url) reject();
  const match = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
  if (!match || match[2].length % 4) throw new WorkspaceError("Expected a base64 PNG or JPEG data URL", 400);
  if (Buffer.byteLength(match[2], "base64") > IMAGE_LIMIT) throw new WorkspaceError("Image exceeds 4 MiB", 413);
  const bytes = Buffer.from(match[2], "base64");
  const { sig } = IMAGE_SIGNATURES.find(s => s.mime === match[1]);
  if (bytes.toString("base64") !== match[2] || !sig.every((b, i) => bytes[i] === b)) throw new WorkspaceError("Invalid image encoding or MIME signature", 400);
  return validated;
}
