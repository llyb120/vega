// The server rechecks the durable rows, membership and dispatch receipt. The
// client uses the same window to retire buttons after a reply or topic change.
export const GROUP_CHOICE_WINDOW = 20;
type Row = {
  role:string; seq?:number; actorId?:string; author?:{kind:string;id:string};
  newTask?:boolean; notice?:boolean; groupEvent?:string; error?:boolean;
  groupChoice?:{requesterId:string}; text?:string; files?:unknown[]; images?:unknown[];
};
export function openGroupChoices<T extends Row>(rows:readonly T[], actor:string) {
  const open:T[]=[];
  const seen=new Set<string>();
  for (let i=rows.length-1;i>=Math.max(0,rows.length-GROUP_CHOICE_WINDOW);i--) {
    const row=rows[i];
    if (row.newTask && (row.notice || row.actorId===actor)) break;
    if (row.role==="user" && row.author?.kind==="user" && row.author.id===actor &&
        (!/^@\S+$/.test((row.text||"").trim()) || row.files?.length || row.images?.length)) break;
    if (row.groupEvent!=="reply" || row.author?.kind!=="employee" || row.groupChoice?.requesterId!==actor ||
        row.error || seen.has(row.author.id)) continue;
    seen.add(row.author.id);
    open.push(row);
  }
  return open;
}
