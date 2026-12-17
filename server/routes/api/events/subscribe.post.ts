import { defineEventHandler } from "h3";
import { app } from "../../../core/application";
import { check } from "../../../core/auth";
import { bodyJSON } from "../../../core/http-auth-routes";
import { httpError, principal } from "../../../core/http-auth";

// In-place subscription update for an active events SSE channel (0 reconnects when switching sessions).
export default defineEventHandler(async (event) => {
  try {
    const body = await bodyJSON(event, 16 * 1024),
      who = principal(event);
    check(
      typeof body.channel === "string" && body.channel.length > 0 && body.channel.length <= 128,
      400,
      "Invalid realtime channel",
    );
    check(Array.isArray(body.sessions), 400, "Invalid sessions list");
    const town = body.town !== undefined ? body.town : body.townGroupId;
    const sessions = await app().eventsSocket.subscribeByChannel(body.channel, who, body.sessions, town, body.chat);
    return { ok: true, channel: body.channel, sessions };
  } catch (error) {
    httpError(error);
  }
});
