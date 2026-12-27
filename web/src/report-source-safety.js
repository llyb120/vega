// Presentation only. These are report-authored locations, not an assertion
// that a host is reachable, public by DNS resolution, or evidentially verified.
const privateHost=host=>/(?:^|\.)(?:localhost|localdomain|local|lan|internal|intranet|private|vpn|home|corp)(?:\.|$)/i.test(host)||
  /(?:^|\.)(?:nip\.io|sslip\.io|localtest\.me|lvh\.me|xip\.io|localhost\.direct|home\.arpa)$/i.test(host)||/^[0-9.]+$/.test(host)||host.startsWith("[");
const sensitivePath=path=>/\/(?:auth|oauth2?|tokens?|sessions?|signin|sign-in|login|log-in|reset-password|password-reset|reset_password|passwords?|api[-_]?keys?|credentials?|secrets?|share|shared|share-link|invites?|invitations?)(?:\/|$)/i.test(path)||
  /(?:^|\/)(?:pv|hp)-[a-f\d]{32}(?:\/|$)/i.test(path);
export function looksLikePrivateOrCredential(text) {
  if(/(?:\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|Bearer\s+[A-Za-z0-9._~+/-]{8,})|(?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|password|secret|authorization|cookie|token)\s*["']?\s*[:=]\s*\S+|https?:\/\/[^/\s]+@|https?:\/\/\S+[?#]\S*|sqlite:blob\/|\bpr-[a-f0-9]{64}\b|(?:file|smb):\/\/|(?:^|[\s\"'(])\/(?:api|home|workspace)\/|[A-Za-z]:\\|\b(?:pv|hp)-[a-f\d]{32}\b)/i.test(text))return true;
  for(const url of String(text).matchAll(/https?:\/\/[^\s<>"'“”‘’]+/gi)){
    try{const u=new URL(url[0]);if(privateHost(u.hostname.toLowerCase())||sensitivePath(u.pathname))return true;}catch{}
  }
  return false;
}
export function publicInlineReportSource(code) {
  // Existing authored Markdown links and code outside report mode are not
  // altered. No query, fragment, encoded or userinfo URL is newly clickable.
  if(typeof code!=="string"||code.length>2048||!/^https:\/\/[A-Za-z0-9.-]+(?::443)?(?:\/[A-Za-z0-9._~!$()+,;=:/-]*)?$/i.test(code)||
    looksLikePrivateOrCredential(code))return;
  try {
    const u=new URL(code),host=u.hostname.toLowerCase();
    if(u.protocol!=="https:"||u.username||u.password||u.search||u.hash||u.port||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)||
      /(?:^|\.)(?:test|invalid|example|onion)$/.test(host)||privateHost(host)||sensitivePath(u.pathname))return;
    return {host:host.replace(/^www\./,""),href:code};
  } catch { return; }
}
