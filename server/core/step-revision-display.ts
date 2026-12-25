import { revisionKey } from "./artifact-revision";
/** Legacy read-only display grouping; never used to authorize an edit or inherit material. */
export function stepRevisionDisplay(task: {id?:string;runSeq?:number;cycleBoundaryAt?:number;cycleBoundarySeq?:number}, output: Record<string, any>) {
  if (typeof output.revisionFamily === "string" && output.revisionFamily) return {revisionFamily:output.revisionFamily};
  if(typeof task.id!=="string"||!task.id||output.explicitLabel!==true||typeof output.session!=="string"||!output.session)return {};
  // A recycled/cycle-based task without the original frame fields cannot safely identify its legacy version lineage.
  if((task.runSeq!=null&&output.runSeq==null)||(task.cycleBoundaryAt!=null&&output.cycleBoundaryAt==null)||(task.cycleBoundarySeq!=null&&output.cycleBoundarySeq==null))return {};
  return {legacyRevisionScope:revisionKey([task.id,output.session,output.generation,output.runSeq,output.cycleBoundaryAt,output.cycleBoundarySeq])};
}
