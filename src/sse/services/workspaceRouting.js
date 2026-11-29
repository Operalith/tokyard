import { MAX_RATE_LIMIT_COOLDOWN_MS, TRANSIENT_COOLDOWN_MS } from "open-sse/config/errorConfig.js";
import { extractClientSessionId } from "open-sse/utils/sessionManager.js";
import { resolveProviderId } from "@/shared/constants/providers.js";
import * as log from "../utils/logger.js";

const HISTORY_TTL_MS = 15 * 60_000;
const MAX_ENTRIES = 4096;
const CAPACITY_CODES = new Set([
  "429", "529", "capacity_exceeded", "model_at_capacity", "model_overloaded", "overloaded", "overloaded_error",
  "rate_limit_error", "rate_limit_exceeded", "ratelimitexceeded", "resource_exhausted",
  "too_many_requests", "toomanyrequests", "usage_limit_reached",
]);
const CAPACITY_MESSAGE = /^selected model is at capacity(?:\.\s*please try a different model)?\.?$/i;

// ponytail: process-local routing hints. Share them across replicas if routing needs cross-instance coordination.
const cooldowns = new Map();
const timings = new Map();
const sessions = new Map();
const inFlight = new Map();

function remember(map, key, value) {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_ENTRIES) map.delete(map.keys().next().value);
}

export function createWorkspaceRouting({ meter, provider, model, request, body }) {
  const providerId = resolveProviderId(provider);
  const scope = JSON.stringify([providerId, model]);
  const session = extractClientSessionId(request.headers, body, providerId, false);
  const sessionKey = session && JSON.stringify([meter.keyId, scope, session]);
  const mode = body.stream === undefined ? "default" : body.stream ? "stream" : "json";
  const accountKey = id => JSON.stringify([providerId, id]);
  const modelKey = id => JSON.stringify([scope, id]);
  const timingKey = id => JSON.stringify([scope, id, mode]);
  const load = id => inFlight.get(accountKey(id)) ?? 0;
  const freshTiming = (id, now) => {
    const sample = timings.get(timingKey(id));
    return sample?.until > now ? sample.ms : null;
  };
  let connectionId, dispatchedAt, firstResponseAt, upstreamError = false, capacity = false;

  return {
    retryAt: null,
    eligible(connections, now = Date.now()) {
      this.retryAt = null;
      return connections.filter(({ id }) => {
        const key = modelKey(id);
        const until = cooldowns.get(key);
        if (!until || until <= now) {
          cooldowns.delete(key);
          return true;
        }
        this.retryAt = Math.min(this.retryAt ?? Infinity, until);
        return false;
      });
    },
    prefer(connections) {
      if (connections.length < 2) return null;
      const now = Date.now();
      const minLoad = Math.min(...connections.map(({ id }) => load(id)));
      const leastBusy = connections.filter(({ id }) => load(id) === minLoad);
      const sampled = leastBusy
        .map(connection => ({ connection, ms: freshTiming(connection.id, now) }))
        .filter(({ ms }) => ms !== null)
        .sort((a, b) => a.ms - b.ms);
      const affinity = sessions.get(sessionKey);
      const sticky = affinity?.until > now && leastBusy.find(({ id }) => id === affinity.id);
      const stickyMs = sticky ? freshTiming(sticky.id, now) : null;
      if (sticky && (stickyMs === null || stickyMs <= (sampled[0]?.ms ?? Infinity) * 1.25)) return sticky;
      if (sampled.length > 1 && sampled[0].ms < sampled.at(-1).ms) return sampled[0].connection;
      return leastBusy.length === 1 ? leastBusy[0] : null;
    },
    selected(id) {
      connectionId = id;
      inFlight.set(accountKey(id), load(id) + 1);
    },
    dispatched() { dispatchedAt ??= performance.now(); },
    firstResponse() { firstResponseAt ??= performance.now(); },
    onUpstreamError(error, status, headers, resetsAtMs) {
      upstreamError = true;
      const message = typeof error === "string" ? error : error?.message;
      const capacityCode = [status, error?.code, error?.type, error?.status].some(value =>
        value === 429 || value === 529 || (typeof value === "string" && CAPACITY_CODES.has(value.toLowerCase())));
      if (!capacityCode && !(typeof message === "string" && CAPACITY_MESSAGE.test(message.trim()))) return false;
      capacity = true;
      const now = Date.now();
      const retryAfter = headers?.get("retry-after");
      const delay = retryAfter && (/^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now);
      const elapsed = Math.max(resetsAtMs - now || 0, delay || 0) || TRANSIENT_COOLDOWN_MS;
      const key = modelKey(connectionId);
      remember(cooldowns, key, Math.max(cooldowns.get(key) || 0, now + Math.min(elapsed, MAX_RATE_LIMIT_COOLDOWN_MS)));
      return true;
    },
    finish({ status, streaming, complete }) {
      if (!connectionId) return;
      const id = connectionId;
      connectionId = null;
      const active = load(id) - 1;
      if (active > 0) inFlight.set(accountKey(id), active);
      else inFlight.delete(accountKey(id));

      const firstResponseMs = firstResponseAt != null && dispatchedAt != null ? firstResponseAt - dispatchedAt : null;
      const verified = meter.usage !== null && meter.dispatches === 1;
      if (complete && status >= 200 && status < 300 && !upstreamError && verified && firstResponseMs !== null) {
        const now = Date.now();
        const previous = freshTiming(id, now);
        const ms = previous === null ? firstResponseMs : previous * 0.75 + firstResponseMs * 0.25;
        remember(timings, timingKey(id), { ms, until: now + HISTORY_TTL_MS });
        if (sessionKey) remember(sessions, sessionKey, { id, until: now + HISTORY_TTL_MS });
      }
      log.info("WORKSPACE_ROUTING", "Request finished", {
        requestId: meter.requestId, provider: providerId, model, connectionId: id, status, streaming, complete, capacity,
        usageVerified: verified,
        preDispatchMs: dispatchedAt == null ? null : Math.round(dispatchedAt - meter.startedAt),
        firstResponseMs: firstResponseMs == null ? null : Math.round(firstResponseMs),
        totalMs: Math.round(performance.now() - meter.startedAt),
      });
    },
  };
}
