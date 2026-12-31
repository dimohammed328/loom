/**
 * Reduce a git remote URL to `host/path`, so that the ssh, scp and https forms
 * of one repository compare equal. Local paths are kept as paths.
 */
export function normalizeRemote(url: string): string {
  const input = url.trim();
  let host = "";
  let path = input;

  const scheme = /^([a-z][a-z0-9+.-]*):\/\/([^/]*)(.*)$/i.exec(input);
  if (scheme) {
    const [, protocol = "", authority = "", rest = ""] = scheme;
    if (protocol.toLowerCase() !== "file") {
      host = authority.slice(authority.lastIndexOf("@") + 1).replace(/:\d*$/, "");
    }
    path = rest;
  } else {
    // scp form: [user@]host:path
    const scp = /^(?:[^@/]+@)?([^/:]+):(.*)$/.exec(input);
    if (scp) {
      host = scp[1] ?? "";
      path = scp[2] ?? "";
    } else {
      const slash = input.indexOf("/");
      // already `host/path`
      if (slash > 0 && input.slice(0, slash).includes(".") && !input.startsWith(".")) {
        host = input.slice(0, slash);
        path = input.slice(slash);
      }
    }
  }

  path = path
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
  if (!host) return path;
  path = path.replace(/^\/+/, "");
  return path ? `${host.toLowerCase()}/${path}` : host.toLowerCase();
}
