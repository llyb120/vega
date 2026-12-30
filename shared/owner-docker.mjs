import { createHash } from "node:crypto";
import { isIP, BlockList } from "node:net";

export const OWNER_BACKEND = "owner-docker";
export const CONTROL_ROOT = "/run/vega-control";
export const MANAGER_SOCKET = CONTROL_ROOT + "/service/cloud.sock";
export const WORKER_SOCKET = "/run/vega/owner.sock";
export const WORKER_RELAY = "/run/vega-relay";
export const ownerKey = owner => createHash("sha256").update(owner).digest("hex").slice(0, 32);
export const relayName = value => ["bridge", "network", "http"].includes(value);
export const ownerRelayPath = (owner, name) => {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(owner) || !relayName(name)) throw Error("Invalid owner relay");
  return CONTROL_ROOT + "/relay/" + ownerKey(owner) + "/" + name + ".sock";
};
export function ownerDockerEnabled(env = process.env) { return env.VEGA_CLOUD_BACKEND === OWNER_BACKEND; }

// Only the actual DNS result is dialed. Never use a user-provided hostname
// after the check. Explicit authenticated same-account client routes retain
// their existing authorization; this policy concerns the server's direct dial.
const blocked = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],
  ["169.254.0.0",16],["172.16.0.0",12],["192.0.0.0",24],["192.0.2.0",24],
  ["192.88.99.0",24],["192.168.0.0",16],["198.18.0.0",15],
  ["198.51.100.0",24],["203.0.113.0",24],["224.0.0.0",4],["240.0.0.0",4],
]) blocked.addSubnet(address,bits,"ipv4");
const ipv6Global = new BlockList();
ipv6Global.addSubnet("2000::",3,"ipv6");
const ipv6Blocked = new BlockList();
for(const [address,bits] of [["2001::",23],["2001:db8::",32],["2002::",16],["3fff::",20]])
  ipv6Blocked.addSubnet(address,bits,"ipv6");
export function publicDestination(address) {
  const family=isIP(address);
  if(family===4) return !blocked.check(address,"ipv4");
  if(family===6) return ipv6Global.check(address,"ipv6")&&!ipv6Blocked.check(address,"ipv6");
  return false;
}
