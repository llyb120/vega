export type PolarisDependencyRange = {file:string;start:number;end:number};
export type PolarisDependencyRequest = {task:string;seed:{file:string;text:string};ranges:readonly [number,number][];catalog:readonly string[];catalogComplete?:boolean;read:(file:string)=>Promise<string|null>;maxTargets:number;maxSourceBytes:number;maxFiles:number};
export type PolarisDependencyResult = {targets:PolarisDependencyRange[];suppressLocalNames:string[]};
