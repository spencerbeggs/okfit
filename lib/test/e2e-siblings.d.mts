/** Node arguments that load tsx in a child, named by absolute URL because the child's cwd is a sandbox. */
export declare const TSX_IMPORT: ReadonlyArray<string>;

/** The mode in force for this test process. */
export declare const SIBLINGS_MODE: "built" | "source";

/** Node arguments for a child that runs a built bin: place them before any other `--import` and the bin. */
export declare const SIBLINGS_IMPORT: ReadonlyArray<string>;
