import { externalRuntimeFilesystem as fs } from "../external-runtime-filesystem.ts";
import { externalRuntimePath as path } from "../external-runtime-path.ts";
import { randomUUID } from "node:crypto";
import { dashboardDataDir } from "../runtime-paths.ts";
import { managedPath, allocatedBytes } from "./filesystem.ts";
import { DAY_MS } from "./policy.ts";

const MARKER = ".breadboard-disposable.json";
const OWNERS = new Set(["presentation-render", "metafile-render"]);
interface Receipt { version: number; owner: string; nonce: string; pid: number; createdAt: number; released: boolean }

/** Only reconstructible rendering intermediates use this API. Editor drafts,
 * workspace outputs and recovery checkpoints do not belong in scratch storage. */
export function createDisposableScratch(owner: "presentation-render" | "metafile-render"): string {
  const root=path.join(dashboardDataDir(),"runtime-v2","temp","storage-scratch");
  fs.mkdirSync(root,{recursive:true});
  const directory=fs.mkdtempSync(path.join(root,`${owner}-`));
  const receipt:Receipt={version:1,owner,nonce:randomUUID(),pid:process.pid,createdAt:Date.now(),released:false};
  fs.writeFileSync(path.join(directory,MARKER),JSON.stringify(receipt),{flag:"wx",mode:0o600});
  return directory;
}

export function releaseDisposableScratch(directory: string): void {
  const marker=path.join(directory,MARKER);
  const receipt=JSON.parse(fs.readFileSync(marker,"utf8")) as Receipt;
  if(receipt.version!==1 || !OWNERS.has(receipt.owner) || receipt.pid!==process.pid) throw new Error("Scratch ownership changed");
  receipt.released=true;
  fs.writeFileSync(marker,JSON.stringify(receipt));
}

function alive(pid: number): boolean {
  try { process.kill(pid,0); return true; }
  catch(error) { return (error as NodeJS.ErrnoException).code!=="ESRCH"; }
}

export async function cleanScratch(root: string, shouldYield: () => boolean, now=Date.now()) {
  const relativeRoot=path.join("runtime-v2","temp","storage-scratch");
  let directory:string;
  try {directory=await managedPath(root,relativeRoot);} catch {return {filesRemoved:0,bytesReleased:0};}
  let filesRemoved=0,bytesReleased=0;
  const entries=await fs.promises.opendir(directory);
  try {
    for await(const entry of entries) {
      if(shouldYield()) break;
      if(!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const relative=path.join(relativeRoot,entry.name);
      try {
        const marker=await managedPath(root,path.join(relative,MARKER));
        const receipt=JSON.parse(await fs.promises.readFile(marker,"utf8")) as Receipt;
        if(receipt.version!==1 || !OWNERS.has(receipt.owner) || !Number.isSafeInteger(receipt.pid) || receipt.pid<=0
          || !Number.isFinite(receipt.createdAt) || receipt.createdAt>now-7*DAY_MS || (!receipt.released && alive(receipt.pid))) continue;
        const stack=[relative];
        while(stack.length && !shouldYield()) {
          const next=stack.pop()!;
          const target=await managedPath(root,next), stat=await fs.promises.lstat(target,{bigint:true});
          if(stat.isDirectory()) {
            const children=await fs.promises.readdir(target,{withFileTypes:true});
            const remaining=children.filter(child=>child.name!==MARKER);
            if(!remaining.length) {
              // The marker is last, so an interrupted sweep remains recognizable.
              if(next===relative) await fs.promises.unlink(marker);
              await fs.promises.rmdir(target);
            } else {
              stack.push(next);
              for(const child of remaining) {
                if(child.isSymbolicLink()) throw new Error("Redirected scratch entry");
                stack.push(path.join(next,child.name));
              }
            }
          } else if(stat.isFile()) {
            await fs.promises.unlink(target);filesRemoved++;
            if(stat.nlink===BigInt(1)) bytesReleased+=allocatedBytes(stat);
          }
        }
      } catch { /* Inaccessible, active or unrecognized contents remain intact. */ }
    }
  } finally { await entries.close().catch(()=>{}); }
  return {filesRemoved,bytesReleased};
}

/**
 * `runtime-v2/temp` is TEMP/TMP for every agent and service the Runtime starts,
 * and nothing else ever empties it: tool downloads, extracted archives, media
 * renders and browser fetch caches piled up indefinitely. An entry whose whole
 * tree has not changed for `idleDays` is removed while the machine is idle.
 *
 * Before anything is deleted the entry is renamed aside. Windows refuses that
 * rename while any file inside is open without delete sharing, which covers
 * loaded DLLs and tools still running from an extracted folder, so in-use temp
 * survives. Links are never followed; the renamed name is recognizable, so an
 * interrupted removal is finished by a later pass. `storage-scratch` keeps its
 * own receipt-based cleaner above.
 */
const EXPIRING = /^\.breadboard-expiring-[0-9a-f-]{36}$/u;
export class SharedTempSweeper {
  private queue: string[] | null = null;
  private walk: { name: string; stack: string[]; newest: number; entries: number } | null = null;
  private restingUntil = 0;
  private readonly idleDays: number;
  constructor(idleDays = 7) {
    this.idleDays = idleDays;
  }
  async step(root: string, shouldYield: () => boolean, now = Date.now()): Promise<{ filesRemoved: number; bytesReleased: number }> {
    const result = { filesRemoved: 0, bytesReleased: 0 };
    if (now < this.restingUntil) return result;
    const relativeRoot = path.join("runtime-v2", "temp");
    let temp: string;
    try { temp = await managedPath(root, relativeRoot); } catch { return result; }
    if (!this.queue) this.queue = (await fs.promises.readdir(temp)).filter(name => name !== "storage-scratch");
    while (!shouldYield()) {
      if (!this.walk) {
        const name = this.queue.shift();
        if (name === undefined) { this.queue = null; this.restingUntil = now + DAY_MS / 4; return result; }
        if (EXPIRING.test(name)) { await this.remove(path.join(temp, name), result, shouldYield); continue; }
        this.walk = { name, stack: [path.join(temp, name)], newest: 0, entries: 0 };
      }
      const walk = this.walk;
      // Newest change anywhere in the tree decides; a recent file keeps the whole entry.
      while (walk.stack.length && !shouldYield() && walk.newest < now - this.idleDays * DAY_MS) {
        const next = walk.stack.pop()!;
        let stat;
        try { stat = await fs.promises.lstat(next); } catch { continue; }
        walk.entries++;
        walk.newest = Math.max(walk.newest, stat.mtimeMs, stat.birthtimeMs);
        if (stat.isDirectory() && !stat.isSymbolicLink())
          for (const child of await fs.promises.readdir(next).catch(() => [] as string[])) walk.stack.push(path.join(next, child));
      }
      if (walk.stack.length && walk.newest < now - this.idleDays * DAY_MS) return result; // Resume next slice.
      this.walk = null;
      if (walk.newest >= now - this.idleDays * DAY_MS || walk.entries === 0) continue;
      const source = path.join(temp, walk.name), aside = path.join(temp, `.breadboard-expiring-${randomUUID()}`);
      try {
        const stat = await fs.promises.lstat(source);
        if (stat.isSymbolicLink()) continue;
        await fs.promises.rename(source, aside);
      } catch { continue; } // In use, or already gone.
      await this.remove(aside, result, shouldYield);
    }
    return result;
  }
  private async remove(target: string, result: { filesRemoved: number; bytesReleased: number }, shouldYield: () => boolean): Promise<void> {
    const stack = [target], directories: string[] = [];
    while (stack.length) {
      if (shouldYield()) return; // The aside name is finished on a later pass.
      const next = stack.pop()!;
      let stat;
      try { stat = await fs.promises.lstat(next, { bigint: true }); } catch { continue; }
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        directories.push(next);
        for (const child of await fs.promises.readdir(next).catch(() => [] as string[])) stack.push(path.join(next, child));
      } else {
        try {
          await fs.promises.unlink(next); result.filesRemoved++;
          if (stat.isFile() && stat.nlink === BigInt(1)) result.bytesReleased += allocatedBytes(stat);
        } catch { /* Held open; a later pass retries. */ }
      }
    }
    for (const directory of directories.reverse()) await fs.promises.rmdir(directory).catch(() => {});
  }
}
