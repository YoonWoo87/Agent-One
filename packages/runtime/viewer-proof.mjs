import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { basename, dirname, join } from "node:path";

const recordName = "viewer-instance.json";
const header = "x-agent-one-viewer-proof";
const hex64 = /^[a-f0-9]{64}$/u;
const isPort = value => Number.isInteger(value) && value > 0 && value <= 65535;
const random = () => randomBytes(32).toString("hex");
const checksum = bytes => createHash("sha256").update(bytes).digest("hex");
const mac = (record, kind, nonce) => createHmac("sha256", Buffer.from(record.key,"hex"))
  .update(JSON.stringify([kind,record.port,record.release,nonce])).digest("hex");
const matches = (provided, expected) => typeof provided === "string" && hex64.test(provided) &&
  provided.length === expected.length && timingSafeEqual(Buffer.from(provided,"hex"),Buffer.from(expected,"hex"));

export function installedViewerRelease(packageRoot, platform = process.platform) {
  const release = basename(packageRoot);
  if (!hex64.test(release) || basename(dirname(packageRoot)) !== "releases") return null;
  const name = platform === "win32" ? "windows-release.json" : "manifest.json";
  try {
    return checksum(readFileSync(join(packageRoot,name))) === release ? release : null;
  } catch { return null; }
}

function privateDirectory(directory) {
  const stat = lstatSync(directory);
  const real = realpathSync(directory);
  // Windows launchers validate the owner-only ACL of the runtime directory before execution.
  return stat.isDirectory() && (process.platform === "win32"
    ? real.toLowerCase() === directory.toLowerCase()
    : real === directory && stat.uid === process.getuid() && (stat.mode & 0o077) === 0);
}

export function createViewerProof(directory, port, release) {
  if (!isPort(port) || typeof release !== "string" || !hex64.test(release)) return null;
  const record = {port,release,key:random()};
  return {
    publish() {
      if (!privateDirectory(directory)) throw Error("Viewer instance directory is unavailable");
      const temporary = join(directory,"."+recordName+"."+random());
      writeFileSync(temporary,JSON.stringify(record),{mode:0o600,flag:"wx"});
      try { renameSync(temporary,join(directory,recordName)); }
      finally { rmSync(temporary,{force:true}); }
    },
    answer(req,res) {
      const message = req.headers[header];
      if (req.method !== "HEAD" || req.url !== "/" || req.socket.remoteAddress !== "127.0.0.1" ||
          req.socket.localPort !== port || req.headers.host !== `127.0.0.1:${port}` ||
          typeof message !== "string" || req.headers["tailscale-user-login"]) return false;
      const [nonce,signature,extra] = message.split(".");
      if (extra !== undefined || !hex64.test(nonce) || !matches(signature,mac(record,"challenge",nonce))) return false;
      res.writeHead(204,{"cache-control":"no-store",[header]:mac(record,"response",nonce)}).end();
      return true;
    },
  };
}

function readRecord(directory) {
  if (!privateDirectory(directory)) return null;
  const path = join(directory,recordName);
  if (!lstatSync(path).isFile()) return null;
  const fd = openSync(path,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 ||
        (process.platform !== "win32" && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) return null;
    const data = Buffer.alloc(513);
    const length = readSync(fd,data);
    if (length !== stat.size) return null;
    const record = JSON.parse(data.toString("utf8",0,length));
    if (!isPort(record.port) || typeof record.release !== "string" || !hex64.test(record.release) ||
        typeof record.key !== "string" || !hex64.test(record.key)) return null;
    return record;
  } finally { closeSync(fd); }
}

export async function runningViewerRelease(directory, expectedPort) {
  if (!isPort(expectedPort)) return null;
  try {
    const record = readRecord(directory);
    if (record?.port !== expectedPort) return null;
    const nonce = random();
    const response = await new Promise(resolve => {
      const req = request({hostname:"127.0.0.1",port:expectedPort,path:"/",method:"HEAD",agent:false,
        signal:AbortSignal.timeout(1000),headers:{[header]:nonce+"."+mac(record,"challenge",nonce)}}, res => {
        res.resume();
        resolve(res.statusCode === 204 && matches(res.headers[header],mac(record,"response",nonce)));
      });
      req.once("error",()=>resolve(false));
      req.end();
    });
    return response ? record.release : null;
  } catch { return null; }
}
