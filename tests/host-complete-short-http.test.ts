// H3 application initialization is process-wide. Run the short case in its
// own node:test worker, not a second initialize/shutdown in the same process.
process.env.VEGA_FOCUS_HISTORY_ROWS="0";
await import("./host-complete-focused-http.test");

export {};
