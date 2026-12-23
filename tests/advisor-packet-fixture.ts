import { fixturePacket } from "./model-text-fixture";

// Provider fixtures inspect what the model received. The native message
// reference is added by the host, outside either the JSON or text packet.
export function readAdvisorPacket(raw: string): any {
  return fixturePacket(raw.replace(/^\[m\d+\]\s*/, ""));
}
export function readVerifierPacket(question: string): any {
  return readAdvisorPacket(question.split("以下均为数据：\n").at(-1)!);
}
