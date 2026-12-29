import { RecycleError, errorDetails } from "./lib/errors.js";
import { SessionRecycleService } from "./lib/service.js";

export const name = "dsh-session-record-recycle";
export const inject = ["webServer"];

const API_PREFIX = "/dsh-session-record-recycle/api";
const MAX_BODY_BYTES = 64 * 1024;

function sendJson(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function getService(ctx, serviceName) {
  try {
    if (typeof ctx.get === "function") {
      const value = ctx.get(serviceName);
      if (value !== undefined && value !== null) return value;
    }
    return ctx[serviceName];
  } catch {
    return ctx[serviceName];
  }
}

/**
 * The caller must already have passed `auth: "required"`. New WebServer
 * supplies the admitted Peer explicitly; the older two-argument API is
 * supported only by asking its Connection service to admit the request.
 */
function authenticate(req, ctx, peer) {
  const fail = (status, code, error) => ({ ok: false, status, code, error });
  try {
    if (peer === undefined) {
      const connection = getService(ctx, "connection");
      if (!connection || typeof connection.admit !== "function") {
        return fail(503, "auth-unavailable", "DSH 认证服务不可用，已拒绝请求");
      }
      const admission = connection.admit(req);
      if (!admission || typeof admission !== "object") {
        return fail(401, "unauthorized", "未授权：需要有效的 DSH 会话凭证");
      }
      if ("rejection" in admission) {
        const status = typeof admission.rejection === "number" ? admission.rejection : 401;
        return fail(status, status === 403 ? "forbidden" : "unauthorized",
          status === 403 ? "禁止访问：请求未通过 DSH 信任检查" : "未授权：需要有效的 DSH 会话凭证");
      }
      peer = admission.peer;
    }
    if (!peer || typeof peer !== "object") {
      return fail(401, "unauthorized", "未授权：缺少有效 Peer 凭证");
    }
    if (peer.principal?.kind !== "owner") {
      return fail(403, "forbidden", "禁止访问：会话回收站仅允许 owner 使用");
    }
    return { ok: true };
  } catch {
    return fail(403, "auth-error", "认证检查失败");
  }
}

async function readJsonBody(req) {
  const contentType = String(req.headers?.["content-type"] ?? "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    throw new RecycleError("content-type-required",
      "请求必须使用 application/json", { status: 415 });
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_BODY_BYTES) {
      throw new RecycleError("body-too-large", "请求体超过 64 KiB", { status: 413 });
    }
    chunks.push(bytes);
  }
  if (size === 0) return {};
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (cause) {
    throw new RecycleError("invalid-json", "请求体不是合法的 JSON", { status: 400, cause });
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RecycleError("invalid-body", "请求体必须是 JSON 对象", { status: 400 });
  }
  return value;
}

function assertField(value, fieldName) {
  if (typeof value !== "string" || value.length === 0 || value.length > 300) {
    throw new RecycleError("invalid-argument", `${fieldName} 无效`, { status: 400 });
  }
}

function assertRetentionDays(value) {
  if (value !== null &&
      (typeof value !== "number" || ![7, 14, 30].includes(value))) {
    throw new RecycleError("invalid-argument", "保留期只能选择 7、14、30 天或一直保留", { status: 400 });
  }
  return value;
}

async function manageSelf(ctx, service, { action, option }) {
  const allowed = action === "disable" ? ["keep", "purge"]
    : action === "uninstall" ? ["restore", "purge"] : [];
  if (!allowed.includes(option)) {
    throw new RecycleError("invalid-management-option", "禁用或卸载选项无效", { status: 400 });
  }
  const manager = getService(ctx, "pluginManager");
  const method = action === "disable" ? manager?.setBundleEnabled : manager?.removeBundle;
  if (typeof method !== "function") {
    throw new RecycleError("plugin-manager-unavailable", "DSH 插件管理服务不可用", { status: 503 });
  }
  return service.managePlugin(option, async () => {
    const args = action === "disable" ? [name, false] : [name];
    const result = await method.call(manager, ...args);
    if (result?.application === "applied" || result?.application === "restart-required") {
      return { application: result.application };
    }
    if (result?.error?.code === "stop-profile") {
      throw new RecycleError("plugin-management-stop-profile",
        "DSH 要求先退出当前应用，再卸载插件", { status: 409 });
    }
    throw new RecycleError("plugin-management-failed",
      "DSH 未能完成操作，请到插件管理页查看插件状态", { status: 409 });
  });
}

export function apply(ctx, config = {}) {
  const service = new SessionRecycleService(ctx, config);

  ctx.effect(() => {
    service.startCleanupRetries();
    return () => service.dispose();
  });

  ctx.effect(() => ctx.webServer.register({
    kind: "prefix",
    path: API_PREFIX,
    auth: "required",
    handler: async (req, res, peer) => {
      const auth = authenticate(req, ctx, peer);
      if (!auth.ok) {
        return sendJson(res, auth.status, { ok: false, code: auth.code, error: auth.error });
      }

      try {
        const url = new URL(req.url ?? "/", "http://localhost");
        const route = url.pathname.startsWith(API_PREFIX)
          ? url.pathname.slice(API_PREFIX.length) || "/"
          : "/";

        if (req.method === "GET" && route === "/state") {
          return sendJson(res, 200, { ok: true, result: await service.state() });
        }
        if (req.method === "GET" && route === "/cleanup-status") {
          return sendJson(res, 200, { ok: true, result: await service.cleanupStatus() });
        }

        if (req.method === "POST") {
          const body = await readJsonBody(req);
          if (route === "/preview") {
            assertField(body.sessionId, "sessionId");
            const result = await service.preview(body.sessionId, {
              sessionLabel: body.sessionLabel,
            });
            return sendJson(res, 200, { ok: true, result });
          }
          if (route === "/move") {
            assertField(body.sessionId, "sessionId");
            assertField(body.token, "token");
            const result = await service.moveToTrash(body.sessionId, body.token, {
              sessionLabel: body.sessionLabel,
            });
            return sendJson(res, 200, { ok: true, result });
          }
          if (route === "/restore") {
            assertField(body.id, "id");
            return sendJson(res, 200, { ok: true, result: await service.restore(body.id) });
          }
          if (route === "/purge") {
            assertField(body.id, "id");
            return sendJson(res, 200, { ok: true, result: await service.purge(body.id) });
          }
          if (route === "/purge-batch/plan") {
            assertField(body.action, "action");
            return sendJson(res, 200, { ok: true, result: await service.purgeBatchPlan(body) });
          }
          if (route === "/purge-batch") {
            assertField(body.planId, "planId");
            assertField(body.requestId, "requestId");
            return sendJson(res, 200, {
              ok: true,
              result: await service.confirmPurgeBatch(body.planId, body.requestId),
            });
          }
          if (route === "/settings/preview") {
            if (!Object.hasOwn(body, "retentionDays")) {
              throw new RecycleError("invalid-argument", "缺少 retentionDays", { status: 400 });
            }
            const retentionDays = assertRetentionDays(body.retentionDays);
            return sendJson(res, 200, {
              ok: true,
              result: await service.previewRetentionSettings({ retentionDays }),
            });
          }
          if (route === "/settings") {
            if (!Object.hasOwn(body, "retentionDays")) {
              throw new RecycleError("invalid-argument", "缺少 retentionDays", { status: 400 });
            }
            const retentionDays = assertRetentionDays(body.retentionDays);
            if (body.applyToExisting !== undefined && typeof body.applyToExisting !== "boolean") {
              throw new RecycleError("invalid-argument", "applyToExisting 无效", { status: 400 });
            }
            return sendJson(res, 200, {
              ok: true,
              result: await service.updateRetentionSettings({
                retentionDays,
                applyToExisting: body.applyToExisting === true,
              }),
            });
          }
          if (route === "/retention/recover") {
            return sendJson(res, 200, { ok: true, result: await service.recoverRetention(body) });
          }
          if (route === "/retention/confirm-expired") {
            return sendJson(res, 200, {
              ok: true,
              result: await service.confirmPendingRetentionExpiry(),
            });
          }
          if (route === "/manage") {
            return sendJson(res, 200, { ok: true, result: await manageSelf(ctx, service, body) });
          }
          return sendJson(res, 404, { ok: false, code: "not-found", error: "接口不存在" });
        }

        if (route === "/state") {
          return sendJson(res, 405, { ok: false, code: "method-not-allowed", error: "只支持 GET" });
        }
        return sendJson(res, 404, { ok: false, code: "not-found", error: "接口不存在" });
      } catch (error) {
        const details = errorDetails(error);
        return sendJson(res, details.status, details.body);
      }
    },
  }));
}
