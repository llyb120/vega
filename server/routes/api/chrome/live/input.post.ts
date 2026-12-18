import { defineEventHandler, getRequestURL, createError } from "h3";
import { employeeLiveForChannel } from "../../../../core/application";
import { check } from "../../../../core/auth";
import { bodyJSON } from "../../../../core/http-auth-routes";
import { principal } from "../../../../core/http-auth";
import type { Obj } from "../../../../core/util";

// Upstream half of the browser stream: every user gesture is one small POST, in order.
export default defineEventHandler(async (event) => {
  const body = await bodyJSON(event, 1 << 20),
    who = principal(event);
  check(typeof body.channel === "string" && body.message && typeof body.message === "object", 400, "Invalid realtime message");
  try {
    const hub = await employeeLiveForChannel(
      body.channel,
      getRequestURL(event).searchParams.get("employeeId") || undefined,
    );
    // Auth middleware already verified `who`; pass verified=true so LiveSession reuses its cached authorization.
    await hub.messageByChannel(body.channel, who, body.message as Obj, true);
    return { ok: true };
  } catch (error: any) {
    throw createError({
      statusCode: error?.statusCode || 403,
      statusMessage: String(error?.message || "Browser input denied").slice(0, 300),
    });
  }
});
