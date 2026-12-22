import { appId, collect, row, rows, type ReadApp, type Reading, type Row } from "./connected-inbox.ts";
import { actionableText, plain, safeText } from "./connected-reading.ts";

const DAY = 86_400_000;
const recent = (when: number, now: number, days: number) => when <= now + 60_000 && when >= now - days * DAY;
const validNumber = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0;

/** Follow a check only while it describes the current default branch. Never
 * download CI logs or put commit, job or run identifiers in the message. */
export async function failedChecks(read: ReadApp, now: number): Promise<Reading[]> {
  const get = (endpoint: string, query?: Record<string, string | number>) => read("github",{method:"GET",endpoint,query});
  const repos = rows(await get("/user/repos",{affiliation:"owner",sort:"pushed",direction:"desc",per_page:6}));
  const active = repos.filter(repo => !repo.archived && !repo.disabled && !repo.fork &&
    /^[\w-]+\/[\w-][\w.-]*$/.test(String(repo.full_name)) && /^[\w][\w.-]{0,80}$/.test(String(repo.default_branch ?? "")) &&
    recent(Date.parse(String(repo.pushed_at)),now,3));
  return collect(active.slice(0,2), async (repo): Promise<Reading | undefined> => {
    const name = String(repo.full_name), base = "/repos/"+name, branch = String(repo.default_branch);
    if (!safeText(name)) return;
    const ref = row(await get(base+"/git/ref/heads/"+branch));
    const sha = String(row(ref.object).sha);
    if (!/^[a-f0-9]{40,64}$/i.test(sha)) return;
    const list = row(await get(base+"/actions/runs",{head_sha:sha,branch,event:"push",per_page:20}));
    const latest = new Map<number,Row>();
    for (const run of rows(list.workflow_runs).slice(0,20)) {
      if (run.head_sha !== sha || run.head_branch !== branch || run.event !== "push" ||
          !validNumber(run.workflow_id) || !validNumber(run.id)) continue;
      const key = Number(run.workflow_id);
      if (Number(latest.get(key)?.id ?? 0) < Number(run.id)) latest.set(key,run);
    }
    const failed = [...latest.values()].filter(run => run.status === "completed" &&
      run.conclusion === "failure" && recent(Date.parse(String(run.updated_at)),now,3))
      .sort((a,b)=>String(b.updated_at).localeCompare(String(a.updated_at)))[0];
    const workflow = plain(failed?.name,90);
    if (!workflow) return;
    const details = row(await get(base+"/actions/runs/"+failed.id+"/jobs",{filter:"latest",per_page:20}));
    const job = rows(details.jobs).find(item=>item.run_id === failed.id && item.head_sha === sha &&
      item.status === "completed" && item.conclusion === "failure" &&
      (!item.run_attempt || item.run_attempt === failed.run_attempt));
    if (!job) return;
    const jobName = plain(job.name,90);
    const step = plain(rows(job.steps).find(step=>step.conclusion === "failure" && step.status === "completed")?.name,100);
    if (!jobName || !step) return;
    return { source:"github",id:name+"@"+sha+"#"+failed.id, title:name+" · "+workflow, action:"failedCheck",
      timestamp:String(failed.updated_at), files:[],
      excerpt:`The GitHub Actions workflow “${workflow}” failed on the latest push to ${branch}. The job “${jobName}” failed at “${step}”. The failing step does not establish a cause.` };
  });
}

/** Only an unresolved thread whose latest visible turn is somebody else's.
 * Never revive the original request after the owner has replied or a newer
 * comment has closed it. Read at most one useful thread per document. */
export async function driveFeedback(read: ReadApp, files: Row[], now: number): Promise<Reading[]> {
  const since = new Date(now - 7*DAY).toISOString();
  return collect(files.slice(0,3), async (file): Promise<Reading | undefined> => {
    const id = appId(file.id), title = plain(file.name);
    if (!title || !/^[\w-]{12,128}$/.test(id) || file.trashed || row(file.capabilities).canDownload === false) return;
    const result = row(await read("googledrive",{method:"GET",endpoint:"/drive/v3/files/"+id+"/comments",
      query:{pageSize:12,includeDeleted:false,startModifiedTime:since,
        fields:"comments(id,modifiedTime,author(me),resolved,deleted,content,replies(modifiedTime,author(me),deleted,content,action))"}}));
    const comments = rows(result.comments).slice(0,12).sort((a,b)=>String(b.modifiedTime).localeCompare(String(a.modifiedTime)));
    for (const comment of comments) {
      if (!appId(comment.id) || comment.resolved !== false || comment.deleted) continue;
      const latest = rows(comment.replies).sort((a,b)=>String(b.modifiedTime).localeCompare(String(a.modifiedTime)))[0] ?? comment;
      if (latest.deleted || latest.action === "resolve" || row(latest.author).me !== false ||
          !recent(Date.parse(String(latest.modifiedTime)),now,7)) continue;
      const content = plain(latest.content,500);
      if (!content || !actionableText.test(content) && !/\b(?:clarify|add|explain|missing|unclear|correct|remove|fix|double.check|cite|replace|rewrite)\b/i.test(content)) continue;
      return { source:"drive", id:id+"#"+comment.id, timestamp:String(latest.modifiedTime), action:"comment",
        title, excerpt:"Unresolved Google Drive comment on this file. "+content, driveIds:[id],files:[] };
    }
  });
}
